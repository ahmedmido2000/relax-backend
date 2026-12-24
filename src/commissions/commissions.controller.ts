import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiConflictResponse, ApiForbiddenResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Trim } from '../common/validation.js';
import { CommissionPeriodsService, type CommissionAdjustmentDto, type CommissionPeriodDto, type UpcomingCommissionDto } from './commission-periods.service.js';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import {
  AdminCommissionDto,
  AdminCommissionPageDto,
  AdminCommissionQueryDto,
  CommissionRangeQueryDto,
  CommissionSummaryDto,
  MyCommissionDto,
} from './dto/commission.dto.js';
import { CommissionsService } from './commissions.service.js';
import { branchScope } from '../rbac/access.js';
import { Permissions } from '../rbac/permissions.decorator.js';

/** W2-F3: admin commission ledger and payouts. */
@ApiTags('commissions')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('commissions')
export class CommissionsController {
  constructor(private readonly commissions: CommissionsService) {}

  @Permissions('commissions:read')
  @Get()
  @ApiOkResponse({ type: AdminCommissionPageDto })
  @ApiValidationError()
  list(@CurrentUser() user: AuthUser, @Query() query: AdminCommissionQueryDto): Promise<AdminCommissionPageDto> {
    return this.commissions.list(query, branchScope(user.access, 'commissions:read'));
  }

  @Permissions('commissions:read')
  @Get('summary')
  @ApiOkResponse({ type: [CommissionSummaryDto] })
  @ApiValidationError()
  summary(@CurrentUser() user: AuthUser, @Query() query: CommissionRangeQueryDto): Promise<CommissionSummaryDto[]> {
    return this.commissions.summary(query, branchScope(user.access, 'commissions:read'));
  }

  @Permissions('commissions:pay')
  @Post(':id/pay')
  @HttpCode(200)
  @ApiOkResponse({ type: AdminCommissionDto })
  @ApiNotFoundError('COMMISSION_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'COMMISSION_ALREADY_PAID' })
  pay(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<AdminCommissionDto> {
    return this.commissions.pay(user, id);
  }
}

/** W2-F3: the signed-in staff member's own commissions. */
@ApiTags('commissions')
@Roles('STAFF')
@ApiAuthErrors()
@Controller('me/commissions')
export class MyCommissionsController {
  constructor(private readonly commissions: CommissionsService) {}

  @Get()
  @ApiOkResponse({ type: [MyCommissionDto] })
  @ApiValidationError()
  @ApiForbiddenResponse({ type: ErrorResponseDto, description: 'STAFF_PROFILE_NOT_FOUND' })
  listMine(@CurrentUser() user: AuthUser, @Query() query: CommissionRangeQueryDto): Promise<MyCommissionDto[]> {
    return this.commissions.listMine(user.id, query);
  }
}

export class CloseCommissionPeriodDto {
  @ApiProperty({ example: '2026-12-01' }) @Matches(/^\d{4}-\d{2}-\d{2}$/) from!: string;
  @ApiProperty({ example: '2026-12-31' }) @Matches(/^\d{4}-\d{2}-\d{2}$/) to!: string;
}
export class CreateCommissionAdjustmentDto {
  @ApiProperty() @IsString() @MaxLength(100) staffId!: string;
  /** SAR, positive (owed to her) or negative (to take back). */
  @ApiProperty({ example: -25 }) @IsNumber({ maxDecimalPlaces: 2 }) @Min(-100000) @Max(100000) amount!: number;
  @ApiProperty() @Trim() @IsString() @MinLength(2) @MaxLength(300) reason!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) bookingId?: string;
}
export class AdjustmentsQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) staffId?: string;
}

/** Commission periods (closing), adjustments, and the not-yet-earned estimate. */
@ApiTags('commissions')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('commission-periods')
export class CommissionPeriodsController {
  constructor(private readonly periods: CommissionPeriodsService) {}

  @Permissions('commissions:read')
  @Get()
  list(@CurrentUser() user: AuthUser): Promise<CommissionPeriodDto[]> {
    return this.periods.list(branchScope(user.access, 'commissions:read'));
  }

  /** What closing [from, to] would freeze, without closing. */
  @Permissions('commissions:read')
  @Get('preview')
  @ApiValidationError()
  preview(@CurrentUser() user: AuthUser, @Query() q: CloseCommissionPeriodDto) {
    return this.periods.preview(q.from, q.to, branchScope(user.access, 'commissions:read'));
  }

  /** Errors: COMMISSION_PERIOD_OVERLAP (409), INVALID_DATE_RANGE (400). */
  @Permissions('commissions:pay')
  @Post()
  @ApiValidationError()
  close(@CurrentUser() user: AuthUser, @Body() dto: CloseCommissionPeriodDto): Promise<CommissionPeriodDto> {
    return this.periods.close(user, dto.from, dto.to);
  }

  @Permissions('commissions:read')
  @Get('adjustments')
  adjustments(@CurrentUser() user: AuthUser, @Query() q: AdjustmentsQueryDto): Promise<CommissionAdjustmentDto[]> {
    return this.periods.listAdjustments(q.staffId, branchScope(user.access, 'commissions:read'));
  }

  @Permissions('commissions:pay')
  @Post('adjustments')
  @ApiValidationError()
  addAdjustment(@CurrentUser() user: AuthUser, @Body() dto: CreateCommissionAdjustmentDto): Promise<CommissionAdjustmentDto> {
    return this.periods.addAdjustment(user, dto);
  }

  @Permissions('commissions:read')
  @Get('upcoming')
  upcoming(@CurrentUser() user: AuthUser): Promise<UpcomingCommissionDto[]> {
    return this.periods.upcoming(branchScope(user.access, 'commissions:read'));
  }
}
