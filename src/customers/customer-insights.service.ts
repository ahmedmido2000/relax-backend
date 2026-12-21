import { HttpStatus, Injectable } from '@nestjs/common';
import { normalizeSaudiMobile } from '../account/dto/account.dto.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  DEFAULT_SEGMENT_SETTINGS,
  SEGMENTS,
  segmentOf,
  vipThreshold,
  type CustomerStats,
  type Segment,
  type SegmentSettings,
} from './customer-segments.js';

const SETTINGS_ID = 'default';
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface SegmentSummaryDto {
  segment: Segment;
  customers: number;
  /** SAR paid (net of refunds) by these customers, all time. */
  revenue: number;
  /** Share of all revenue, 0..100 (one decimal). */
  revenueShare: number;
}
export interface CustomerInsightsDto {
  settings: SegmentSettings;
  segments: SegmentSummaryDto[];
  kpis: {
    totalCustomers: number;
    /** Customers with 2+ completed visits among those with 1+, in percent. */
    returnRate: number;
    /** Average SAR paid per paying customer (all time). */
    avgLifetimeValue: number;
    /** Share of revenue from VIP customers, in percent. */
    vipRevenueShare: number;
    /** Smallest total paid that makes a customer VIP right now (null = nobody paid yet). */
    vipMinSpend: number | null;
  };
}
export interface DuplicateGroupDto {
  reason: 'SAME_NAME' | 'SAME_PHONE_DIGITS';
  customers: { id: string; name: string; phone: string | null; email: string | null; bookingsCount: number; createdAt: string }[];
}
export interface ImportResultDto {
  created: number;
  skipped: { row: number; reason: 'INVALID_NAME' | 'INVALID_PHONE' | 'INVALID_EMAIL' | 'EXISTS' | 'DUPLICATE_IN_FILE' }[];
}

