import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { PageQueryDto } from '../common/paging.js';

export class CreatePaymentLinkDto {
  /** One of bookingId / orderId. */
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) bookingId?: string;
  /** A link for a whole order: paid oldest visit first. */
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) orderId?: string;
  /** SAR. Omitted = the whole outstanding amount (booking or order). Never more than it. */
  @ApiPropertyOptional({ example: 199 }) @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) amount?: number;
  /** Hours until it expires (1-168). Default 24. */
  @ApiPropertyOptional({ example: 24 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(168) expiresInHours?: number;
}

export class PaymentLinkQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ['PENDING', 'PAID', 'EXPIRED', 'CANCELLED'] }) @IsOptional() @IsIn(['PENDING', 'PAID', 'EXPIRED', 'CANCELLED']) status?: PaymentLinkState;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) bookingId?: string;
}

export class ConfirmPaymentDto {
  /** The charge id the gateway put on the return URL (tap_id). Checked with the gateway, never trusted alone. */
  @ApiProperty() @IsString() @MaxLength(100) chargeId!: string;
}

export type PaymentLinkState = 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';

export class PaymentLinkDto {
  @ApiProperty() id!: string;
  @ApiProperty() token!: string;
  @ApiProperty() url!: string;
  @ApiProperty() bookingId!: string;
  @ApiProperty({ description: 'SAR' }) amount!: number;
  @ApiProperty({ enum: ['PENDING', 'PAID', 'EXPIRED', 'CANCELLED'] }) status!: PaymentLinkState;
  @ApiProperty() expiresAt!: string;
  @ApiProperty({ type: String, nullable: true }) paidAt!: string | null;
  @ApiProperty() createdAt!: string;
  @ApiProperty({ type: Object, nullable: true }) customer!: { name: string; phone: string | null } | null;
  @ApiProperty() serviceNameAr!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Set for a whole-order link' }) orderId!: string | null;
}

/** What the public pay page shows (no customer contact details). */
export class PublicPaymentLinkDto {
  @ApiProperty() amount!: number;
  @ApiProperty({ enum: ['PENDING', 'PAID', 'EXPIRED', 'CANCELLED'] }) status!: PaymentLinkState;
  @ApiProperty() expiresAt!: string;
  @ApiProperty() serviceNameAr!: string;
  @ApiProperty() date!: string;
  @ApiProperty() startTime!: string;
  @ApiProperty({ description: 'First name only' }) customerFirstName!: string;
}
