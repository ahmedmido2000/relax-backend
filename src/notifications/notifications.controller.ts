import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError } from '../common/swagger.js';
import { NotificationsService, type NotificationDto } from './notifications.service.js';

export class NotificationQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) take?: number;
  @IsOptional() @IsString() @MaxLength(64) before?: string;
  @IsOptional() @Transform(({ value }) => value === true || value === 'true') @IsBoolean() unreadOnly?: boolean;
}

/**
 * W2: a staff member's own in-app notifications; admins read theirs here too (new booking alerts, 2026-12-16).
 * Every query is scoped to the caller's user id.
 */
@ApiTags('me')
@Roles('STAFF', 'ADMIN')
@ApiAuthErrors()
@Controller('me/notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  @ApiOkResponse({ description: 'Own notifications, newest first' })
  @ApiValidationError()
  list(@CurrentUser() user: AuthUser, @Query() q: NotificationQueryDto): Promise<NotificationDto[]> {
    return this.notifications.list(user.id, q);
  }

  @Get('unread-count')
  unreadCount(@CurrentUser() user: AuthUser): Promise<{ unread: number }> {
    return this.notifications.unreadCount(user.id);
  }

  @Post('read-all')
  @HttpCode(200)
  markAllRead(@CurrentUser() user: AuthUser): Promise<{ updated: number }> {
    return this.notifications.markAllRead(user.id);
  }

  @Post(':id/read')
  @HttpCode(200)
  @ApiNotFoundError('NOTIFICATION_NOT_FOUND (also for another user’s notification)')
  markRead(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<NotificationDto> {
    return this.notifications.markRead(user.id, id);
  }
}
