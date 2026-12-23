import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsIn, IsLatitude, IsLongitude, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { Trim } from '../../common/validation.js';

/** Saudi mobile: 05XXXXXXXX, 5XXXXXXXX or +9665XXXXXXXX. Stored as +9665XXXXXXXX. */
export const SAUDI_MOBILE = /^(?:\+966|00966|0)?5\d{8}$/;
export const normalizeSaudiMobile = (v: string): string => `+966${v.replace(/\D/g, '').slice(-9)}`;

/**
 * A search text as it can appear inside a stored +9665... mobile: spaces, dashes and the leading 0 (or 00) are dropped,
 * Arabic digits become Latin. Null when the text is not a (part of a) number.
 */
export function phoneSearchTerm(text: string): string | null {
  const latin = text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[\s-]/g, '');
  if (!/^\+?\d{3,}$/.test(latin)) return null;
  return latin.replace(/^00?/, '');
}

/** PATCH /me/profile. Email changes are not offered here (they need a new verification flow). */
export class UpdateProfileDto {
  @ApiPropertyOptional({ example: 'نورة العتيبي' })
  @IsOptional() @Trim() @IsString() @MinLength(2) @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: '0551234567', description: 'Saudi mobile; null removes it' })
  @IsOptional() @ValidateIf((_o, v) => v !== null) @Trim() @Matches(SAUDI_MOBILE)
  phone?: string | null;

  @ApiPropertyOptional({ example: 'noura@example.com', description: 'Only for an account without an email (signed up by mobile); an existing email is not changed here' })
  @IsOptional() @Trim() @IsEmail() @MaxLength(254)
  email?: string;

  @ApiPropertyOptional({ description: 'true = no marketing campaigns (booking notifications still arrive)' })
  @IsOptional() @IsBoolean()
  marketingOptOut?: boolean;
}

/** DELETE /me: the current password confirms the deletion. */
export class DeleteAccountDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(200) password!: string;
}

export class CreateAddressDto {
  @ApiProperty({ example: 'المنزل' }) @Trim() @IsString() @MinLength(1) @MaxLength(50) labelAr!: string;
  @ApiProperty({ example: 'city-riyadh' }) @IsString() @MinLength(1) @MaxLength(100) cityId!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @IsString() @MaxLength(100) neighborhoodId?: string | null;
  @ApiProperty({ example: 'شارع الأمير سلطان، عمارة 12، الدور 3' }) @Trim() @IsString() @MinLength(3) @MaxLength(500) details!: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'https link (e.g. Google Maps)' })
  @IsOptional() @ValidateIf((_o, v) => v !== null) @Matches(/^https:\/\/\S+$/) @MaxLength(500) mapUrl?: string | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @IsLatitude() latitude?: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @IsLongitude() longitude?: number | null;
  @ApiPropertyOptional({ description: 'Makes it the default (the previous default is unset)' }) @IsOptional() @IsBoolean() isDefault?: boolean;
}

export class UpdateAddressDto {
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(50) labelAr?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) cityId?: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @IsString() @MaxLength(100) neighborhoodId?: string | null;
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(3) @MaxLength(500) details?: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @Matches(/^https:\/\/\S+$/) @MaxLength(500) mapUrl?: string | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @IsLatitude() latitude?: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @IsLongitude() longitude?: number | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isDefault?: boolean;
}

export class AddressDto {
  @ApiProperty() id!: string;
  @ApiProperty() labelAr!: string;
  @ApiProperty() cityId!: string;
  @ApiProperty() cityNameAr!: string;
  @ApiProperty({ type: String, nullable: true }) neighborhoodId!: string | null;
  @ApiProperty({ type: String, nullable: true }) neighborhoodNameAr!: string | null;
  @ApiProperty() details!: string;
  @ApiProperty({ type: String, nullable: true }) mapUrl!: string | null;
  @ApiProperty({ type: Number, nullable: true }) latitude!: number | null;
  @ApiProperty({ type: Number, nullable: true }) longitude!: number | null;
  @ApiProperty() isDefault!: boolean;
  @ApiProperty() createdAt!: string;
}

export const FAVORITE_KINDS = ['SERVICE', 'PACKAGE'] as const;
export type FavoriteKind = (typeof FAVORITE_KINDS)[number];

export class AddFavoriteDto {
  @ApiProperty({ enum: FAVORITE_KINDS }) @IsIn(FAVORITE_KINDS) kind!: FavoriteKind;
  @ApiProperty({ description: 'Service or package id' }) @IsString() @MinLength(1) @MaxLength(100) itemId!: string;
}

export class FavoriteDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: FAVORITE_KINDS }) kind!: FavoriteKind;
  @ApiProperty() itemId!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ description: 'SAR, VAT-inclusive' }) price!: number;
  @ApiProperty({ type: String, nullable: true }) imageUrl!: string | null;
  @ApiProperty({ description: 'false when the item was archived since (kept so the customer sees it went away)' }) available!: boolean;
  @ApiProperty() createdAt!: string;
}
