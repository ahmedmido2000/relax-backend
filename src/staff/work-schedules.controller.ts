import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsOptional, IsString, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError } from '../common/swagger.js';
import { Trim } from '../common/validation.js';
import { branchScope } from '../rbac/access.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { ShiftDto } from './dto/staff.dto.js';
import { WorkSchedulesService, type StaffAlertsDto, type WorkScheduleDto } from './work-schedules.service.js';

export class CreateWorkScheduleDto {
  @ApiProperty({ example: 'الدوام الصباحي' }) @Trim() @IsString() @MinLength(1) @MaxLength(80) nameAr!: string;
  @ApiProperty({ type: [ShiftDto] }) @IsArray() @ArrayMaxSize(70) @ValidateNested({ each: true }) @Type(() => ShiftDto) shifts!: ShiftDto[];
}
export class UpdateWorkScheduleDto {
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(80) nameAr?: string;
  @ApiPropertyOptional({ type: [ShiftDto] }) @IsOptional() @IsArray() @ArrayMaxSize(70) @ValidateNested({ each: true }) @Type(() => ShiftDto) shifts?: ShiftDto[];
}
export class AssignWorkScheduleDto {
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @IsString({ each: true }) @MaxLength(100, { each: true }) staffIds!: string[];
}

/** Shared working hours for several specialists. */
@ApiTags('staff')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('work-schedules')
export class WorkSchedulesController {
  constructor(private readonly schedules: WorkSchedulesService) {}

  @Permissions('staff:read')
  @Get()
  list(): Promise<WorkScheduleDto[]> {
    return this.schedules.list();
  }

  @Permissions('staff:update')
  @Post()
  @ApiValidationError()
  create(@CurrentUser() actor: AuthUser, @Body() dto: CreateWorkScheduleDto): Promise<WorkScheduleDto> {
    return this.schedules.create(actor, dto);
  }

  /** New shifts are applied to every linked specialist; `result.failed` lists those refused (bookings outside). */
  @Permissions('staff:update')
  @Patch(':id')
  @ApiValidationError()
  @ApiNotFoundError('WORK_SCHEDULE_NOT_FOUND')
  update(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: UpdateWorkScheduleDto) {
    return this.schedules.update(actor, id, dto);
  }

  @Permissions('staff:update')
  @Post(':id/assign')
  @HttpCode(HttpStatus.OK)
  @ApiNotFoundError('WORK_SCHEDULE_NOT_FOUND or STAFF_NOT_FOUND')
  assign(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: AssignWorkScheduleDto) {
    return this.schedules.assign(actor, id, dto.staffIds, branchScope(actor.access, 'staff:update'));
  }

  @Permissions('staff:update')
  @Delete(':id/staff/:staffId')
  unassign(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Param('staffId') staffId: string): Promise<WorkScheduleDto> {
    return this.schedules.unassign(actor, id, staffId);
  }

  @Permissions('staff:update')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentUser() actor: AuthUser, @Param('id') id: string): Promise<void> {
    return this.schedules.remove(actor, id);
  }
}

/** Things to fix on the team: no hours, no services, time off this week, no app account. */
@ApiTags('staff')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('staff-alerts')
export class StaffAlertsController {
  constructor(private readonly schedules: WorkSchedulesService) {}

  @Permissions('staff:read')
  @Get()
  @ApiOkResponse({ description: '{ noHours, noServices, timeOffThisWeek, noAccount }' })
  alerts(@CurrentUser() actor: AuthUser): Promise<StaffAlertsDto> {
    return this.schedules.alerts(branchScope(actor.access, 'staff:read'));
  }
}
