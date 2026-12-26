import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { CommissionStatus } from '../../generated/prisma/enums.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Inclusive Riyadh dates on earnedAt. */
export class CommissionRangeQueryDto {
  @ApiPropertyOptional({ example: '2026-12-01', description: 'First day (Asia/Riyadh), inclusive' }) @IsOptional() @Matches(DATE) from?: string;
  @ApiPropertyOptional({ example: '2026-12-31', description: 'Last day (Asia/Riyadh), inclusive' }) @IsOptional() @Matches(DATE) to?: string;
}

export class AdminCommissionQueryDto extends CommissionRangeQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) staffId?: string;
  @ApiPropertyOptional({ enum: CommissionStatus }) @IsOptional() @IsIn(Object.values(CommissionStatus)) status?: CommissionStatus;
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10_000) page?: number;
  @ApiPropertyOptional({ default: 50, maximum: 200 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) pageSize?: number;
}

export class AdminCommissionDto {
  @ApiProperty() id!: string;
  @ApiProperty() bookingId!: string;
  @ApiProperty({ description: 'Booking number; last 6 characters of the id for bookings made before orders' }) bookingRef!: string;
  @ApiProperty({ type: String, nullable: true }) serviceNameAr!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Booking date (YYYY-MM-DD, Riyadh)' }) bookingDate!: string | null;
  @ApiProperty() staffId!: string;
  @ApiProperty({ type: String, nullable: true }) staffName!: string | null;
  @ApiProperty({ description: 'SAR: services + add-ons after discount, excluding VAT and delivery' }) basis!: number;
  @ApiProperty({ description: 'Percent' }) rate!: number;
  @ApiProperty({ enum: ['SERVICE', 'STAFF'], description: "Where the rate came from: the service's rate or the specialist's" }) rateSource!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Closed period it belongs to (frozen); null = open' }) periodId!: string | null;
  @ApiProperty({ description: 'SAR' }) amount!: number;
  @ApiProperty({ enum: CommissionStatus }) status!: CommissionStatus;
  @ApiProperty() earnedAt!: string;
  @ApiProperty({ type: String, nullable: true }) paidAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) paidByUserId!: string | null;
}

export class AdminCommissionPageDto {
  @ApiProperty({ type: [AdminCommissionDto] }) items!: AdminCommissionDto[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() pageSize!: number;
}

export class CommissionSummaryDto {
  @ApiProperty() staffId!: string;
  @ApiProperty({ type: String, nullable: true }) staffName!: string | null;
  @ApiProperty({ description: 'SAR earned in the range (EARNED + PAID)' }) earned!: number;
  @ApiProperty({ description: 'SAR already paid out' }) paid!: number;
  @ApiProperty({ description: 'SAR earned but not yet paid' }) pending!: number;
  @ApiProperty() count!: number;
}

/** Staff self-service: own commissions, with the basis for transparency (approved). */
export class MyCommissionDto {
  @ApiProperty() id!: string;
  @ApiProperty() bookingRef!: string;
  @ApiProperty({ type: String, nullable: true }) serviceNameAr!: string | null;
  @ApiProperty({ type: String, nullable: true }) bookingDate!: string | null;
  @ApiProperty({ description: 'SAR: services + add-ons after discount, excluding VAT and delivery' }) basis!: number;
  @ApiProperty() rate!: number;
  @ApiProperty() amount!: number;
  @ApiProperty({ enum: CommissionStatus }) status!: CommissionStatus;
  @ApiProperty() earnedAt!: string;
  @ApiProperty({ type: String, nullable: true }) paidAt!: string | null;
}
