import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Trim } from '../../common/validation.js';
import { GROUP_KEY, ImageUrlField } from '../../common/catalog-media.js';
import { ValidateIf } from 'class-validator';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class CreateServiceCategoryDto {
  @ApiProperty({ example: 'royal-bath', description: 'lowercase-kebab, unique' })
  @Trim()
  @Matches(SLUG)
  @MaxLength(100)
  slug!: string;

  @ApiProperty({ example: 'الحمام الملكي' })
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  nameAr!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'Royal Bath' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  nameEn?: string | null;

  @ApiPropertyOptional({ description: 'Default: after the last category' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  sortOrder?: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'massage', description: 'Storefront group (lowercase-kebab); categories sharing it show as one group on the site' })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @Matches(GROUP_KEY)
  @MaxLength(50)
  groupKey?: string | null;

  @ImageUrlField()
  imageUrl?: string | null;
}

/** Partial update. Deactivating is refused (409 CATEGORY_HAS_ACTIVE_SERVICES) while the category has active services. */
export class UpdateServiceCategoryDto extends PartialType(CreateServiceCategoryDto) {}

/** Full display order: every category id (active and inactive), first to last. */
export class ReorderServiceCategoriesDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsString({ each: true })
  ids!: string[];
}

/** Public shape (unchanged since S2). */
export class ServiceCategoryDto {
  @ApiProperty() id!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ type: String, nullable: true }) nameEn!: string | null;
  @ApiProperty() sortOrder!: number;
  @ApiProperty() active!: boolean;
  @ApiProperty({ type: String, nullable: true }) groupKey!: string | null;
  @ApiProperty({ type: String, nullable: true }) imageUrl!: string | null;
}

/** Admin shape: public fields + how many services use the category. */
export class ServiceCategoryAdminDto extends ServiceCategoryDto {
  @ApiProperty({ description: 'All services in the category (active and inactive)' }) servicesCount!: number;
  @ApiProperty({ description: 'Active services in the category' }) activeServicesCount!: number;
}
