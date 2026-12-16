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
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.automaticDiscount.create({ data: toData(state) });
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
      const row = await tx.automaticDiscount.update({ where: { id }, data: toData(next) });
      const out = toAutomaticDiscountDto(row);
      await this.audit.record(tx, {
        actorUserId: actor.id, action: 'AUTOMATIC_DISCOUNT_UPDATED', entityType: 'AUTOMATIC_DISCOUNT', entityId: id, before, after: out,
      });
      return out;
    });
  }
}
