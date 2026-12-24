import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { BlockedPeriodsService } from './blocked-periods.service.js';
import { BlockedPeriodDto, BlockedPeriodListQueryDto, CreateBlockedPeriodDto, CreatedBlockedPeriodDto } from './dto/blocked-period.dto.js';

/** Blocked periods (closures with exact times) for one branch or all branches. Changes need the holidays permissions. */
@ApiTags('holidays')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('blocked-periods')
export class BlockedPeriodsController {
  constructor(private readonly periods: BlockedPeriodsService) {}

  // Anyone who reads bookings also needs to see why a time is closed.
  @Permissions('holidays:read', 'bookings:read')
  @Get()
  @ApiOkResponse({ type: [BlockedPeriodDto] })
  @ApiValidationError()
  list(@Query() q: BlockedPeriodListQueryDto): Promise<BlockedPeriodDto[]> {
    return this.periods.list(q);
  }

  /** Errors: INVALID_DATE_RANGE (400: end before start, fully in the past, longer than 62 days), BRANCH_NOT_FOUND (400). */
  @Permissions('holidays:create')
  @Post()
  @ApiCreatedResponse({ type: CreatedBlockedPeriodDto })
  @ApiValidationError()
  create(@CurrentUser() actor: AuthUser, @Body() dto: CreateBlockedPeriodDto): Promise<CreatedBlockedPeriodDto> {
    return this.periods.create(actor, dto);
  }

  @Permissions('holidays:update')
  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOkResponse({ type: BlockedPeriodDto })
  @ApiNotFoundError('BLOCKED_PERIOD_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'ALREADY_CANCELLED' })
  cancel(@CurrentUser() actor: AuthUser, @Param('id') id: string): Promise<BlockedPeriodDto> {
    return this.periods.cancel(actor, id);
  }
}
