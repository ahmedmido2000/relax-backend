import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEmail, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { SAUDI_MOBILE } from '../account/dto/account.dto.js';
import { PageQueryDto } from '../common/paging.js';
import { ASCII_EMAIL, NormalizeEmail, Trim } from '../common/validation.js';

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

export type PayMethod = 'CARD' | 'TABBY';

export class CheckoutDto {
  /** Default CARD. */
  @ApiPropertyOptional({ enum: ['CARD', 'TABBY'] }) @IsOptional() @IsIn(['CARD', 'TABBY']) method?: PayMethod;
}

/** Contact details the payer types because Tabby needs them and the account lacks them. Used for this payment only. */
export type PayContact = { email?: string; phone?: string };

export class StartPaymentDto extends CheckoutDto {
  @ApiPropertyOptional({ example: 'noura@example.com', description: 'Tabby only: used when the account has no email, never saved to it' })
  @IsOptional() @NormalizeEmail() @IsEmail() @Matches(ASCII_EMAIL) @MaxLength(200) email?: string;
  @ApiPropertyOptional({ example: '0551234567', description: 'Tabby only: used when the account has no mobile, never saved to it' })
  @IsOptional() @Trim() @Matches(SAUDI_MOBILE) phone?: string;
}

export class PaymentMethodsDto {
  @ApiProperty({ enum: ['CARD', 'TABBY'], isArray: true, description: 'Online methods that are switched on' }) methods!: PayMethod[];
}

export class ConfirmPaymentDto extends CheckoutDto {
  /** The charge id the gateway put on the return URL (tap_id, or payment_id from Tabby). Checked with the gateway, never trusted alone. */
  @ApiProperty() @IsString() @MaxLength(100) chargeId!: string;
}

export type PaymentLinkState = 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';

export class PaymentLinkDto {
  @ApiProperty() id!: string;
  @ApiProperty() token!: string;
  @ApiProperty() url!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Null for a gift card link' }) bookingId!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Set for a gift card link' }) giftCardOrderId!: string | null;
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
  @ApiProperty({ enum: ['BOOKING', 'GIFT_CARD'] }) kind!: 'BOOKING' | 'GIFT_CARD';
  @ApiProperty() amount!: number;
  @ApiProperty({ enum: ['PENDING', 'PAID', 'EXPIRED', 'CANCELLED'] }) status!: PaymentLinkState;
  @ApiProperty() expiresAt!: string;
  @ApiProperty() serviceNameAr!: string;
  @ApiProperty({ description: 'Empty for a gift card' }) date!: string;
  @ApiProperty({ description: 'Empty for a gift card' }) startTime!: string;
  @ApiProperty({ description: 'First name only' }) customerFirstName!: string;
  @ApiProperty({ enum: ['CARD', 'TABBY'], isArray: true, description: 'Payment methods that are switched on' }) methods!: PayMethod[];
}
