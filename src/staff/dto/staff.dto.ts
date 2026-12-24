import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_PATTERN } from '../../auth/password-policy.js';
import { ASCII_EMAIL, NormalizeEmail, Trim } from '../../common/validation.js';

const TIME = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PHONE = /^\+?\d{7,15}$/;

// ───────────── Profile ─────────────

export class CreateStaffDto {
  @ApiProperty({ example: 'مريم صالح' }) @Trim() @IsString() @MinLength(1) @MaxLength(120) nameAr!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString() @MaxLength(120) nameEn?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, example: '+966551112233' })
  @IsOptional() @Trim() @Matches(PHONE) phone?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @NormalizeEmail() @IsEmail() @Matches(ASCII_EMAIL) @MaxLength(254) email?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString() @MaxLength(200) specialtyAr?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString() @MaxLength(1000) bioAr?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString() @MaxLength(200) specialtyEn?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString() @MaxLength(1000) bioEn?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'One branch per staff member; null = not assigned' })
  @IsOptional() @IsString() @MaxLength(64) branchId?: string | null;
  @ApiPropertyOptional({ description: 'Percent 0–100, max 2 decimals; default 30' })
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) commissionRate?: number;
  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Most active bookings per day; null = no limit' })
  @IsOptional() @IsInt() @Min(1) @Max(50) maxDailyBookings?: number | null;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional() @IsArray() @ArrayUnique() @ArrayMaxSize(100) @IsString({ each: true }) serviceIds?: string[];
}

/** Partial update of profile fields (services, status and account have their own endpoints). */
export class UpdateStaffDto extends PartialType(CreateStaffDto) {}

export class SetStaffServicesDto {
  @ApiProperty({ type: [String], description: 'Full list; replaces the current assignments' })
  @IsArray() @ArrayUnique() @ArrayMaxSize(100) @IsString({ each: true }) serviceIds!: string[];
}

export class StaffListQueryDto {
  @IsOptional() @IsString() @MaxLength(64) branchId?: string;
  @IsOptional() @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value)) @IsBoolean() active?: boolean;
}

// ───────────── Account ─────────────

export class CreateStaffAccountDto {
  @ApiProperty({ example: 'mariam.saleh@relax.sa' }) @NormalizeEmail() @IsEmail() @Matches(ASCII_EMAIL) @MaxLength(254) email!: string;
  @ApiProperty({ description: `Temporary password, ${PASSWORD_MIN_LENGTH}+ chars with a letter and a digit; must be changed at first login` })
  @IsString() @MinLength(PASSWORD_MIN_LENGTH) @MaxLength(PASSWORD_MAX_LENGTH) @Matches(PASSWORD_PATTERN) temporaryPassword!: string;
}

export class LinkStaffAccountDto {
  @ApiProperty({ description: 'An existing account with role STAFF that is not linked to another staff profile' })
  @IsString() @MinLength(1) @MaxLength(64) userId!: string;
}

export class ResetStaffPasswordDto {
  @ApiProperty() @IsString() @MinLength(PASSWORD_MIN_LENGTH) @MaxLength(PASSWORD_MAX_LENGTH) @Matches(PASSWORD_PATTERN) temporaryPassword!: string;
}

// ───────────── Schedule ─────────────

export class ShiftDto {
  @ApiProperty({ description: '0 = Sunday … 6 = Saturday' }) @IsInt() @Min(0) @Max(6) weekday!: number;
  @ApiProperty({ example: '10:00' }) @Matches(TIME) startTime!: string;
  @ApiProperty({ example: '18:00', description: '"24:00" allowed; an end before startTime is on the next day (16:00-01:00), at most 06:00' }) @Matches(TIME) endTime!: string;
}

export class SetWeeklyScheduleDto {
  @ApiProperty({ type: [ShiftDto], description: 'Full weekly schedule; several non-overlapping shifts per weekday' })
  @IsArray() @ArrayMaxSize(70) @ValidateNested({ each: true }) @Type(() => ShiftDto) shifts!: ShiftDto[];
}

export class CreateScheduleExceptionDto {
  @ApiProperty({ example: '2026-12-01', description: 'Local date (Asia/Riyadh)' }) @Matches(DATE) date!: string;
  @ApiProperty({ description: 'true = day off; false = custom hours (startTime/endTime required)' }) @IsBoolean() dayOff!: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @Matches(TIME) startTime?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @Matches(TIME) endTime?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString() @MaxLength(300) note?: string | null;
}

export class CreateTimeOffDto {
  @ApiProperty({ enum: ['LEAVE', 'BLOCKED'] }) @IsIn(['LEAVE', 'BLOCKED']) kind!: 'LEAVE' | 'BLOCKED';
  @ApiProperty({ example: '2026-12-01' }) @Matches(DATE) startDate!: string;
  @ApiProperty({ example: '2026-12-03' }) @Matches(DATE) endDate!: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'BLOCKED on a single day only' })
  @IsOptional() @Matches(TIME) startTime?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @Matches(TIME) endTime?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString() @MaxLength(300) reason?: string | null;
}

export class ScheduleQueryDto {
  @ApiPropertyOptional({ description: 'Local date; default = today in Asia/Riyadh' }) @IsOptional() @Matches(DATE) from?: string;
}
