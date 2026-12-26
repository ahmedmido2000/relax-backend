import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PageQueryDto } from '../../common/paging.js';
import { IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Trim } from '../../common/validation.js';
import { BookingStatus, PaymentMethod, PaymentStatus } from '../../generated/prisma/enums.js';
import { CustomerContactDto } from '../../bookings/dto/booking.dto.js';

/**
 * P5 + F6. CASH / BANK_TRANSFER / WALLET: `amount` in SAR (required). LOYALTY_POINTS: `points` (whole points,
 * required) and no amount; the server converts points to SAR. WALLET and LOYALTY_POINTS are confirmed immediately.
 */
export class SubmitPaymentDto {
  /** CARD is recorded by an admin only (RecordPaymentDto). */
  @ApiProperty({ enum: ['CASH', 'BANK_TRANSFER', 'WALLET', 'LOYALTY_POINTS'] })
  @IsIn(['CASH', 'BANK_TRANSFER', 'WALLET', 'LOYALTY_POINTS'])
  method!: Exclude<PaymentMethod, 'CARD'>;
  @ApiPropertyOptional({ description: 'SAR, max 2 decimals; at most the booking outstanding amount. Not for LOYALTY_POINTS.', example: 400.5 })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0.01)
  amount?: number;
  @ApiPropertyOptional({ description: 'LOYALTY_POINTS only: whole points to spend (at least the minimum redemption)', example: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000_000)
  points?: number;
  @ApiPropertyOptional({ description: 'Bank transfer reference (required for BANK_TRANSFER)', maxLength: 100 })
  @IsOptional()
  @Trim()
  @IsString()
  @MinLength(4)
  @MaxLength(100)
  @Matches(/^[\p{L}\p{N} ._\-/#]+$/u)
  reference?: string;
}

/** Admin: a payment taken outside the site (cash, card terminal, bank transfer), recorded as CONFIRMED at once. */
export class RecordPaymentDto {
  @ApiProperty() @IsString() @MaxLength(100) bookingId!: string;
  @ApiProperty({ enum: ['CASH', 'CARD', 'BANK_TRANSFER'] }) @IsIn(['CASH', 'CARD', 'BANK_TRANSFER']) method!: 'CASH' | 'CARD' | 'BANK_TRANSFER';
  @ApiProperty({ description: 'SAR, max 2 decimals; at most the booking outstanding amount', example: 200 })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0.01)
  amount!: number;
  @ApiPropertyOptional({ description: 'Receipt / transfer reference (optional)', maxLength: 100 })
  @IsOptional()
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @Matches(/^[\p{L}\p{N} ._\-/#]+$/u)
  reference?: string;
}

export class RejectPaymentDto {
  @ApiProperty({ maxLength: 500 }) @Trim() @IsString() @MinLength(3) @MaxLength(500) reason!: string;
}

export class AdminPaymentQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: PaymentStatus }) @IsOptional() @IsEnum(PaymentStatus) status?: PaymentStatus;
  @ApiPropertyOptional({ enum: PaymentMethod }) @IsOptional() @IsEnum(PaymentMethod) method?: PaymentMethod;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) bookingId?: string;
}

export class PaymentDto {
  @ApiProperty() id!: string;
  @ApiProperty() bookingId!: string;
  @ApiProperty({ enum: PaymentMethod }) method!: PaymentMethod;
  @ApiProperty() amount!: number;
  @ApiProperty({ type: String, nullable: true }) reference!: string | null;
  @ApiProperty({ enum: PaymentStatus }) status!: PaymentStatus;
  @ApiProperty({ type: String, nullable: true }) rejectionReason!: string | null;
  @ApiProperty() submittedAt!: string;
  @ApiProperty({ type: String, nullable: true }) reviewedAt!: string | null;
}

export class AdminPaymentDto extends PaymentDto {
  @ApiProperty({ type: Number, nullable: true, description: 'Number of the booking' }) orderNumber!: number | null;
  @ApiProperty() customerId!: string;
  @ApiProperty({ type: String, nullable: true }) reviewedByUserId!: string | null;
  @ApiProperty({ description: 'Booking total (SAR)' }) bookingTotal!: number;
  @ApiProperty({ description: 'Confirmed so far on the booking (SAR)' }) bookingPaidAmount!: number;
  @ApiProperty({ enum: BookingStatus, description: 'Status of the booking (payments of cancelled / no-show bookings cannot be confirmed)' })
  bookingStatus!: BookingStatus;
  @ApiProperty({ type: () => CustomerContactDto, nullable: true, description: 'Admin only. Null if the account no longer exists.' })
  customer!: CustomerContactDto | null;
}
