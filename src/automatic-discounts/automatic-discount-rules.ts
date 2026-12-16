import { HttpStatus } from '@nestjs/common';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { CouponKind } from '../coupons/dto/coupon.dto.js';
import { validateAutomaticDiscount } from '../pricing/pricing-engine.js';

/** The full state of an automatic discount after a create or an update, validated before writing. */
export interface AutomaticDiscountState {
  nameAr: string;
  nameEn: string | null;
  kind: CouponKind;
  value: number;
  active: boolean;
  startDate: string | null;
  endDate: string | null;
  minEligibleAmount: number | null;
  maxDiscountAmount: number | null;
}

const ENGINE_FIELD: Record<string, string> = {
  'automaticDiscount.rule.value': 'value',
  'automaticDiscount.rule.kind': 'kind',
  'automaticDiscount.startsAt': 'startDate',
  'automaticDiscount.endsAt': 'endDate',
};

/**
 * F4: cross-field checks with the pricing engine's own validation, so every stored automatic discount is one the
 * engine accepts. Throws 400 INVALID_DATE_RANGE (end before start) or 400 VALIDATION_FAILED with field details.
 */
export function assertValidAutomaticDiscount(d: AutomaticDiscountState): void {
  if (d.startDate && d.endDate && d.endDate < d.startDate) {
    throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST);
  }
  const issues = validateAutomaticDiscount({
    id: 'candidate',
    rule: { kind: d.kind, value: d.value },
    active: d.active,
    startsAt: d.startDate ? new Date(`${d.startDate}T00:00:00Z`) : null,
    endsAt: d.endDate ? new Date(`${d.endDate}T00:00:00Z`) : null,
    minEligibleAmount: d.minEligibleAmount,
    maxDiscountAmount: d.maxDiscountAmount,
  });
  const fields = issues.map((i) => ({ field: ENGINE_FIELD[i.field] ?? i.field.replace(/^automaticDiscount\./, ''), errors: [i.code] }));
  if (fields.length > 0) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields });
}
