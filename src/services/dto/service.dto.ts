import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, ValidateNested, IsBoolean, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Type } from 'class-transformer';
import { Trim } from '../../common/validation.js';
import { ImageUrlField, OfferDateField } from '../../common/catalog-media.js';
import { ServiceHighlightDto } from './service-highlight.dto.js';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

/**
 * Service scalars + categoryId. Add-ons, highlights (benefits/includes) and categories are read-only this slice.
 * `rating` / `reviewsCount` are a cache (recomputed from reviews later) and are not writable.
 */
export class CreateServiceDto {
  @ApiProperty({ example: 'moroccan-royal-bath', description: 'lowercase-kebab, unique' })
  @Trim()
  @Matches(SLUG)
  @MaxLength(100)
  slug!: string;

  @ApiProperty({ example: 'cat-royal-bath' })
  @IsString()
  @MinLength(1)
  categoryId!: string;

  @ApiProperty({ example: 'الحمام المغربي الملكي الفاخر' })
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  nameAr!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'Royal Moroccan Bath' })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  nameEn?: string | null;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  shortDescriptionAr!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  shortDescriptionEn?: string | null;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(3000)
  descriptionAr!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  descriptionEn?: string | null;

  @ApiProperty({ description: 'SAR, VAT-inclusive, max 2 decimals', example: 349 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  price!: number;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'SAR, VAT-inclusive; null = no strike-through price' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  originalPrice?: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Commission percent for this service (wins over the specialist rate); null = her rate' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  commissionRate?: number | null;

  @ApiProperty({ example: 90 })
  @IsInt()
  @Min(5)
  @Max(600)
  durationMinutes!: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  popular?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ example: '#CF3A69' })
  @IsOptional()
  @Matches(HEX_COLOR)
  accentColor?: string;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  sortOrder?: number;

  @ImageUrlField()
  imageUrl?: string | null;

  @OfferDateField('Offer start for the strike-through price; null = no start bound')
  offerStartsAt?: string | null;

  @OfferDateField('Offer end; after it the storefront hides originalPrice/savings; null = no end')
  offerEndsAt?: string | null;
}

export class UpdateServiceDto extends PartialType(CreateServiceDto) {}

export class ServiceAddonDto {
  @ApiProperty() id!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ description: 'SAR, VAT-inclusive' }) price!: number;
  @ApiProperty() durationMinutes!: number;
  @ApiProperty() descriptionAr!: string;
}

/** Response: the frontend `SpaService` shape exactly, plus additive `categoryId` / `categoryEn`. */
export class ServiceBranchPriceDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(100) branchId!: string;
  @ApiProperty({ description: 'SAR, VAT-inclusive' }) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100000) price!: number;
}

/** PUT /services/:id/branch-prices: the full list (replaces the previous one; [] = same price in every branch). */
export class SetServiceBranchPricesDto {
  @ApiProperty({ type: () => [ServiceBranchPriceDto] })
  @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ServiceBranchPriceDto) prices!: ServiceBranchPriceDto[];
}

export class ServiceDto {
  @ApiProperty() id!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ type: String, nullable: true }) nameEn!: string | null;
  @ApiProperty({ description: 'Category name (Arabic), for UI parity' }) category!: string;
  @ApiProperty() categoryId!: string;
  @ApiProperty({ type: String, nullable: true }) categoryEn!: string | null;
  @ApiProperty({ description: 'SAR, VAT-inclusive' }) price!: number;
  @ApiProperty({ type: () => [ServiceBranchPriceDto], description: 'Branches with their own price; others use `price`' }) branchPrices!: ServiceBranchPriceDto[];
  @ApiPropertyOptional({ description: 'Omitted when there is no strike-through price' }) originalPrice?: number;
  @ApiProperty() durationMinutes!: number;
  @ApiProperty({ description: 'Arabic' }) shortDescription!: string;
  @ApiProperty({ description: 'Arabic' }) description!: string;
  @ApiProperty({ type: [String], description: 'Arabic, in display order' }) benefits!: string[];
  @ApiProperty({ type: [String], description: 'Arabic, in display order' }) includes!: string[];
  @ApiProperty({ type: [String], description: 'English benefits (Arabic where none)' }) benefitsEn!: string[];
  @ApiProperty({ type: [String], description: 'English includes (Arabic where none)' }) includesEn!: string[];
  @ApiProperty() popular!: boolean;
  @ApiProperty() active!: boolean;
  @ApiProperty({ description: 'Cached marketing value' }) rating!: number;
  @ApiProperty({ description: 'Cached marketing value' }) reviewsCount!: number;
  @ApiProperty() accentColor!: string;
  @ApiProperty({ type: [ServiceAddonDto] }) addons!: ServiceAddonDto[];
  // Additive (not in the mock shape), used by the admin edit form:
  @ApiProperty({ type: String, nullable: true }) shortDescriptionEn!: string | null;
  @ApiProperty({ type: String, nullable: true }) descriptionEn!: string | null;
  @ApiProperty() sortOrder!: number;
  @ApiProperty({
    type: [ServiceHighlightDto],
    description: 'Benefits + includes with textEn, ordered by kind then sortOrder. Public: active only; admin token: all.',
  })
  highlights!: ServiceHighlightDto[];
  @ApiProperty({ type: String, nullable: true }) imageUrl!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Public: null outside the offer window' }) offerStartsAt!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Public: null outside the offer window. Show a countdown only when set.' }) offerEndsAt!: string | null;
  @ApiProperty({ description: 'Popularity: confirmed + completed bookings in the last 90 days' }) bookingsCount!: number;
  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Admins only: commission percent for this service' }) commissionRate?: number | null;
}
