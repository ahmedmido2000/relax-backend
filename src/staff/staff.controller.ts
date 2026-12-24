import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import {
  CreateScheduleExceptionDto,
  CreateStaffAccountDto,
  CreateStaffDto,
  CreateTimeOffDto,
  LinkStaffAccountDto,
  ResetStaffPasswordDto,
  ScheduleQueryDto,
  SetStaffServicesDto,
  SetWeeklyScheduleDto,
  StaffListQueryDto,
  UpdateStaffDto,
} from './dto/staff.dto.js';
import {
  StaffScheduleService,
  type ScheduleExceptionDto,
  type ShiftDto,
  type StaffScheduleDto,
  type TimeOffDto,
} from './staff-schedule.service.js';
import { StaffService, type StaffAdminDto, type StaffNameDto } from './staff.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { assertInScope, branchScope, hasPermission } from '../rbac/access.js';
import type { PermissionKey } from '../rbac/permissions.js';

/**
 * W2 staff management: ADMIN only. There is deliberately no public staff listing (no public staff picker/directory).
 * Staff are never deleted (deactivate); schedule records are cancelled, never deleted.
 */
@ApiTags('staff')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('staff')
export class StaffController {
  constructor(
    private readonly staff: StaffService,
    private readonly schedules: StaffScheduleService,
  ) {}

  /** W2-F4: branch-scoped roles act only on staff of their branches (403 otherwise; a missing staff member stays 404). */
  private async assertStaffInScope(actor: AuthUser, staffId: string, permission: PermissionKey): Promise<void> {
    const scope = branchScope(actor.access, permission);
    if (scope === 'ALL') return;
    const branchId = await this.staff.branchIdOf(staffId);
    if (branchId === undefined) return;
    assertInScope(scope, branchId);
  }

  // ── Profiles and status ──

  @Permissions('staff:read')
  @Get()
  @ApiOkResponse({ description: 'All staff (admin view, includes private contact details and commission)' })
  @ApiValidationError()
  list(@CurrentUser() actor: AuthUser, @Query() q: StaffListQueryDto): Promise<StaffAdminDto[]> {
    return this.staff.list(q, branchScope(actor.access, 'staff:read'));
  }

  /** Names for pickers and tables of roles that work with bookings or commissions: no contact details, no rates. */
  @Permissions('staff:read', 'bookings:read', 'commissions:read')
  @Get('names')
  @ApiOkResponse({ description: 'id, nameAr, branchId, active, serviceIds' })
  names(@CurrentUser() actor: AuthUser): Promise<StaffNameDto[]> {
    const scopes = (['staff:read', 'bookings:read', 'commissions:read'] as const)
      .filter((p) => hasPermission(actor.access, p))
      .map((p) => branchScope(actor.access, p));
    return this.staff.names(scopes.includes('ALL') ? 'ALL' : [...new Set(scopes.flat())]);
  }

