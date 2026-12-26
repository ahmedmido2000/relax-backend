import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const END_TIME = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;

export class AvailabilityQueryDto {
  @ApiPropertyOptional({ description: 'Exactly one of serviceId / packageId' }) @IsOptional() @IsString() @MinLength(1) @MaxLength(100) serviceId?: string;
  @ApiPropertyOptional({ description: 'Slice 2: a package (one visit, its own duration, no add-ons)' }) @IsOptional() @IsString() @MinLength(1) @MaxLength(100) packageId?: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(100) branchId!: string;
  @ApiProperty({ example: '2026-12-01', description: 'Local date in Asia/Riyadh' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date!: string;
  @ApiPropertyOptional({ description: 'Comma-separated add-on ids of the service (extend the duration)', example: 'add-1,add-2' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.split(',').map((s) => s.trim()).filter(Boolean) : value))
  @IsArray()
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  addonIds?: string[];
  @ApiPropertyOptional({ description: 'Comma-separated ids of more services in the same visit (not with a package)', example: 'srv-2,srv-3' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.split(',').map((s) => s.trim()).filter(Boolean) : value))
  @IsArray()
  @ArrayMaxSize(4)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  extraServiceIds?: string[];
}

/** Dashboard: who can take a visit at one start time. With bookingId the visit is that booking's own. */
export class StaffOptionsQueryDto {
  @ApiPropertyOptional({ description: 'The booking being moved: its service, add-ons, extras and branch are used, and it does not block its own time' })
  @IsOptional() @IsString() @MinLength(1) @MaxLength(100) bookingId?: string;
  @ApiPropertyOptional({ description: 'Without bookingId: exactly one of serviceId / packageId' }) @IsOptional() @IsString() @MinLength(1) @MaxLength(100) serviceId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) packageId?: string;
  @ApiPropertyOptional({ description: 'Required without bookingId' }) @IsOptional() @IsString() @MinLength(1) @MaxLength(100) branchId?: string;
  @ApiProperty({ example: '2026-12-01' }) @Matches(/^\d{4}-\d{2}-\d{2}$/) date!: string;
  @ApiProperty({ example: '18:00' }) @Matches(TIME) startTime!: string;
}

export const STAFF_UNAVAILABLE_REASONS = ['OUTSIDE_SHIFT', 'TIME_OFF', 'BUSY', 'NOT_QUALIFIED', 'TOO_SOON'] as const;
export type StaffUnavailableReason = (typeof STAFF_UNAVAILABLE_REASONS)[number];
export class StaffOptionDto {
  @ApiProperty() staffId!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty() available!: boolean;
  @ApiProperty({ enum: STAFF_UNAVAILABLE_REASONS, nullable: true, type: String, description: 'null when available. TOO_SOON: the start is past or under the minimum notice' })
  reason!: StaffUnavailableReason | null;
}

export class SlotDto {
  @ApiProperty({ example: '10:00' }) startTime!: string;
  @ApiProperty({ example: '11:30' }) endTime!: string;
  @ApiProperty({ example: '2026-12-01T10:00:00+03:00' }) startsAt!: string;
  @ApiProperty({ example: '2026-12-01T11:30:00+03:00' }) endsAt!: string;
  @ApiProperty({ description: 'How many staff members can take it (no staff identities are public)' }) availableStaffCount!: number;
}

export class AvailabilityResponseDto {
  @ApiProperty() date!: string;
  @ApiProperty({ example: 'Asia/Riyadh' }) timezone!: string;
  @ApiProperty({ example: '+03:00' }) utcOffset!: string;
  @ApiProperty({ type: String, nullable: true }) serviceId!: string | null;
  @ApiProperty({ type: String, nullable: true }) packageId!: string | null;
  @ApiProperty() branchId!: string;
  @ApiProperty({ description: 'Service + selected add-ons' }) durationMinutes!: number;
  @ApiProperty() slotIntervalMinutes!: number;
  @ApiProperty({ enum: ['OPEN', 'HOLIDAY'] }) status!: 'OPEN' | 'HOLIDAY';
  @ApiProperty({ type: [SlotDto] }) slots!: SlotDto[];
}

export class BranchHoursRangeDto {
  @ApiProperty({ description: '0 = Sunday … 6 = Saturday' }) @IsInt() @Min(0) @Max(6) weekday!: number;
  @ApiProperty({ example: '10:00' }) @Matches(TIME) startTime!: string;
  @ApiProperty({ example: '22:00', description: '"24:00" allowed' }) @Matches(END_TIME) endTime!: string;
}

export class SetBranchHoursDto {
  @ApiProperty({ type: [BranchHoursRangeDto], description: 'Full weekly hours; several non-overlapping ranges per weekday. [] = no branch-level limit' })
  @IsArray()
  @ArrayMaxSize(70)
  @ValidateNested({ each: true })
  @Type(() => BranchHoursRangeDto)
  hours!: BranchHoursRangeDto[];
}
