import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Trim } from '../../common/validation.js';

/** Saudi landline or mobile in E.164, e.g. +966112345678 or +966501234567. */
const SAUDI_PHONE = /^\+966\d{8,9}$/;

export class CreateBranchDto {
  @ApiProperty({ example: 'city-riyadh' })
  @IsString()
  @MinLength(1)
  cityId!: string;

  @ApiProperty({ example: 'الرياض' })
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  nameAr!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'Riyadh' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  nameEn?: string | null;

  @ApiProperty({ example: '+966112345678' })
  @Matches(SAUDI_PHONE)
  phone!: string;

  @ApiProperty({ example: 'طريق أنس بن مالك، حي الملقا، الرياض' })
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  addressAr!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  addressEn?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'السبت - الخميس: 9:00 ص - 11:00 م' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  workingHoursSummaryAr?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'null or empty clears it' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  workingHoursSummaryEn?: string | null;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Most active bookings per day for the branch; null = no limit' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  maxDailyBookings?: number | null;
}

export class UpdateBranchDto extends PartialType(CreateBranchDto) {}

/**
 * Response shape. Keeps the frontend `Branch` fields (`address`, `workingHoursSummary`,
 * `cityName` are the Arabic values) and adds the English counterparts.
 */
export class BranchDto {
  @ApiProperty() id!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ type: String, nullable: true }) nameEn!: string | null;
  @ApiProperty() cityId!: string;
  @ApiProperty() cityName!: string;
  @ApiProperty({ type: String, nullable: true }) cityNameEn!: string | null;
  @ApiProperty() phone!: string;
  @ApiProperty() address!: string;
  @ApiProperty({ type: String, nullable: true }) addressEn!: string | null;
  @ApiProperty() active!: boolean;
  @ApiProperty() workingHoursSummary!: string;
  @ApiProperty({ type: String, nullable: true }) workingHoursSummaryEn!: string | null;
  @ApiProperty({ description: 'Number of active staff assigned to the branch' }) staffCount!: number;
  @ApiProperty({ type: Number, nullable: true, description: 'Admin only' }) maxDailyBookings?: number | null;
}
