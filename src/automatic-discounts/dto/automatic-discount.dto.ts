import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Trim } from '../../common/validation.js';
import { COUPON_KINDS, type CouponKind } from '../../coupons/dto/coupon.dto.js';
import { MAX_MONEY_SAR } from '../../pricing/pricing-engine.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * F4: create an automatic discount (ADMIN). Applies to the services and add-ons of every booking that meets the
 * conditions (never the delivery fee). Money is SAR (VAT-inclusive, at most 2 decimals). Dates are inclusive local
 * dates (Asia/Riyadh); null/absent = no limit on that side.
 */
export class CreateAutomaticDiscountDto {
  @ApiProperty({ example: 'خصم اليوم الوطني' }) @Trim() @IsString() @MinLength(1) @MaxLength(100) nameAr!: string;
  @ApiPropertyOptional({ type: String, nullable: true, example: 'National Day offer' }) @IsOptional() @IsString() @MaxLength(100) nameEn?: string | null;

  @ApiProperty({ enum: COUPON_KINDS }) @IsIn(COUPON_KINDS) kind!: CouponKind;

  @ApiProperty({ example: 10, description: 'PERCENTAGE: 0 < value <= 100. FIXED: SAR > 0' })
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(MAX_MONEY_SAR) value!: number;

  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() active?: boolean;

  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-09-20' }) @IsOptional() @Matches(DATE) startDate?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-09-24' }) @IsOptional() @Matches(DATE) endDate?: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Minimum discountable amount (SAR, inclusive)' })
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY_SAR) minEligibleAmount?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Cap on the discount (SAR)' })
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(MAX_MONEY_SAR) maxDiscountAmount?: number | null;

  /** Period offer: only orders that include one of these services (empty = all). */
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(200) @IsString({ each: true }) @MaxLength(100, { each: true }) serviceIds?: string[];
  /** 0 = Sunday … 6 = Saturday (empty = every day). */
  @ApiPropertyOptional({ type: [Number] }) @IsOptional() @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) weekdays?: number[];
  /** Visit start between fromTime (inclusive) and toTime (exclusive), "HH:mm". Both or neither. */
  @ApiPropertyOptional({ type: String, nullable: true, example: '10:00' }) @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) fromTime?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, example: '14:00' }) @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/) toTime?: string | null;
}

/** Partial update. `active: false` deactivates, `active: true` reactivates (never deleted). */
export class UpdateAutomaticDiscountDto extends PartialType(CreateAutomaticDiscountDto) {}

export class AutomaticDiscountListQueryDto {
  @IsOptional() @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value)) @IsBoolean() active?: boolean;
}

/**
 * F4: public view of a current offer (GET /offers). Display fields only: no id, active flag, timestamps or other
 * administrative data. endDate = last day (inclusive, Riyadh) or null when open-ended.
 */
export interface PublicOfferDto {
  nameAr: string;
  nameEn: string | null;
  kind: CouponKind;
  value: number;
  minEligibleAmount: number | null;
  maxDiscountAmount: number | null;
  endDate: string | null;
  serviceIds: string[];
  weekdays: number[];
  fromTime: string | null;
  toTime: string | null;
}

export interface AutomaticDiscountDto {
  id: string;
  nameAr: string;
  nameEn: string | null;
  kind: CouponKind;
  value: number;
  active: boolean;
  startDate: string | null;
  endDate: string | null;
  minEligibleAmount: number | null;
  maxDiscountAmount: number | null;
  serviceIds: string[];
  weekdays: number[];
  fromTime: string | null;
  toTime: string | null;
  createdAt: string;
  updatedAt: string;
}
