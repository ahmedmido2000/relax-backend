import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsNumber, Max, IsOptional, IsString, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Trim } from '../common/validation.js';
import { BookingSource } from '../generated/prisma/enums.js';
import { AdminCreateBookingDto, CreateBookingDto, NewBookingCustomerDto } from '../bookings/dto/booking.dto.js';

/** Most visits one checkout may hold. */
export const MAX_ORDER_ITEMS = 6;

export class CheckoutOrderDto {
  @ApiProperty({ type: () => [CreateBookingDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_ORDER_ITEMS) @ValidateNested({ each: true }) @Type(() => CreateBookingDto)
  items!: CreateBookingDto[];
  /** Retry key: a lost response sent again returns the same order. */
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(8) @MaxLength(64) requestId?: string;
}

export class AdminCheckoutOrderDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) customerId?: string;
  @ApiPropertyOptional({ type: () => NewBookingCustomerDto })
  @IsOptional() @ValidateNested() @Type(() => NewBookingCustomerDto) newCustomer?: NewBookingCustomerDto;
  /** Where the order came from (each item repeats it, as POST /bookings/admin requires). */
  @ApiProperty({ enum: BookingSource }) @IsEnum(BookingSource) source!: BookingSource;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() confirm?: boolean;
  /** Each visit: the same fields as POST /bookings/admin (its customer fields are ignored; the order's are used). */
  @ApiProperty({ type: () => [AdminCreateBookingDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_ORDER_ITEMS) @ValidateNested({ each: true }) @Type(() => AdminCreateBookingDto)
  items!: AdminCreateBookingDto[];
}

/** One more visit for an existing order: the visit fields of POST /bookings/admin (customer and source come from the order). */
export class AddOrderItemDto extends OmitType(AdminCreateBookingDto, ['customerId', 'newCustomer', 'source'] as const) {}

export class PayOrderDto {
  @ApiProperty({ enum: ['CASH', 'CARD', 'BANK_TRANSFER'] }) @IsIn(['CASH', 'CARD', 'BANK_TRANSFER']) method!: 'CASH' | 'CARD' | 'BANK_TRANSFER';
  @ApiProperty({ description: 'SAR; split across the order bookings, oldest visit first' })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }) @Min(0.01) amount!: number;
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(2) @MaxLength(100) reference?: string;
}

export class CreditNoteInputDto {
  @ApiProperty() @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }) @Min(0.01) amount!: number;
  @ApiProperty() @Trim() @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class OrderPointsDto {
  @ApiProperty({ description: 'Whole loyalty points of the order customer' }) @IsInt() @Min(1) @Max(10_000_000) points!: number;
}

export class OrderDiscountDto {
  @ApiProperty({ description: 'SAR, VAT included; split across the unpaid visits' })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }) @Min(0.01) amount!: number;
  @ApiProperty() @Trim() @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class OrderQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) customerId?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsNumber() @Min(1) number?: number;
  @ApiPropertyOptional({ enum: ['UNPAID', 'PARTIALLY_PAID', 'PAID', 'CANCELLED'] }) @IsOptional() @IsIn(['UNPAID', 'PARTIALLY_PAID', 'PAID', 'CANCELLED'])
  status?: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'CANCELLED';
}

export interface OrderBookingDto {
  id: string; serviceNameAr: string; date: string; startTime: string; status: string; staffName: string | null;
  totalPayable: number; paidAmount: number; paymentStatus: string;
}
export interface OrderPaymentDto { id: string; bookingId: string; method: string; amount: number; status: string; createdAt: string; orderShare: boolean }
export interface CreditNoteDto { id: string; number: number; amount: number; reason: string; createdAt: string }
export interface OrderDto {
  id: string;
  /** Display number (#1001...). */
  number: number;
  customer: { id: string; name: string; phone: string | null } | null;
  source: string;
  createdAt: string;
  status: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'CANCELLED';
  /** All sums are computed by the server from the order's bookings. */
  totals: { total: number; paid: number; outstanding: number; credited: number };
  bookings: OrderBookingDto[];
  /** Visits of this order in branches the caller may not see (0 for everyone without a branch limit). Totals leave them out. */
  hiddenVisits: number;
  payments: OrderPaymentDto[];
  invoice: { number: number; issuedAt: string; total: number } | null;
  creditNotes: CreditNoteDto[];
}
