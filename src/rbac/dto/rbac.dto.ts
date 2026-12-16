import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_PATTERN } from '../../auth/password-policy.js';
import { ASCII_EMAIL, NormalizeEmail, Trim } from '../../common/validation.js';

export class AssignRoleDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(64) roleId!: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Limit the role to one branch (null / absent = all branches)' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  branchId?: string | null;
}

export class UpdateRoleAssignmentDto {
  @ApiPropertyOptional({ type: String, nullable: true, description: 'New branch scope (null = all branches)' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  branchId?: string | null;
}

export class RoleDto {
  @ApiProperty() id!: string;
  @ApiProperty() key!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty() system!: boolean;
  @ApiProperty({ type: [String] }) permissions!: string[];
}

export class PermissionDto {
  @ApiProperty() key!: string;
  @ApiProperty() descriptionAr!: string;
}

export class PermissionGroupDto {
  @ApiProperty() resource!: string;
  @ApiProperty({ type: [PermissionDto] }) permissions!: PermissionDto[];
}

export class RoleAssignmentDto {
  @ApiProperty() id!: string;
  @ApiProperty() userId!: string;
  @ApiProperty() roleId!: string;
  @ApiProperty() roleKey!: string;
  @ApiProperty() roleNameAr!: string;
  @ApiProperty({ type: String, nullable: true }) branchId!: string | null;
  @ApiProperty({ type: String, nullable: true }) branchNameAr!: string | null;
  @ApiProperty({ type: String, nullable: true }) assignedByUserId!: string | null;
  @ApiProperty() createdAt!: string;
}

/** The user's assignments; `legacyFullAccess` = no assignment, i.e. a full administrator as before RBAC. */
export class UserRolesDto {
  @ApiProperty() userId!: string;
  @ApiProperty() legacyFullAccess!: boolean;
  @ApiProperty({ type: [RoleAssignmentDto] }) assignments!: RoleAssignmentDto[];
}

// ───────────── Admin accounts and own permissions ─────────────

export class AdminUsersQueryDto {
  @ApiPropertyOptional({ enum: ['ADMIN'], description: 'Only ADMIN accounts are listed (the only supported value)' })
  @IsOptional()
  @IsIn(['ADMIN'])
  role?: 'ADMIN';
  @ApiPropertyOptional({ description: 'Matches name or email (case-insensitive)' }) @IsOptional() @Trim() @IsString() @MaxLength(100) q?: string;
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10_000) page?: number;
  @ApiPropertyOptional({ default: 50, maximum: 200 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

export class AdminUserDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) email!: string | null;
  @ApiProperty({ enum: ['ADMIN'] }) role!: 'ADMIN';
  @ApiProperty() active!: boolean;
  @ApiProperty() mustChangePassword!: boolean;
  @ApiProperty({ type: String, nullable: true }) lastLoginAt!: string | null;
  @ApiProperty() createdAt!: string;
}

/** New team member (ADMIN account) with one role and a temporary password, changed at first sign-in. */
export class CreateAdminUserDto {
  @ApiProperty() @Trim() @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @ApiProperty({ example: 'accounts@relax.sa' }) @NormalizeEmail() @IsEmail() @Matches(ASCII_EMAIL) @MaxLength(254) email!: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(64) roleId!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString() @MaxLength(64) branchId?: string | null;
  @ApiProperty({ description: `Temporary password, ${PASSWORD_MIN_LENGTH}+ chars with a letter and a digit` })
  @IsString() @MinLength(PASSWORD_MIN_LENGTH) @MaxLength(PASSWORD_MAX_LENGTH) @Matches(PASSWORD_PATTERN) temporaryPassword!: string;
}

export class SetAdminActiveDto {
  @ApiProperty() @IsBoolean() active!: boolean;
}

export class ResetAdminPasswordDto {
  @ApiProperty() @IsString() @MinLength(PASSWORD_MIN_LENGTH) @MaxLength(PASSWORD_MAX_LENGTH) @Matches(PASSWORD_PATTERN) temporaryPassword!: string;
}

/** The caller's own access. ADMIN without assignment: roles ["SYSTEM_ADMIN"], permissions ["*"]. STAFF/CLIENT: empty. */
export class MyPermissionsDto {
  @ApiProperty() userId!: string;
  @ApiProperty({ enum: ['ADMIN', 'STAFF', 'CLIENT'] }) role!: string;
  @ApiProperty({ type: [String] }) roles!: string[];
  @ApiProperty({ type: [String] }) permissions!: string[];
}
