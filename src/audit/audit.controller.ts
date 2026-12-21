import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { Roles } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { AuditService, type AuditLogDto } from './audit.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';

/** Every entity type the services write (filterable). */
export const AUDIT_ENTITY_TYPES = [
  'AUTOMATIC_DISCOUNT', 'BLOCKED_PERIOD', 'BOOKING', 'COMMISSION', 'CONTACT_MESSAGE', 'COUPON', 'GIFT_CARD', 'GIFT_CARD_ORDER',
  'HOLIDAY', 'LOYALTY_SETTINGS', 'ORDER', 'PAYMENT', 'REVIEW', 'ROLE_ASSIGNMENT', 'SITE_CONTENT', 'STAFF', 'USER', 'WALLET',
];

export class AuditLogQueryDto {
  @IsOptional() @IsIn(AUDIT_ENTITY_TYPES) entityType?: string;
  /** Exact action key, e.g. BOOKING_STATUS_CHANGED. */
  @IsOptional() @Matches(/^[A-Z_]{3,64}$/) action?: string;
  /** Local dates (Riyadh), inclusive. */
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @IsOptional() @IsString() @MaxLength(64) entityId?: string;
  @IsOptional() @IsString() @MaxLength(64) actorUserId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) take?: number;
  /** Cursor: id of the last entry already received. */
  @IsOptional() @IsString() @MaxLength(64) before?: string;
}

/** W2: the audit log is ADMIN-only; staff never see it (they get in-app notifications instead). */
@ApiTags('audit')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('audit-logs')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Permissions('audit-log:read')
  @Get()
  @ApiOkResponse({ description: 'Newest first; never contains passwords or hashes' })
  @ApiValidationError()
  list(@Query() query: AuditLogQueryDto): Promise<AuditLogDto[]> {
    return this.audit.list(query);
  }
}
