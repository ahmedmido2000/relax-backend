import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import {
  AdminUserDto,
  AdminUsersQueryDto,
  AssignRoleDto,
  CreateAdminUserDto,
  ResetAdminPasswordDto,
  SetAdminActiveDto,
  MyPermissionsDto,
  PermissionGroupDto,
  RoleAssignmentDto,
  RoleDto,
  UpdateRoleAssignmentDto,
  UserRolesDto,
} from './dto/rbac.dto.js';
import { Permissions } from './permissions.decorator.js';
import { RolesService } from './roles.service.js';

/** W2-F4: the role and permission catalog (read-only; seeded by the migration). */
@ApiTags('rbac')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller()
export class RbacCatalogController {
  constructor(private readonly roles: RolesService) {}

  @Permissions('roles:read')
  @Get('roles')
  @ApiOkResponse({ type: [RoleDto] })
  listRoles(): Promise<RoleDto[]> {
    return this.roles.listRoles();
  }

  @Permissions('roles:read')
  @Get('permissions')
  @ApiOkResponse({ type: [PermissionGroupDto] })
  listPermissions(): Promise<PermissionGroupDto[]> {
    return this.roles.listPermissions();
  }
}

/** W2-F4: role assignments of an ADMIN account. */
@ApiTags('rbac')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('users/:userId/roles')
export class UserRolesController {
  constructor(private readonly roles: RolesService) {}

  @Permissions('roles:read')
  @Get()
  @ApiOkResponse({ type: UserRolesDto })
  @ApiNotFoundError('USER_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'USER_NOT_ADMIN' })
  list(@Param('userId') userId: string): Promise<UserRolesDto> {
    return this.roles.listUserRoles(userId);
  }

  @Permissions('roles:assign')
  @Post()
  @ApiCreatedResponse({ type: RoleAssignmentDto })
  @ApiValidationError()
  @ApiNotFoundError('USER_NOT_FOUND, ROLE_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'USER_NOT_ADMIN, ROLE_ALREADY_ASSIGNED, ROLE_LAST_SYSTEM_ADMIN' })
  assign(@CurrentUser() actor: AuthUser, @Param('userId') userId: string, @Body() dto: AssignRoleDto): Promise<RoleAssignmentDto> {
    return this.roles.assign(actor, userId, dto);
  }

  @Permissions('roles:assign')
  @Patch(':assignmentId')
  @ApiOkResponse({ type: RoleAssignmentDto })
  @ApiValidationError()
  @ApiNotFoundError('ROLE_ASSIGNMENT_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'ROLE_ALREADY_ASSIGNED' })
  update(
    @CurrentUser() actor: AuthUser,
    @Param('userId') userId: string,
    @Param('assignmentId') assignmentId: string,
    @Body() dto: UpdateRoleAssignmentDto,
  ): Promise<RoleAssignmentDto> {
    return this.roles.updateBranch(actor, userId, assignmentId, dto);
  }

  @Permissions('roles:assign')
  @Delete(':assignmentId')
  @ApiOkResponse({ type: UserRolesDto })
  @ApiNotFoundError('ROLE_ASSIGNMENT_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'ROLE_LAST_ASSIGNMENT, ROLE_LAST_SYSTEM_ADMIN' })
  remove(@CurrentUser() actor: AuthUser, @Param('userId') userId: string, @Param('assignmentId') assignmentId: string): Promise<UserRolesDto> {
    return this.roles.remove(actor, userId, assignmentId);
  }
}

/** W2-F4: ADMIN accounts (for assigning roles). Never returns password hashes or tokens. */
@ApiTags('rbac')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('users')
export class AdminUsersController {
  constructor(private readonly roles: RolesService) {}

  @Permissions('roles:read')
  @Get()
  @ApiOkResponse({ type: [AdminUserDto] })
  @ApiValidationError()
  list(@Query() query: AdminUsersQueryDto): Promise<AdminUserDto[]> {
    return this.roles.listAdmins(query);
  }

  /** New team member (ADMIN account) with one role and a temporary password. */
  @Permissions('roles:assign')
  @Post()
  @ApiCreatedResponse({ type: AdminUserDto })
  @ApiValidationError()
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'EMAIL_TAKEN' })
  create(@CurrentUser() actor: AuthUser, @Body() dto: CreateAdminUserDto): Promise<AdminUserDto> {
    return this.roles.createAdmin(actor, dto);
  }

  /** Deactivate or reactivate a team member (not yourself, not the last full administrator). */
  @Permissions('roles:assign')
  @Patch(':userId')
  @ApiOkResponse({ type: AdminUserDto })
  @ApiValidationError()
  @ApiNotFoundError('USER_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'ADMIN_SELF_CHANGE | ROLE_LAST_SYSTEM_ADMIN' })
  setActive(@CurrentUser() actor: AuthUser, @Param('userId') userId: string, @Body() dto: SetAdminActiveDto): Promise<AdminUserDto> {
    return this.roles.setAdminActive(actor, userId, dto.active);
  }

  /** New temporary password for a team member; their sessions end. */
  @Permissions('roles:assign')
  @Post(':userId/reset-password')
  @ApiOkResponse({ type: AdminUserDto })
  @ApiValidationError()
  @ApiNotFoundError('USER_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'ADMIN_SELF_CHANGE' })
  resetPassword(@CurrentUser() actor: AuthUser, @Param('userId') userId: string, @Body() dto: ResetAdminPasswordDto): Promise<AdminUserDto> {
    return this.roles.resetAdminPassword(actor, userId, dto.temporaryPassword);
  }
}

/** W2-F4: the caller's own roles and permissions. Any signed-in account; no roles:read needed. */
@ApiTags('rbac')
@ApiAuthErrors()
@Controller('me/permissions')
export class MyPermissionsController {
  constructor(private readonly roles: RolesService) {}

  @Get()
  @ApiOkResponse({ type: MyPermissionsDto })
  get(@CurrentUser() user: AuthUser): Promise<MyPermissionsDto> {
    return this.roles.myPermissions(user);
  }
}
