import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { rejectNullFields } from '../common/validation.js';
import type { CouponKind } from '../coupons/dto/coupon.dto.js';
import type { AutomaticDiscount, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { fromDbDate, toDbDate } from '../staff/staff-rules.js';
import { assertValidAutomaticDiscount, type AutomaticDiscountState } from './automatic-discount-rules.js';
import type { AutomaticDiscountDto, CreateAutomaticDiscountDto, PublicOfferDto, UpdateAutomaticDiscountDto } from './dto/automatic-discount.dto.js';

export const AUTOMATIC_DISCOUNTS_LIST_LIMIT = 200;
export const PUBLIC_OFFERS_LIMIT = 20;

/** Today's date in Asia/Riyadh (YYYY-MM-DD), the business calendar used by the date windows. */
export const riyadhToday = (now: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

const money = (v: Prisma.Decimal | null) => (v === null ? null : moneyToApi(v));

export function toAutomaticDiscountDto(r: AutomaticDiscount): AutomaticDiscountDto {
  return {
    id: r.id,
    nameAr: r.nameAr,
    nameEn: r.nameEn,
    kind: r.kind as CouponKind,
    value: moneyToApi(r.value),
    active: r.active,
    startDate: r.startDate ? fromDbDate(r.startDate) : null,
    endDate: r.endDate ? fromDbDate(r.endDate) : null,
    minEligibleAmount: money(r.minEligibleAmount),
    maxDiscountAmount: money(r.maxDiscountAmount),
    serviceIds: r.serviceIds,
    weekdays: r.weekdays,
    fromTime: r.fromTime,
    toTime: r.toTime,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const stateOf = (d: AutomaticDiscountDto): AutomaticDiscountState => ({
  nameAr: d.nameAr,
  nameEn: d.nameEn,
  kind: d.kind,
  value: d.value,
  active: d.active,
  startDate: d.startDate,
  endDate: d.endDate,
  minEligibleAmount: d.minEligibleAmount,
  maxDiscountAmount: d.maxDiscountAmount,
});

const toData = (s: AutomaticDiscountState) => ({
  nameAr: s.nameAr,
  nameEn: s.nameEn,
  kind: s.kind,
  value: moneyFromApi(s.value),
  active: s.active,
  startDate: s.startDate ? toDbDate(s.startDate) : null,
  endDate: s.endDate ? toDbDate(s.endDate) : null,
  minEligibleAmount: s.minEligibleAmount === null ? null : moneyFromApi(s.minEligibleAmount),
  maxDiscountAmount: s.maxDiscountAmount === null ? null : moneyFromApi(s.maxDiscountAmount),
});

interface Targeting { serviceIds: string[]; weekdays: number[]; fromTime: string | null; toTime: string | null }

/** Both times or neither, from before to; services must exist. */
async function assertTargeting(db: Prisma.TransactionClient, t: Targeting): Promise<void> {
  const fields: { field: string; errors: string[] }[] = [];
  if ((t.fromTime === null) !== (t.toTime === null)) fields.push({ field: t.fromTime === null ? 'fromTime' : 'toTime', errors: ['requiredWithOther'] });
  else if (t.fromTime !== null && t.toTime !== null && t.fromTime >= t.toTime) fields.push({ field: 'toTime', errors: ['mustBeAfterFromTime'] });
  if (t.serviceIds.length) {
    const n = await db.service.count({ where: { id: { in: [...new Set(t.serviceIds)] } } });
    if (n !== new Set(t.serviceIds).size) fields.push({ field: 'serviceIds', errors: ['notFound'] });
  }
  if (fields.length) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields });
}
const targetingData = (t: Targeting) => ({ serviceIds: [...new Set(t.serviceIds)], weekdays: [...new Set(t.weekdays)].sort(), fromTime: t.fromTime, toTime: t.toTime });

/** PATCH merge: undefined = keep the current value, null = clear (nullable fields only). */
const pick = <T>(next: T | undefined, current: T): T => (next === undefined ? current : next);

/**
 * F4: admin management of automatic discounts. Never deleted (deactivate with active=false). Every write is audited
 * (entity AUTOMATIC_DISCOUNT). Bookings read the active ones when pricing (see bookings.service.ts).
 */
@Injectable()
export class AutomaticDiscountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(q: { active?: boolean }): Promise<AutomaticDiscountDto[]> {
    const rows = await this.prisma.automaticDiscount.findMany({
      where: q.active === undefined ? {} : { active: q.active },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: AUTOMATIC_DISCOUNTS_LIST_LIMIT,
    });
    return rows.map(toAutomaticDiscountDto);
  }

  /**
   * F4 public: offers a customer can get today: active, and today's Riyadh date inside the (inclusive) window.
   * Same order as the pricing engine sees them (oldest first). Display fields only.
   */
  async listCurrent(now: Date = new Date()): Promise<PublicOfferDto[]> {
    const today = toDbDate(riyadhToday(now));
    const rows = await this.prisma.automaticDiscount.findMany({
      where: {
        active: true,
        AND: [{ OR: [{ startDate: null }, { startDate: { lte: today } }] }, { OR: [{ endDate: null }, { endDate: { gte: today } }] }],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PUBLIC_OFFERS_LIMIT,
    });
    return rows.map((r) => ({
      nameAr: r.nameAr,
      nameEn: r.nameEn,
      kind: r.kind as CouponKind,
      value: moneyToApi(r.value),
      minEligibleAmount: money(r.minEligibleAmount),
      maxDiscountAmount: money(r.maxDiscountAmount),
      endDate: r.endDate ? fromDbDate(r.endDate) : null,
      serviceIds: r.serviceIds,
      weekdays: r.weekdays,
      fromTime: r.fromTime,
      toTime: r.toTime,
    }));
  }

  async create(actor: AuthUser, dto: CreateAutomaticDiscountDto): Promise<AutomaticDiscountDto> {
    const state: AutomaticDiscountState = {
      nameAr: dto.nameAr,
      nameEn: dto.nameEn?.trim() || null,
      kind: dto.kind,
      value: dto.value,
      active: dto.active ?? true,
      startDate: dto.startDate ?? null,
      endDate: dto.endDate ?? null,
      minEligibleAmount: dto.minEligibleAmount ?? null,
      maxDiscountAmount: dto.maxDiscountAmount ?? null,
    };
    assertValidAutomaticDiscount(state);
    const targeting: Targeting = { serviceIds: dto.serviceIds ?? [], weekdays: dto.weekdays ?? [], fromTime: dto.fromTime ?? null, toTime: dto.toTime ?? null };
    return this.prisma.$transaction(async (tx) => {
      await assertTargeting(tx, targeting);
      const row = await tx.automaticDiscount.create({ data: { ...toData(state), ...targetingData(targeting) } });
      const out = toAutomaticDiscountDto(row);
      await this.audit.record(tx, { actorUserId: actor.id, action: 'AUTOMATIC_DISCOUNT_CREATED', entityType: 'AUTOMATIC_DISCOUNT', entityId: row.id, after: out });
      return out;
    });
  }

  async update(actor: AuthUser, id: string, dto: UpdateAutomaticDiscountDto): Promise<AutomaticDiscountDto> {
    rejectNullFields(dto, ['nameAr', 'kind', 'value', 'active']);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM automatic_discounts WHERE id = ${id} FOR UPDATE`;
      const existing = await tx.automaticDiscount.findUnique({ where: { id } });
      if (!existing) throw new AppException(ErrorCode.AUTOMATIC_DISCOUNT_NOT_FOUND, HttpStatus.NOT_FOUND);
      const before = toAutomaticDiscountDto(existing);
      const current = stateOf(before);
      const next: AutomaticDiscountState = {
        nameAr: dto.nameAr ?? current.nameAr,
        nameEn: dto.nameEn === undefined ? current.nameEn : dto.nameEn?.trim() || null,
        kind: dto.kind ?? current.kind,
        value: dto.value ?? current.value,
        active: dto.active ?? current.active,
        startDate: pick(dto.startDate, current.startDate),
        endDate: pick(dto.endDate, current.endDate),
        minEligibleAmount: pick(dto.minEligibleAmount, current.minEligibleAmount),
        maxDiscountAmount: pick(dto.maxDiscountAmount, current.maxDiscountAmount),
      };
      assertValidAutomaticDiscount(next);
      const targeting: Targeting = {
        serviceIds: dto.serviceIds ?? existing.serviceIds, weekdays: dto.weekdays ?? existing.weekdays,
        fromTime: pick(dto.fromTime, existing.fromTime), toTime: pick(dto.toTime, existing.toTime),
      };
      await assertTargeting(tx, targeting);
      const row = await tx.automaticDiscount.update({ where: { id }, data: { ...toData(next), ...targetingData(targeting) } });
      const out = toAutomaticDiscountDto(row);
      await this.audit.record(tx, {
        actorUserId: actor.id, action: 'AUTOMATIC_DISCOUNT_UPDATED', entityType: 'AUTOMATIC_DISCOUNT', entityId: id, before, after: out,
      });
      return out;
    });
  }
}
