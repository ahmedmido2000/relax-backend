import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PageQueryDto } from '../../common/paging.js';
import { Transform } from 'class-transformer';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEnum, IsIn, IsNumber, IsOptional, Max, Min, IsString, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { SAUDI_MOBILE } from '../../account/dto/account.dto.js';
import { Trim } from '../../common/validation.js';
import { COUPON_CODE } from '../../coupons/dto/coupon.dto.js';
import { BookingPaymentStatus, BookingSource, BookingStatus } from '../../generated/prisma/enums.js';

/** Checkout: the booking is a gift for someone else (the visit is still at the address chosen). */
export class BookingGiftDto {
  @ApiProperty({ example: 'سارة' }) @Trim() @IsString() @MinLength(2) @MaxLength(100) recipientName!: string;
  @ApiProperty({ example: '0551234567' }) @Trim() @Matches(SAUDI_MOBILE) recipientPhone!: string;
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MaxLength(254) @Matches(/^[^\s@]+@[^\s@]+\.[^\s@]+$/) recipientEmail?: string;
  @ApiPropertyOptional({ description: 'Name shown on the gift' }) @IsOptional() @Trim() @IsString() @MaxLength(100) fromName?: string;
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @Trim() @IsString() @MaxLength(500) message?: string;
}

/** Slice 3: new local date and start time (a start offered by GET /availability/slots). */
export class RescheduleBookingDto {
  @ApiProperty({ example: '2026-12-02' }) @Matches(/^\d{4}-\d{2}-\d{2}$/) date!: string;
  @ApiProperty({ example: '11:00' }) @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime!: string;
}

/** The visit's address written at booking time (not saved to the customer's addresses); its city is the branch's. */
export class VisitAddressDto {
  @ApiPropertyOptional({ example: 'النرجس', description: 'District name' }) @IsOptional() @Trim() @IsString() @MaxLength(100) neighborhood?: string;
  @ApiProperty({ example: 'شارع الأمير سلطان، مبنى 12، الدور 3' }) @Trim() @IsString() @MinLength(3) @MaxLength(500) details!: string;
}

export class CreateBookingDto {
  /** Exactly one of serviceId / packageId. */
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) serviceId?: string;
  /** Slice 2: book a package (one visit at its own price and duration; no add-ons, coupons or automatic discounts). */
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) packageId?: string;
  /** Slice 2: client-generated key (8-64 chars); retrying with the same key returns the same booking. */
  @ApiPropertyOptional({ example: '5b0e6c1e-0a3b-4c0e-9d3e-1f2a3b4c5d6e' })
  @IsOptional() @Matches(/^[A-Za-z0-9-]{8,64}$/) requestId?: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(100) branchId!: string;
  @ApiProperty({ example: '2026-12-01', description: 'Local date (Asia/Riyadh)' }) @Matches(/^\d{4}-\d{2}-\d{2}$/) date!: string;
  @ApiProperty({ example: '10:00', description: 'A start time offered by GET /availability/slots' })
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  startTime!: string;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ArrayUnique() @IsString({ each: true }) @MaxLength(100, { each: true })
  addonIds?: string[];
  /** Checkout: more services in the same visit, after the main one (max 4, not with a package). An id may repeat (quantity). */
  @ApiPropertyOptional({ type: [String] })
  @IsOptional() @IsArray() @ArrayMaxSize(4) @IsString({ each: true }) @MaxLength(100, { each: true })
  extraServiceIds?: string[];
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @Trim() @IsString() @MaxLength(500) notes?: string;
  /**
   * A specific specialist; she must be free at that time. Omitted = the first free one. Customers may send it only
   * when the dashboard allows choosing (else STAFF_CHOICE_DISABLED, 403); no extra fee.
   */
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) staffId?: string;
  /** Site: one of the customer's saved addresses (GET /me/addresses); its city must be the branch's city. A copy is kept on the booking. */
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) addressId?: string;
  /** Instead of addressId: an address typed for this visit. Customers must send one of the two (ADDRESS_REQUIRED). */
  @ApiPropertyOptional({ type: () => VisitAddressDto }) @IsOptional() @ValidateNested() @Type(() => VisitAddressDto) visitAddress?: VisitAddressDto;
  /** F2: optional coupon. Trimmed and uppercased; empty = none. The server validates and prices it (never the client). */
  @ApiPropertyOptional({ example: 'RAMADAN15' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() || undefined : value))
  @IsString()
  @Matches(COUPON_CODE)
  couponCode?: string;
  /** Checkout: how she will pay. Stored for the team; CARD / TABBY are then paid with POST /me/orders/:id/pay. */
  @ApiPropertyOptional({ enum: ['CASH', 'BANK_TRANSFER', 'CARD', 'TABBY'] }) @IsOptional() @IsIn(['CASH', 'BANK_TRANSFER', 'CARD', 'TABBY']) paymentMethod?: 'CASH' | 'BANK_TRANSFER' | 'CARD' | 'TABBY';
  @ApiPropertyOptional({ type: BookingGiftDto }) @IsOptional() @ValidateNested() @Type(() => BookingGiftDto) gift?: BookingGiftDto;
}

