import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { CustomerInsightsService } from '../customers/customer-insights.service.js';
import { SEGMENTS, type Segment } from '../customers/customer-segments.js';
import type { Prisma } from '../generated/prisma/client.js';
import { MessagingService } from '../messaging/messaging.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WhatsAppService } from '../whatsapp/whatsapp.service.js';

export const CAMPAIGN_CHANNELS = ['APP', 'WHATSAPP_LITE', 'SMS', 'WHATSAPP_CLOUD'] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];
export interface CampaignAudience { segment?: Segment; cityId?: string; serviceId?: string }
export interface CreateCampaignInput { name: string; channel: CampaignChannel; audience: CampaignAudience; bodyAr: string; bodyEn?: string | null; scheduledAt?: string | null }

export interface CampaignDto {
  id: string;
  name: string;
  channel: CampaignChannel;
  audience: CampaignAudience;
  bodyAr: string;
  bodyEn: string | null;
  status: 'SCHEDULED' | 'SENDING' | 'SENT' | 'CANCELLED';
  scheduledAt: string;
  sentAt: string | null;
  recipients: number;
  sent: number;
  failed: number;
  /** Bookings made by recipients within 7 days after sending. */
  bookingsWithin7Days: number;
  createdAt: string;
}

const DAY = 86_400_000;
const BATCH = 200;
/** Fills {name} with the customer's first name. */
export function campaignText(body: string, name: string): string {
  return body.replaceAll('{name}', name.trim().split(/\s+/)[0] ?? '');
}

/**
 * Campaigns (stage 6): one message to customers picked by segment, city (a booking in a branch there or a saved
 * address there) and/or a service they booked. Customers with marketingOptOut are always left out. Sending happens now
 * or from the jobs run once scheduledAt passes; each customer gets it once (CampaignRecipient primary key).
 */
