import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { ImageUrlField, OfferDateField } from '../../common/catalog-media.js';
import { Trim } from '../../common/validation.js';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Package write body (W1 S5B). Business rules beyond field validation are enforced in PackagesService:
 * at least 2 services (PACKAGE_MIN_SERVICES), existing services (PACKAGE_SERVICE_NOT_FOUND),
 * originalPrice > price when set (PACKAGE_ORIGINAL_PRICE_INVALID), unique slug (PACKAGE_SLUG_TAKEN), and
 * activation only when every service is available (PACKAGE_HAS_INACTIVE_SERVICES).
 */
export class CreatePackageDto {
  @ApiProperty({ example: 'relax-escape', description: 'lowercase-kebab, unique' })
  @Trim()
  @Matches(SLUG)
  @MaxLength(100)
  slug!: string;

  @ApiProperty({ example: 'هروب الاسترخاء' })
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  nameAr!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  nameEn?: string | null;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  descriptionAr!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  descriptionEn?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Short label. Do not put prices here.' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  badgeAr?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  badgeEn?: string | null;

  @ApiProperty({ description: 'SAR, VAT-inclusive, max 2 decimals', example: 499 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  price!: number;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'SAR; must be greater than price; null = none' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  originalPrice?: number | null;

  @ApiProperty({ description: 'Set by the admin (15-1440); independent of the services total', example: 120 })
  @IsInt()
  @Min(15)
  @Max(1440)
  durationMinutes!: number;

  @ApiProperty({ type: [String], description: 'Included services in display order (min 2, unique, existing)' })
  @IsArray()
  @ArrayMaxSize(20)
  @ArrayUnique()
  @IsString({ each: true })
  serviceIds!: string[];

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  featured?: boolean;

  @ApiPropertyOptional({ default: true, description: 'Activating requires every included service to be available' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ description: 'Default: after the last package' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  sortOrder?: number;

  @ImageUrlField()
  imageUrl?: string | null;

  @OfferDateField('Offer start for the strike-through price; null = no start bound')
  offerStartsAt?: string | null;

  @OfferDateField('Offer end; after it the storefront hides originalPrice/savings; null = no end')
  offerEndsAt?: string | null;
}

/** Partial update. `serviceIds`, when sent, replaces the whole ordered list (in one transaction). */
export class UpdatePackageDto extends PartialType(CreatePackageDto) {}

/** Full display order: every package id (active and inactive), first to last. */
export class ReorderPackagesDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsString({ each: true })
  ids!: string[];
}
