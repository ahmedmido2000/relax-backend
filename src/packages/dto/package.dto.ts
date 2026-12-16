import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Public package: the frontend `SpaPackage` contract plus additive English/sortOrder fields. */
export class PackageDto {
  @ApiProperty({ example: 'pkg-1' }) id!: string;
  @ApiProperty({ example: 'relax-escape' }) slug!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ type: String, nullable: true }) nameEn!: string | null;
  @ApiProperty({ description: 'SAR, VAT-inclusive' }) price!: number;
  @ApiPropertyOptional({ description: 'SAR, VAT-inclusive; omitted when the package has no original price' })
  originalPrice?: number;
  @ApiProperty({ description: 'max(0, originalPrice - price); 0 without originalPrice' }) savings!: number;
  @ApiProperty({ description: 'Set by the admin; independent of the services total' }) durationMinutes!: number;
  @ApiProperty({ type: [String], description: 'Included services, in package order' }) serviceIds!: string[];
  @ApiProperty({ type: [String], description: 'Current Arabic names of the included services (never stored copies)' })
  serviceNames!: string[];
  /** English service names (Arabic where none), for English pages. */
  serviceNamesEn!: string[];
  @ApiProperty({ description: 'Arabic description' }) description!: string;
  @ApiProperty({ description: "Arabic badge ('' when none)" }) badgeText!: string;
  @ApiProperty() active!: boolean;
  @ApiProperty() featured!: boolean;
  @ApiProperty({ type: String, nullable: true }) descriptionEn!: string | null;
  @ApiProperty({ type: String, nullable: true }) badgeEn!: string | null;
  @ApiProperty() sortOrder!: number;
  @ApiProperty({ type: String, nullable: true }) imageUrl!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Public: null outside the offer window' }) offerStartsAt!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Public: null outside the offer window. Show a countdown only when set.' }) offerEndsAt!: string | null;
}

export class PackageServiceDto {
  @ApiProperty() id!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ type: String, nullable: true }) nameEn!: string | null;
  @ApiProperty({ description: 'SAR, VAT-inclusive' }) price!: number;
  @ApiProperty() durationMinutes!: number;
  @ApiProperty() active!: boolean;
  @ApiProperty() categoryActive!: boolean;
  @ApiProperty({ description: 'active AND categoryActive' }) available!: boolean;
}

/** Admin package: public fields + services with availability + informational totals. */
export class PackageAdminDto extends PackageDto {
  @ApiProperty({ type: [PackageServiceDto] }) services!: PackageServiceDto[];
  @ApiProperty({ description: 'Sum of the current service prices (information only)' }) servicesTotalPrice!: number;
  @ApiProperty({ description: 'Sum of the service durations (information only)' }) servicesTotalDuration!: number;
  @ApiProperty({ description: 'True if any included service is inactive or in an inactive category' })
  hasUnavailableServices!: boolean;
}
