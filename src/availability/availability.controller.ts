import { Body, Controller, Get, Param, Put, Query } from '@nestjs/common';
import { ApiBadRequestResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { AvailabilityService } from './availability.service.js';
import { AvailabilityQueryDto, AvailabilityResponseDto, BranchHoursRangeDto, SetBranchHoursDto, StaffOptionDto, StaffOptionsQueryDto } from './dto/availability.dto.js';
import { branchScope } from '../rbac/access.js';
import { Permissions } from '../rbac/permissions.decorator.js';

/** P3: public booking slots. Staff identities are never exposed (no public staff directory). */
@ApiTags('availability')
@Controller('availability')
export class AvailabilityController {
  constructor(private readonly availability: AvailabilityService) {}

  @Public()
  @Get('slots')
  @ApiOkResponse({ type: AvailabilityResponseDto })
  @ApiValidationError()
  @ApiBadRequestResponse({ type: ErrorResponseDto, description: 'INVALID_DATE_RANGE (invalid, past or beyond the booking horizon), ADDON_NOT_FOUND' })
  @ApiNotFoundError('SERVICE_NOT_FOUND or BRANCH_NOT_FOUND (also when inactive)')
  slots(@Query() query: AvailabilityQueryDto): Promise<AvailabilityResponseDto> {
    return this.availability.getSlots(query);
  }

  /** Dashboard: all active specialists of the branch at one start time, with the reason when one cannot take it. */
  @Permissions('bookings:update')
  @Roles('ADMIN')
  @Get('staff')
  @ApiAuthErrors()
  @ApiOkResponse({ type: [StaffOptionDto] })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND, SERVICE_NOT_FOUND or BRANCH_NOT_FOUND')
  staff(@CurrentUser() user: AuthUser, @Query() query: StaffOptionsQueryDto): Promise<StaffOptionDto[]> {
    return this.availability.staffOptions(query, branchScope(user.access, 'bookings:update'));
  }
}

/** P3: admin management of structured branch opening hours. */
@ApiTags('availability')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('branches/:branchId/hours')
export class BranchHoursController {
  constructor(private readonly availability: AvailabilityService) {}

  @Permissions('branches:read')
  @Get()
  @ApiOkResponse({ type: [BranchHoursRangeDto] })
  @ApiNotFoundError('BRANCH_NOT_FOUND')
  get(@Param('branchId') branchId: string): Promise<BranchHoursRangeDto[]> {
    return this.availability.getBranchHours(branchId);
  }

  @Permissions('branches:update')
  @Put()
  @ApiOkResponse({ type: [BranchHoursRangeDto] })
  @ApiValidationError()
  @ApiNotFoundError('BRANCH_NOT_FOUND')
  set(@Param('branchId') branchId: string, @Body() dto: SetBranchHoursDto): Promise<BranchHoursRangeDto[]> {
    return this.availability.setBranchHours(branchId, dto.hours);
  }
}