export class CancelBookingDto {
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @Trim() @IsString() @MaxLength(500) reason?: string;
}

export class UpdateBookingStatusDto {
  @ApiProperty({ enum: ['CONFIRMED', 'ON_THE_WAY', 'IN_PROGRESS', 'COMPLETED', 'NO_SHOW', 'CANCELLED'] })
  @IsEnum(BookingStatus)
  status!: BookingStatus;
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @Trim() @IsString() @MaxLength(500) reason?: string;
}

/** Staff move their own bookings along: on the way, in progress, completed, or no-show. */
export class UpdateStaffBookingStatusDto {
  @ApiProperty({ enum: ['ON_THE_WAY', 'IN_PROGRESS', 'COMPLETED', 'NO_SHOW'] })
  @IsIn(['ON_THE_WAY', 'IN_PROGRESS', 'COMPLETED', 'NO_SHOW'])
  status!: 'ON_THE_WAY' | 'IN_PROGRESS' | 'COMPLETED' | 'NO_SHOW';
  /** COMPLETED: the customer's 4-digit code (required when the dashboard asks for it). */
  @ApiPropertyOptional({ example: '4821' }) @IsOptional() @Matches(/^\d{4}$/) completionCode?: string;
}

/** Staff declines an assigned booking (optional reason for the admin). */
export class DeclineStaffBookingDto {
  @ApiPropertyOptional({ maxLength: 300 })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

/** Staff view of an assigned booking: what is needed for the visit. No prices, payments or customer/staff ids. */
export class StaffBookingDto {
  @ApiProperty() id!: string;
  @ApiProperty({ type: Number, nullable: true, description: 'Booking number (no order money is included)' }) orderNumber!: number | null;
  @ApiProperty({ enum: BookingStatus }) status!: BookingStatus;
  @ApiProperty() date!: string;
  @ApiProperty() startTime!: string;
  @ApiProperty() endTime!: string;
  @ApiProperty() startsAt!: string;
  @ApiProperty() endsAt!: string;
  @ApiProperty() durationMinutes!: number;
  @ApiProperty() serviceNameAr!: string;
  @ApiProperty() branchId!: string;
  @ApiProperty({ description: 'Add-on names and minutes (no prices)' }) addons!: { nameAr: string; durationMinutes: number }[];
  @ApiProperty({ type: String, nullable: true }) customerNotes!: string | null;
  @ApiPropertyOptional({ type: Object, nullable: true, description: 'Site: copy of the saved address chosen at booking (AddressDto shape)' }) address!: Record<string, unknown> | null;
  @ApiProperty({ description: 'Customer name and phone only' }) customer!: { name: string; phone: string | null };
  @ApiProperty({ description: 'SAR, VAT-inclusive, computed by the server' }) totalPayable!: number;
  @ApiProperty({ description: 'SAR still to collect' }) amountDue!: number;
  @ApiProperty({ enum: ['UNPAID', 'PARTIALLY_PAID', 'PAID'] }) paymentStatus!: string;
}

export class AdminBookingQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: BookingStatus }) @IsOptional() @IsEnum(BookingStatus) status?: BookingStatus;
  @ApiPropertyOptional({ example: '2026-12-01' }) @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) date?: string;
  /** Dashboard: date range (local dates, inclusive). Ignored when `date` is given. */
  @ApiPropertyOptional({ example: '2026-12-01' }) @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @ApiPropertyOptional({ example: '2026-12-31' }) @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) branchId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) staffId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) customerId?: string;
  @ApiPropertyOptional({ enum: BookingSource }) @IsOptional() @IsEnum(BookingSource) source?: BookingSource;
  @ApiPropertyOptional({ enum: ['SERVICE', 'PACKAGE'] }) @IsOptional() @IsIn(['SERVICE', 'PACKAGE']) kind?: 'SERVICE' | 'PACKAGE';
  /** Dashboard: a stage id, or "none" for bookings with no stage. */
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) stageId?: string;
  /** Customer name, phone or email (partial), or the booking number. */
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MaxLength(100) q?: string;
  /** session (default): by session time, earliest first. newest: most recently created first. number_*: by booking number. */
  @ApiPropertyOptional({ enum: ['session', 'newest', 'number_asc', 'number_desc'] }) @IsOptional() @IsIn(['session', 'newest', 'number_asc', 'number_desc']) sort?: 'session' | 'newest' | 'number_asc' | 'number_desc';
}

