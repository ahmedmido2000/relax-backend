import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { branchScope } from '../rbac/access.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { OVERVIEW_PERIODS, OverviewService, type OverviewDto, type OverviewPeriodKind } from './overview.service.js';
import { RefundsService, type RefundsReportDto } from './refunds.service.js';
import { ReportsService, type ReportSummaryDto } from './reports.service.js';

export class ReportQueryDto {
  @ApiProperty({ example: '2026-12-01', description: 'Local booking date, inclusive' }) @Matches(/^\d{4}-\d{2}-\d{2}$/) from!: string;
  @ApiProperty({ example: '2026-12-31', description: 'Local booking date, inclusive; at most 366 days after from' }) @Matches(/^\d{4}-\d{2}-\d{2}$/) to!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) branchId?: string;
}

export class OverviewQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) branchId?: string;
  /** Range for the KPIs, sources and top services: today, the last 7 days, or month to date (default). */
  @ApiPropertyOptional({ enum: OVERVIEW_PERIODS }) @IsOptional() @IsIn(OVERVIEW_PERIODS) period?: OverviewPeriodKind;
}

export class RefundsQueryDto {
  @ApiPropertyOptional({ example: '2026-12-01' }) @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @ApiPropertyOptional({ example: '2026-12-31' }) @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) branchId?: string;
}

/** Dashboard reports (reports:read; branch-scoped roles see their branches only). */
@ApiTags('reports')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly overviewService: OverviewService,
    private readonly refunds: RefundsService,
  ) {}

  /** Refunds (credit notes) for cancelled bookings in the range (by refund date). */
  @Permissions('reports:read')
  @Get('refunds')
  @ApiValidationError()
  refundList(@CurrentUser() user: AuthUser, @Query() q: RefundsQueryDto): Promise<RefundsReportDto> {
    return this.refunds.list(q, branchScope(user.access, 'reports:read'));
  }

  /** Dashboard home. Needs bookings:read; money only with reports:read, each action count only with its area's read permission. */
  @Permissions('bookings:read')
  @Get('overview')
  @ApiOkResponse({ description: 'Today, next 7 days, 14-day trend, month to date vs last month, action items' })
  @ApiValidationError()
  overview(@CurrentUser() user: AuthUser, @Query() q: OverviewQueryDto): Promise<OverviewDto> {
    return this.overviewService.overview(user.access, q.branchId, q.period);
  }

  @Permissions('reports:read')
  @Get('summary')
  @ApiOkResponse({ description: 'Bookings, revenue, payments, services, staff, branches and customers for the range' })
  @ApiValidationError()
  summary(@CurrentUser() user: AuthUser, @Query() q: ReportQueryDto): Promise<ReportSummaryDto> {
    return this.reports.summary(q, branchScope(user.access, 'reports:read'));
  }
}