/** Dashboard: customer segments and KPIs, duplicate accounts and merging, import and export. */
@Injectable()
export class CustomerInsightsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async settings(): Promise<SegmentSettings> {
    const row = await this.prisma.customerSegmentSettings.findUnique({ where: { id: SETTINGS_ID } });
    return row ? { atRiskDays: row.atRiskDays, lostDays: row.lostDays, newDays: row.newDays, vipTopPercent: row.vipTopPercent } : { ...DEFAULT_SEGMENT_SETTINGS };
  }

  async setSettings(actor: AuthUser, input: Partial<SegmentSettings>): Promise<SegmentSettings> {
    const next = { ...(await this.settings()), ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as SegmentSettings;
    if (next.lostDays <= next.atRiskDays) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'lostDays', errors: ['greaterThanAtRiskDays'] }] });
    await this.prisma.$transaction(async (tx) => {
      await tx.customerSegmentSettings.upsert({ where: { id: SETTINGS_ID }, create: { id: SETTINGS_ID, ...next, updatedByUserId: actor.id }, update: { ...next, updatedByUserId: actor.id } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'CUSTOMER_SEGMENTS_UPDATED', entityType: 'SETTINGS', entityId: 'customer-segments', after: { ...next } });
    });
    return next;
  }

  /** Per-customer stats for every CLIENT that is not deleted. */
  private async stats(): Promise<Map<string, CustomerStats>> {
    const rows = await this.prisma.$queryRaw<{ id: string; visits: bigint; first: Date | null; last: Date | null; spent: Prisma.Decimal | null }[]>`
      SELECT u.id,
             COUNT(b.id) FILTER (WHERE b.status = 'COMPLETED') AS visits,
             MIN(b.starts_at) FILTER (WHERE b.status = 'COMPLETED') AS first,
             MAX(b.starts_at) FILTER (WHERE b.status = 'COMPLETED') AS last,
             COALESCE(SUM(b.paid_amount - COALESCE(b.refunded_amount, 0)), 0) AS spent
      FROM users u
      LEFT JOIN bookings b ON b.customer_id = u.id
      WHERE u.role = 'CLIENT' AND u.deleted_at IS NULL
      GROUP BY u.id`;
    return new Map(rows.map((r) => [r.id, { completedVisits: Number(r.visits), firstVisitAt: r.first, lastVisitAt: r.last, spent: Number(r.spent ?? 0) }]));
  }

  private async classify(now: Date): Promise<{ settings: SegmentSettings; vipMin: number; rows: { id: string; segment: Segment; stats: CustomerStats }[] }> {
    const [settings, stats] = await Promise.all([this.settings(), this.stats()]);
    const vipMin = vipThreshold([...stats.values()].map((s) => s.spent), settings.vipTopPercent);
    return { settings, vipMin, rows: [...stats].map(([id, s]) => ({ id, segment: segmentOf(s, settings, vipMin, now), stats: s })) };
  }

  async overview(now = new Date()): Promise<CustomerInsightsDto> {
    const { settings, vipMin, rows } = await this.classify(now);
    const total = rows.reduce((sum, r) => sum + Math.max(0, r.stats.spent), 0);
    const share = (n: number) => (total > 0 ? Math.round((n / total) * 1000) / 10 : 0);
    const segments = SEGMENTS.map((segment) => {
      const of = rows.filter((r) => r.segment === segment);
      const revenue = of.reduce((sum, r) => sum + Math.max(0, r.stats.spent), 0);
      return { segment, customers: of.length, revenue: round2(revenue), revenueShare: share(revenue) };
    });
    const visited = rows.filter((r) => r.stats.completedVisits >= 1);
    const paying = rows.filter((r) => r.stats.spent > 0);
    return {
      settings,
      segments,
      kpis: {
        totalCustomers: rows.length,
        returnRate: visited.length ? Math.round((visited.filter((r) => r.stats.completedVisits >= 2).length / visited.length) * 1000) / 10 : 0,
        avgLifetimeValue: paying.length ? round2(total / paying.length) : 0,
        vipRevenueShare: segments.find((s) => s.segment === 'VIP')!.revenueShare,
        vipMinSpend: Number.isFinite(vipMin) ? round2(vipMin) : null,
      },
    };
  }

  /** Customer ids in one segment (for the customer list filter and campaigns). */
  async idsIn(segment: Segment, now = new Date()): Promise<string[]> {
    return (await this.classify(now)).rows.filter((r) => r.segment === segment).map((r) => r.id);
  }

  /** Segment of each given customer. */
  async segmentsOf(ids: string[], now = new Date()): Promise<Map<string, Segment>> {
    const want = new Set(ids);
    return new Map((await this.classify(now)).rows.filter((r) => want.has(r.id)).map((r) => [r.id, r.segment]));
  }

  // ───────────── Duplicates and merging ─────────────

  /** Accounts that look like the same person: same name (spaces and case ignored), or same last 9 phone digits. */
  async duplicates(): Promise<DuplicateGroupDto[]> {
    const users = await this.prisma.user.findMany({
      where: { role: 'CLIENT', deletedAt: null, active: true },
      select: { id: true, name: true, phone: true, email: true, createdAt: true, _count: { select: { customerBookings: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const groups: DuplicateGroupDto[] = [];
    const seen = new Set<string>();
    const byKey = (key: (u: (typeof users)[number]) => string | null, reason: DuplicateGroupDto['reason']) => {
      const map = new Map<string, typeof users>();
      for (const u of users) {
        const k = key(u);
        if (k) map.set(k, [...(map.get(k) ?? []), u]);
      }
      for (const list of map.values()) {
        const sig = list.map((u) => u.id).sort().join(',');
        if (list.length < 2 || seen.has(sig)) continue;
        seen.add(sig);
        groups.push({ reason, customers: list.map((u) => ({ id: u.id, name: u.name, phone: u.phone, email: u.email, bookingsCount: u._count.customerBookings, createdAt: u.createdAt.toISOString() })) });
      }
    };
    byKey((u) => u.name.replace(/\s+/g, ' ').trim().toLowerCase() || null, 'SAME_NAME');
    byKey((u) => (u.phone ? u.phone.replace(/\D/g, '').slice(-9) : null), 'SAME_PHONE_DIGITS');
    return groups;
  }

  /**
   * Moves everything of `sourceId` to `targetId` (bookings, payments, wallet and points ledgers, reviews, addresses,
   * favourites, notes, messages, gift cards, notifications), then closes the source account. One transaction.
   */
  async merge(actor: AuthUser, sourceId: string, targetId: string): Promise<{ moved: Record<string, number> }> {
    if (sourceId === targetId) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'targetId', errors: ['sameAsSource'] }] });
    return this.prisma.$transaction(async (tx) => {
      // Lock both accounts in id order (no deadlock with a concurrent merge the other way).
      for (const id of [sourceId, targetId].sort()) await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
      const [source, target] = await Promise.all([
        tx.user.findUnique({ where: { id: sourceId }, select: { id: true, role: true, deletedAt: true, name: true, phone: true, email: true } }),
        tx.user.findUnique({ where: { id: targetId }, select: { id: true, role: true, deletedAt: true, phone: true, email: true } }),
      ]);
      if (!source || source.role !== 'CLIENT' || source.deletedAt || !target || target.role !== 'CLIENT' || target.deletedAt) {
        throw new AppException(ErrorCode.CUSTOMER_NOT_FOUND, HttpStatus.NOT_FOUND);
      }
      const from = { customerId: sourceId };
      const to = { customerId: targetId };
      const favs = await tx.customerFavorite.findMany({ where: to, select: { serviceId: true, packageId: true } });
      const moved: Record<string, number> = {
        bookings: (await tx.booking.updateMany({ where: from, data: { ...to, requestKey: null } })).count,
        payments: (await tx.payment.updateMany({ where: from, data: to })).count,
        wallet: (await tx.walletTransaction.updateMany({ where: from, data: to })).count,
        loyalty: (await tx.loyaltyTransaction.updateMany({ where: from, data: to })).count,
        coupons: (await tx.couponRedemption.updateMany({ where: from, data: to })).count,
        reviews: (await tx.review.updateMany({ where: from, data: to })).count,
        addresses: (await tx.customerAddress.updateMany({ where: from, data: to })).count,
        notes: (await tx.customerNote.updateMany({ where: from, data: to })).count,
        messages: (await tx.contactMessage.updateMany({ where: from, data: to })).count,
        giftCardOrders: (await tx.giftCardOrder.updateMany({ where: from, data: to })).count,
        giftCards: (await tx.giftCard.updateMany({ where: { redeemedByUserId: sourceId }, data: { redeemedByUserId: targetId } })).count,
        notifications: (await tx.notification.updateMany({ where: { userId: sourceId }, data: { userId: targetId } })).count,
        favorites: (await tx.customerFavorite.updateMany({
          where: { ...from, NOT: favs.map((f) => (f.serviceId ? { serviceId: f.serviceId } : { packageId: f.packageId })) },
          data: to,
        })).count,
      };
      await tx.customerFavorite.deleteMany({ where: from });
      // The target keeps her own contact details; she takes the source's phone / email only where she has none.
      const phone = !target.phone ? source.phone : null;
      const email = !target.email ? source.email : null;
      await tx.user.update({ where: { id: sourceId }, data: { active: false, deletedAt: new Date(), phone: null, email: null, name: source.name, tokenVersion: { increment: 1 } } });
      if (phone || email) await tx.user.update({ where: { id: targetId }, data: { ...(phone ? { phone } : {}), ...(email ? { email } : {}) } });
      await tx.authToken.deleteMany({ where: { userId: sourceId } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'CUSTOMERS_MERGED', entityType: 'USER', entityId: targetId, before: { sourceId }, after: { moved } });
      return { moved };
    });
  }

  // ───────────── Import / export ─────────────

  /** CSV (UTF-8 with BOM so Excel shows Arabic): one row per customer with segment and totals. */
  async exportCsv(now = new Date()): Promise<string> {
    const { rows } = await this.classify(now);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const users = await this.prisma.user.findMany({
      where: { role: 'CLIENT', deletedAt: null },
      select: { id: true, name: true, phone: true, email: true, active: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    const cell = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      // Neutralise spreadsheet formulas (CSV injection) and quote.
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const head = ['id', 'name', 'phone', 'email', 'active', 'segment', 'completed_visits', 'last_visit', 'total_paid_sar', 'created_at'];
    const lines = users.map((u) => {
      const r = byId.get(u.id);
      return [u.id, u.name, u.phone, u.email, u.active ? 'yes' : 'no', r?.segment ?? 'NEVER', r?.stats.completedVisits ?? 0,
        r?.stats.lastVisitAt?.toISOString().slice(0, 10) ?? '', round2(r?.stats.spent ?? 0), u.createdAt.toISOString().slice(0, 10)].map(cell).join(',');
    });
    return '\uFEFF' + [head.join(','), ...lines].join('\r\n') + '\r\n';
  }

  /** Creates customers from rows (name + Saudi mobile, email optional). Existing phone / email = skipped, never changed. */
  async import(actor: AuthUser, rows: { name?: string; phone?: string; email?: string }[]): Promise<ImportResultDto> {
    const skipped: ImportResultDto['skipped'] = [];
    const ready: { row: number; name: string; phone: string; email: string | null }[] = [];
    const inFile = new Set<string>();
    rows.forEach((r, i) => {
      const row = i + 1;
      const name = (r.name ?? '').replace(/\s+/g, ' ').trim();
      if (name.length < 2 || name.length > 100) return void skipped.push({ row, reason: 'INVALID_NAME' });
      let phone: string;
      try {
        if (!/^(?:\+?966|0)?5\d{8}$/.test((r.phone ?? '').replace(/[\s-]/g, ''))) throw new Error();
        phone = normalizeSaudiMobile((r.phone ?? '').replace(/[\s-]/g, ''));
      } catch {
        return void skipped.push({ row, reason: 'INVALID_PHONE' });
      }
      const email = r.email?.trim().toLowerCase() || null;
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return void skipped.push({ row, reason: 'INVALID_EMAIL' });
      if (inFile.has(phone) || (email && inFile.has(email))) return void skipped.push({ row, reason: 'DUPLICATE_IN_FILE' });
      inFile.add(phone);
      if (email) inFile.add(email);
      ready.push({ row, name, phone, email });
    });
    const existing = await this.prisma.user.findMany({
      where: { OR: [{ phone: { in: ready.map((r) => r.phone) } }, { email: { in: ready.flatMap((r) => (r.email ? [r.email] : [])) } }] },
      select: { phone: true, email: true },
    });
    const taken = new Set(existing.flatMap((u) => [u.phone, u.email].filter(Boolean) as string[]));
    const fresh = ready.filter((r) => {
      if (taken.has(r.phone) || (r.email && taken.has(r.email))) {
        skipped.push({ row: r.row, reason: 'EXISTS' });
        return false;
      }
      return true;
    });
    await this.prisma.$transaction(async (tx) => {
      if (fresh.length) await tx.user.createMany({ data: fresh.map((r) => ({ name: r.name, phone: r.phone, email: r.email, role: 'CLIENT' as const })) });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'CUSTOMERS_IMPORTED', entityType: 'USER', entityId: 'import', after: { created: fresh.length, skipped: skipped.length } });
    });
    return { created: fresh.length, skipped: skipped.sort((a, b) => a.row - b.row) };
  }
}