/** Dashboard: a customer entered by an admin (phone booking etc.). Matched by phone to an existing customer first. */
export class NewBookingCustomerDto {
  @ApiProperty({ example: 'نورة العتيبي' }) @Trim() @IsString() @MinLength(2) @MaxLength(100) name!: string;
  @ApiProperty({ example: '0551234567' }) @Trim() @Matches(SAUDI_MOBILE) phone!: string;
}

/** Dashboard: POST /bookings/admin. Same rules and price as a site booking; exactly one of customerId / newCustomer. */
export class AdminCreateBookingDto extends CreateBookingDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) customerId?: string;
  @ApiPropertyOptional({ type: () => NewBookingCustomerDto })
  @IsOptional() @ValidateNested() @Type(() => NewBookingCustomerDto) newCustomer?: NewBookingCustomerDto;
  @ApiProperty({ enum: BookingSource, example: 'PHONE' }) @IsEnum(BookingSource) source!: BookingSource;
  /** true = created CONFIRMED (e.g. paid on the phone); default PENDING. */
  @ApiPropertyOptional() @IsOptional() @IsBoolean() confirm?: boolean;
  /**
   * Management (2026-12-17): the admin may set the service / package price for this booking (SAR, VAT-inclusive)
   * instead of the catalog price. Omitted = catalog price. Discounts, delivery and VAT are still computed by the server.
   */
  @ApiPropertyOptional({ example: 250, description: 'SAR, VAT-inclusive; overrides the catalog price for this booking' })
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100000) servicePrice?: number;
  /**
   * Dashboard: book this specialist at this time even if she is not free by the schedule (off hours, holiday,
   * overlapping booking). Needs staffId. The booking is marked availabilityOverridden.
   */
  @ApiPropertyOptional() @IsOptional() @IsBoolean() overrideAvailability?: boolean;
}

/** Dashboard: PATCH /bookings/:id/assignment. Move the booking and/or give it to another specialist. */
export class AdminMoveBookingDto {
  @ApiPropertyOptional({ example: '2026-12-02' }) @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) date?: string;
  @ApiPropertyOptional({ example: '11:00' }) @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) staffId?: string;
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @Trim() @IsString() @MaxLength(500) reason?: string;
}

/** A service added to the visit at checkout (copy at booking time). */
export class BookingExtraServiceDto {
  @ApiProperty() serviceId!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ description: 'SAR, VAT-inclusive' }) price!: number;
  @ApiProperty() durationMinutes!: number;
}

export class BookingAddonDto {
  @ApiProperty() id!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ description: 'SAR, VAT-inclusive' }) price!: number;
  @ApiProperty() durationMinutes!: number;
}

export class BookingPricingDto {
  @ApiProperty() discountableAmount!: number;
  @ApiProperty() discountAmount!: number;
  @ApiProperty({ type: String, nullable: true }) discountSource!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'F2: the coupon applied, if any' }) couponCode!: string | null;
  @ApiProperty() deliveryFee!: number;
  @ApiProperty({ example: 0.15 }) vatRate!: number;
  @ApiProperty({ description: 'VAT included in the total' }) vatAmount!: number;
  @ApiProperty() totalPayable!: number;
}

/** F2: POST /bookings/quote. A price preview only: nothing is written and no coupon use is reserved. */
export class BookingQuoteDto {
  @ApiProperty() endTime!: string;
  @ApiProperty() durationMinutes!: number;
  @ApiProperty({ type: BookingPricingDto }) pricing!: BookingPricingDto;
}

/** Customer view: no staff identity, no internal pricing breakdown. */
export interface BookingRefundDto { amount: number; destination: 'WALLET' | 'CARD' | 'TABBY'; status: 'PENDING' | 'SUCCEEDED' | 'FAILED' }
export interface CancelPreviewDto { feePercent: number; refund: number; wallet: number; online: number; onlineTo: 'CARD' | 'TABBY' }

