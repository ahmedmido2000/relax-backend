import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags, PartialType } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { Trim } from '../common/validation.js';
import { branchScope } from '../rbac/access.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { SessionPacksService, type SessionPackDto, type SessionPlanDto } from './session-packs.service.js';

export class CreateSessionPlanDto {
  @ApiProperty({ example: 'باقة 5 جلسات مساج' }) @Trim() @IsString() @MinLength(1) @MaxLength(100) nameAr!: string;
  @ApiProperty() @IsString() @MaxLength(100) serviceId!: string;
  @ApiProperty({ example: 5 }) @IsInt() @Min(2) @Max(100) sessions!: number;
  @ApiProperty({ example: 1500 }) @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(1_000_000) price!: number;
  @ApiProperty({ example: 90, description: 'Days the pack stays valid after the sale' }) @IsInt() @Min(1) @Max(1095) validityDays!: number;
}
class PlanEditable {
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(100) nameAr?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(2) @Max(100) sessions?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(1_000_000) price?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(1095) validityDays?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}
export class UpdateSessionPlanDto extends PartialType(PlanEditable) {}
export class SellSessionPackDto {
  @ApiProperty() @IsString() @MaxLength(100) customerId!: string;
  @ApiProperty() @IsString() @MaxLength(100) planId!: string;
  @ApiProperty({ enum: ['CASH', 'CARD', 'BANK_TRANSFER'] }) @IsIn(['CASH', 'CARD', 'BANK_TRANSFER']) paidMethod!: 'CASH' | 'CARD' | 'BANK_TRANSFER';
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) reference?: string;
}
export class UseSessionDto { @ApiProperty() @IsString() @MaxLength(100) bookingId!: string; }
export class PacksQueryDto { @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) customerId?: string; }

/** Prepaid session packs (sell, use on a booking, stop). */
@ApiTags('session-packs')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller()
export class SessionPacksController {
  constructor(private readonly packs: SessionPacksService) {}

  @Permissions('payments:read') @Get('session-plans')
  plans(): Promise<SessionPlanDto[]> { return this.packs.plans(); }

  @Permissions('payments:confirm') @Post('session-plans') @ApiValidationError()
  createPlan(@CurrentUser() u: AuthUser, @Body() dto: CreateSessionPlanDto): Promise<SessionPlanDto> { return this.packs.createPlan(u, dto); }

  @Permissions('payments:confirm') @Patch('session-plans/:id') @ApiValidationError()
  updatePlan(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: UpdateSessionPlanDto): Promise<SessionPlanDto> { return this.packs.updatePlan(u, id, dto); }

  @Permissions('payments:read') @Get('session-packs')
  list(@CurrentUser() u: AuthUser, @Query() q: PacksQueryDto): Promise<SessionPackDto[]> { return this.packs.packs(q, undefined, u); }

  /** Packs of the booking's customer that can pay this booking now. */
  @Permissions('payments:read') @Get('session-packs/for-booking/:bookingId')
  usable(@CurrentUser() u: AuthUser, @Param('bookingId') bookingId: string): Promise<SessionPackDto[]> { return this.packs.usableFor(bookingId, undefined, branchScope(u.access, 'payments:read')); }

  @Permissions('payments:confirm') @Post('session-packs') @ApiValidationError()
  sell(@CurrentUser() u: AuthUser, @Body() dto: SellSessionPackDto): Promise<SessionPackDto> { return this.packs.sell(u, dto); }

  /** Errors: SESSION_PACK_NOT_USABLE (409, details.reason). */
  @Permissions('payments:confirm') @Post('session-packs/:id/use') @HttpCode(200) @ApiValidationError()
  use(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: UseSessionDto): Promise<SessionPackDto> { return this.packs.use(u, id, dto.bookingId); }

  @Permissions('payments:confirm') @Post('session-packs/:id/cancel') @HttpCode(200)
  cancel(@CurrentUser() u: AuthUser, @Param('id') id: string): Promise<SessionPackDto> { return this.packs.cancel(u, id); }
}