  @Permissions('staff:read')
  @Get(':id')
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async get(@CurrentUser() actor: AuthUser, @Param('id') id: string): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:read');
    return this.staff.get(id);
  }

  /** Errors: BRANCH_NOT_FOUND / BRANCH_INACTIVE (400), SERVICE_NOT_FOUND (400). */
  @Permissions('staff:create')
  @Post()
  @ApiCreatedResponse({ description: 'The created staff profile (admin view)' })
  @ApiValidationError()
  async create(@CurrentUser() actor: AuthUser, @Body() dto: CreateStaffDto): Promise<StaffAdminDto> {
    assertInScope(branchScope(actor.access, 'staff:create'), dto.branchId); // a branch-scoped role creates staff in its branches
    return this.staff.create(actor, dto);
  }

  /** Profile fields, branch (null = unassign) and commission rate. Services: PUT /staff/:id/services. */
  @Permissions('staff:update')
  @Patch(':id')
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async update(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: UpdateStaffDto): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:update');
    if (dto.branchId !== undefined) assertInScope(branchScope(actor.access, 'staff:update'), dto.branchId); // no moving staff to another branch
    return this.staff.update(actor, id, dto);
  }

  /** Also disables the linked login account immediately. */
  @Permissions('staff:deactivate')
  @Post(':id/deactivate')
  @HttpCode(200)
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async deactivate(@CurrentUser() actor: AuthUser, @Param('id') id: string): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:deactivate');
    return this.staff.deactivate(actor, id);
  }

  @Permissions('staff:deactivate')
  @Post(':id/reactivate')
  @HttpCode(200)
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async reactivate(@CurrentUser() actor: AuthUser, @Param('id') id: string): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:deactivate');
    return this.staff.reactivate(actor, id);
  }

  @Permissions('staff:update')
  @Put(':id/services')
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async setServices(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: SetStaffServicesDto): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:update');
    return this.staff.setServices(actor, id, dto);
  }

  // ── Login account ──

  /** New STAFF account with a temporary password. Errors: STAFF_INACTIVE, STAFF_ACCOUNT_ALREADY_LINKED, EMAIL_TAKEN (409). */
  @Permissions('staff:accounts')
  @Post(':id/account')
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'STAFF_INACTIVE, STAFF_ACCOUNT_ALREADY_LINKED, EMAIL_TAKEN' })
  async createAccount(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: CreateStaffAccountDto): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:accounts');
    return this.staff.createAccount(actor, id, dto);
  }

  /** Link an existing STAFF account. Errors: USER_NOT_FOUND (404), USER_NOT_STAFF_ROLE / USER_ALREADY_LINKED / STAFF_ACCOUNT_ALREADY_LINKED (409). */
  @Permissions('staff:accounts')
  @Post(':id/account/link')
  @HttpCode(200)
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND, USER_NOT_FOUND')
  async linkAccount(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: LinkStaffAccountDto): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:accounts');
    return this.staff.linkAccount(actor, id, dto);
  }

  /** Unlink and disable the account (no hard delete). Error: STAFF_ACCOUNT_NOT_LINKED (409). */
  @Permissions('staff:accounts')
  @Delete(':id/account')
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async unlinkAccount(@CurrentUser() actor: AuthUser, @Param('id') id: string): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:accounts');
    return this.staff.unlinkAccount(actor, id);
  }

  /** Issue a new temporary password (must be changed at next login). Error: STAFF_ACCOUNT_NOT_LINKED (409). */
  @Permissions('staff:accounts')
  @Post(':id/account/reset-password')
  @HttpCode(200)
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async resetPassword(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: ResetStaffPasswordDto): Promise<StaffAdminDto> {
    await this.assertStaffInScope(actor, id, 'staff:accounts');
    return this.staff.resetPassword(actor, id, dto);
  }

  // ── Schedule ──

  @Permissions('staff:read')
  @Get(':id/schedule')
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async getSchedule(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Query() q: ScheduleQueryDto): Promise<StaffScheduleDto> {
    await this.assertStaffInScope(actor, id, 'staff:read');
    return this.schedules.getSchedule(id, q.from);
  }

  /** Replace the weekly shifts. Errors: SCHEDULE_INVALID_TIME_RANGE / SCHEDULE_SHIFT_OVERLAP (400). */
  @Permissions('staff:update')
  @Put(':id/schedule/weekly')
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async setWeekly(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: SetWeeklyScheduleDto): Promise<ShiftDto[]> {
    await this.assertStaffInScope(actor, id, 'staff:update');
    return this.schedules.setWeekly(actor, id, dto, null); // her own hours: unlinks any shared schedule
  }

  /** Errors: INVALID_DATE_RANGE / SCHEDULE_INVALID_TIME_RANGE (400), SCHEDULE_EXCEPTION_DATE_TAKEN (409). */
  @Permissions('staff:update')
  @Post(':id/schedule/exceptions')
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async createException(
    @CurrentUser() actor: AuthUser,
    @Param('id') id: string,
    @Body() dto: CreateScheduleExceptionDto,
  ): Promise<ScheduleExceptionDto> {
    await this.assertStaffInScope(actor, id, 'staff:update');
    return this.schedules.createException(actor, id, dto);
  }

  @Permissions('staff:update')
  @Post(':id/schedule/exceptions/:exceptionId/cancel')
  @HttpCode(200)
  @ApiNotFoundError('STAFF_NOT_FOUND, SCHEDULE_EXCEPTION_NOT_FOUND')
  async cancelException(
    @CurrentUser() actor: AuthUser,
    @Param('id') id: string,
    @Param('exceptionId') exceptionId: string,
  ): Promise<ScheduleExceptionDto> {
    await this.assertStaffInScope(actor, id, 'staff:update');
    return this.schedules.cancelException(actor, id, exceptionId);
  }

  /** Errors: INVALID_DATE_RANGE / SCHEDULE_INVALID_TIME_RANGE (400), TIME_OFF_OVERLAP (409). */
  @Permissions('staff:update')
  @Post(':id/time-off')
  @ApiValidationError()
  @ApiNotFoundError('STAFF_NOT_FOUND')
  async createTimeOff(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: CreateTimeOffDto): Promise<TimeOffDto> {
    await this.assertStaffInScope(actor, id, 'staff:update');
    return this.schedules.createTimeOff(actor, id, dto);
  }

  @Permissions('staff:update')
  @Post(':id/time-off/:timeOffId/cancel')
  @HttpCode(200)
  @ApiNotFoundError('STAFF_NOT_FOUND, TIME_OFF_NOT_FOUND')
  async cancelTimeOff(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Param('timeOffId') timeOffId: string): Promise<TimeOffDto> {
    await this.assertStaffInScope(actor, id, 'staff:update');
    return this.schedules.cancelTimeOff(actor, id, timeOffId);
  }
}