export class CustomerBookingDto {
  @ApiProperty() id!: string;
  /** Stage 8: the order this visit belongs to (null for bookings made before orders). */
  @ApiProperty({ type: String, nullable: true }) orderId!: string | null;
  @ApiProperty({ type: Number, nullable: true, description: 'Booking number shown everywhere (the order number); null for bookings made before orders' }) orderNumber!: number | null;
  /** 4-digit code she gives the specialist at the end of the visit (null on older bookings). Never sent to staff. */
  @ApiProperty({ type: String, nullable: true }) completionCode!: string | null;
  /** Slice 2: set for a package booking (serviceNameAr / servicePrice then hold the package). */
  @ApiProperty({ type: String, nullable: true }) packageId!: string | null;
  @ApiProperty({ enum: BookingStatus }) status!: BookingStatus;
  @ApiProperty() date!: string;
  @ApiProperty() startTime!: string;
  @ApiProperty() endTime!: string;
  @ApiProperty() startsAt!: string;
  @ApiProperty() endsAt!: string;
  @ApiProperty() durationMinutes!: number;
  @ApiProperty() serviceId!: string;
  @ApiProperty() serviceNameAr!: string;
  @ApiProperty() branchId!: string;
  @ApiProperty({ type: [BookingAddonDto] }) addons!: BookingAddonDto[];
  @ApiProperty({ type: [BookingExtraServiceDto] }) extraServices!: BookingExtraServiceDto[];
  @ApiProperty({ type: BookingPricingDto }) pricing!: BookingPricingDto;
  @ApiProperty({ type: String, nullable: true }) customerNotes!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: ['CASH', 'BANK_TRANSFER', 'CARD', 'TABBY'] }) preferredPaymentMethod!: string | null;
  @ApiPropertyOptional({ type: BookingGiftDto, nullable: true }) gift!: BookingGiftDto | null;
  @ApiPropertyOptional({ type: Object, nullable: true, description: 'Site: copy of the saved address chosen at booking (AddressDto shape)' }) address!: Record<string, unknown> | null;
  @ApiProperty({ type: String, nullable: true }) cancelledAt!: string | null;
  @ApiProperty({ type: Number, nullable: true }) cancellationFeePercent!: number | null;
  @ApiProperty({ enum: BookingPaymentStatus, description: 'P5: from CONFIRMED manual payments; separate from status' })
  paymentStatus!: BookingPaymentStatus;
  @ApiProperty({ description: 'P5: sum of CONFIRMED payments (SAR)' }) paidAmount!: number;
  @ApiProperty({ description: 'Total payable minus confirmed payments (SAR, never negative)' }) remainingAmount!: number;
  @ApiProperty({ type: Number, nullable: true, description: 'SAR returned when it was cancelled (all destinations)' }) refundedAmount!: number | null;
  @ApiProperty({ type: Object, isArray: true, description: 'Where the money went: [{ amount, destination: WALLET | CARD | TABBY, status: PENDING | SUCCEEDED | FAILED }]' })
  refunds!: BookingRefundDto[];
  @ApiProperty({
    type: Object,
    nullable: true,
    description: 'If the customer cancelled right now: fee percent and SAR back (wallet part, and the part back to the card or Tabby). Null when she can no longer cancel.',
  })
  cancelPreview!: CancelPreviewDto | null;
  @ApiProperty() createdAt!: string;
}

/** Admin-only customer contact details on bookings and payments (never in customer or staff responses). */
export class CustomerContactDto {
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) email!: string | null;
  @ApiProperty({ type: String, nullable: true }) phone!: string | null;
}

export class AdminBookingDto extends CustomerBookingDto {
  @ApiProperty() customerId!: string;
  @ApiProperty() staffId!: string;
  @ApiProperty({ type: String, nullable: true }) cancelledByUserId!: string | null;
  @ApiProperty({ type: String, nullable: true }) cancellationReason!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Dashboard order stage (GET /order-stages)' }) stageId!: string | null;
  @ApiProperty({ description: 'Created by an admin outside the normal availability' }) availabilityOverridden!: boolean;
  @ApiProperty({ description: 'P1 engine breakdown' }) pricingBreakdown!: unknown;
  @ApiProperty({ type: () => CustomerContactDto, nullable: true, description: 'Admin only. Null if the account no longer exists.' })
  customer!: CustomerContactDto | null;
  @ApiProperty({ enum: BookingSource }) source!: BookingSource;
  @ApiProperty({ type: String, nullable: true, description: 'Admin who entered it; null = the customer' }) createdByUserId!: string | null;
  @ApiProperty({ type: String, nullable: true }) staffName!: string | null;
}