@Injectable()
export class CampaignsService {
  private readonly logger = new Logger('Campaigns');
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly insights: CustomerInsightsService,
    private readonly notifications: NotificationsService,
    private readonly messaging: MessagingService,
    @Optional() private readonly whatsapp?: WhatsAppService,
  ) {}

  /** Channel readiness for the dashboard (APP is always ready). */
  channels(): { channel: CampaignChannel; ready: boolean }[] {
    return [
      { channel: 'APP', ready: true },
      { channel: 'WHATSAPP_LITE', ready: this.whatsapp?.status().state === 'CONNECTED' },
      { channel: 'SMS', ready: this.messaging.isConfigured('SMS') },
      { channel: 'WHATSAPP_CLOUD', ready: this.messaging.isConfigured('WHATSAPP_CLOUD') },
    ];
  }

  private cleanAudience(a: CampaignAudience): CampaignAudience {
    if (a.segment && !SEGMENTS.includes(a.segment)) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    return { ...(a.segment ? { segment: a.segment } : {}), ...(a.cityId ? { cityId: a.cityId } : {}), ...(a.serviceId ? { serviceId: a.serviceId } : {}) };
  }

  /** Customer ids matching every given filter (active CLIENTs, not opted out). */
  async audienceIds(raw: CampaignAudience, now = new Date()): Promise<string[]> {
    const a = this.cleanAudience(raw);
    const where: Prisma.UserWhereInput = { role: 'CLIENT', active: true, marketingOptOut: false };
    const and: Prisma.UserWhereInput[] = [];
    if (a.segment) and.push({ id: { in: await this.insights.idsIn(a.segment, now) } });
    if (a.cityId) and.push({ OR: [{ customerBookings: { some: { branch: { cityId: a.cityId } } } }, { addresses: { some: { cityId: a.cityId } } }] });
    if (a.serviceId) and.push({ customerBookings: { some: { OR: [{ serviceId: a.serviceId }, { extraServices: { array_contains: [{ serviceId: a.serviceId }] } }] } } });
    const rows = await this.prisma.user.findMany({ where: { ...where, AND: and }, select: { id: true } });
    return rows.map((r) => r.id);
  }

  async audienceCount(a: CampaignAudience): Promise<{ count: number }> {
    return { count: (await this.audienceIds(a)).length };
  }

  async list(): Promise<CampaignDto[]> {
    const rows = await this.prisma.campaign.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
    const out: CampaignDto[] = [];
    for (const c of rows) {
      let booked = 0;
      if (c.sentAt) {
        const ids = (await this.prisma.campaignRecipient.findMany({ where: { campaignId: c.id }, select: { userId: true } })).map((r) => r.userId);
        if (ids.length) booked = await this.prisma.booking.count({ where: { customerId: { in: ids }, createdAt: { gte: c.sentAt, lt: new Date(c.sentAt.getTime() + 7 * DAY) } } });
      }
      out.push(this.toDto(c, booked));
    }
    return out;
  }

  private toDto(c: Prisma.CampaignGetPayload<object>, booked: number): CampaignDto {
    return {
      id: c.id, name: c.name, channel: c.channel as CampaignChannel, audience: c.audience as CampaignAudience,
      bodyAr: c.bodyAr, bodyEn: c.bodyEn, status: c.status as CampaignDto['status'],
      scheduledAt: c.scheduledAt.toISOString(), sentAt: c.sentAt?.toISOString() ?? null,
      recipients: c.recipientsCount, sent: c.sentCount, failed: c.failedCount, bookingsWithin7Days: booked, createdAt: c.createdAt.toISOString(),
    };
  }

  async create(actor: AuthUser, input: CreateCampaignInput, now = new Date()): Promise<CampaignDto> {
    const audience = this.cleanAudience(input.audience);
    if (!this.channels().find((c) => c.channel === input.channel)?.ready) {
      throw new AppException(ErrorCode.CAMPAIGN_CHANNEL_NOT_CONFIGURED, HttpStatus.CONFLICT, { channel: input.channel });
    }
    const scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : now;
    if (Number.isNaN(scheduledAt.getTime())) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    const c = await this.prisma.$transaction(async (tx) => {
      const r = await tx.campaign.create({
        data: { name: input.name.trim(), channel: input.channel, audience: audience as Prisma.InputJsonValue, bodyAr: input.bodyAr.trim(), bodyEn: input.bodyEn?.trim() || null, status: 'SCHEDULED', scheduledAt, createdByUserId: actor.id },
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'CAMPAIGN_CREATED', entityType: 'CAMPAIGN', entityId: r.id, after: { channel: input.channel, audience, scheduledAt: scheduledAt.toISOString() } });
      return r;
    });
    if (scheduledAt <= now) await this.send(c.id, now);
    const fresh = await this.prisma.campaign.findUniqueOrThrow({ where: { id: c.id } });
    return this.toDto(fresh, 0);
  }

  async cancel(actor: AuthUser, id: string): Promise<CampaignDto> {
    const r = await this.prisma.$transaction(async (tx) => {
      const n = await tx.campaign.updateMany({ where: { id, status: 'SCHEDULED' }, data: { status: 'CANCELLED' } });
      if (n.count === 0) {
        const exists = await tx.campaign.count({ where: { id } });
        throw new AppException(exists ? ErrorCode.CAMPAIGN_NOT_EDITABLE : ErrorCode.CAMPAIGN_NOT_FOUND, exists ? HttpStatus.CONFLICT : HttpStatus.NOT_FOUND);
      }
      await this.audit.record(tx, { actorUserId: actor.id, action: 'CAMPAIGN_CANCELLED', entityType: 'CAMPAIGN', entityId: id });
      return tx.campaign.findUniqueOrThrow({ where: { id } });
    });
    return this.toDto(r, 0);
  }

  /** Jobs run: send every scheduled campaign whose time has come. */
  async runDue(now = new Date()): Promise<number> {
    const due = await this.prisma.campaign.findMany({ where: { status: 'SCHEDULED', scheduledAt: { lte: now } }, select: { id: true }, take: 10 });
    let n = 0;
    for (const { id } of due) if (await this.send(id, now)) n++;
    return n;
  }

  /** Claims the campaign (SCHEDULED -> SENDING once), sends to each recipient not reached yet, then SENT. */
  async send(id: string, now = new Date()): Promise<boolean> {
    const claimed = await this.prisma.campaign.updateMany({ where: { id, status: 'SCHEDULED' }, data: { status: 'SENDING' } });
    if (claimed.count === 0) return false;
    const c = await this.prisma.campaign.findUniqueOrThrow({ where: { id } });
    const ids = await this.audienceIds(c.audience as CampaignAudience, now);
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      const users = await this.prisma.user.findMany({ where: { id: { in: ids.slice(i, i + BATCH) } }, select: { id: true, name: true, phone: true, locale: true } });
      const done = new Set((await this.prisma.campaignRecipient.findMany({ where: { campaignId: id, userId: { in: users.map((u) => u.id) } }, select: { userId: true } })).map((r) => r.userId));
      for (const u of users) {
        if (done.has(u.id)) continue;
        const body = campaignText(u.locale === 'en' && c.bodyEn ? c.bodyEn : c.bodyAr, u.name);
        const status = await this.deliver(c.channel as CampaignChannel, c.id, u, body, c.name);
        if (status === 'SENT' || status === 'REDIRECTED') sent++; else failed++;
        await this.prisma.campaignRecipient.create({ data: { campaignId: id, userId: u.id, status } }).catch(() => undefined);
      }
    }
    await this.prisma.campaign.update({ where: { id }, data: { status: 'SENT', sentAt: now, recipientsCount: ids.length, sentCount: sent, failedCount: failed } });
    this.logger.log(`Campaign sent: ${sent} ok, ${failed} failed`);
    return true;
  }

  private async deliver(channel: CampaignChannel, campaignId: string, u: { id: string; phone: string | null }, body: string, title: string): Promise<string> {
    try {
      switch (channel) {
        case 'APP':
          await this.notifications.notify(this.prisma, u.id, { type: 'CAMPAIGN', titleAr: title, bodyAr: body, titleEn: title, bodyEn: body, data: { campaignId } });
          return 'SENT';
        case 'WHATSAPP_LITE':
          if (!u.phone || !this.whatsapp) return 'FAILED';
          return this.whatsapp.enqueue(u.phone, body) ? (this.whatsapp.redirectTo ? 'REDIRECTED' : 'SENT') : 'FAILED';
        default:
          if (!u.phone) return 'FAILED';
          return await this.messaging.send({ channel, to: u.phone, text: body, kind: 'CAMPAIGN', userId: u.id, campaignId });
      }
    } catch {
      return 'FAILED';
    }
  }
}
