import { Body, Controller, Get, Param, Patch } from '@nestjs/common';
import { ApiOkResponse, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError } from '../common/swagger.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { MAX_REMINDER_MINUTES, MIN_REMINDER_MINUTES } from './notification-templates.js';
import { NotificationTemplatesService, type NotificationTemplateDto } from './notification-templates.service.js';

export class UpdateNotificationTemplateDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() enabled?: boolean;
  /** WhatsApp Lite channel for this event. */
  @ApiPropertyOptional() @IsOptional() @IsBoolean() whatsappEnabled?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() smsEnabled?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() whatsappCloudEnabled?: boolean;
  /** null or "" = back to the built-in text. */
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(120) titleAr?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(600) bodyAr?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(120) titleEn?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(600) bodyEn?: string | null;
  /** BOOKING_REMINDER only: minutes before the session. */
  @ApiPropertyOptional({ type: Number, nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsInt() @Min(MIN_REMINDER_MINUTES) @Max(MAX_REMINDER_MINUTES) reminderMinutes?: number | null;
}

/** Dashboard: customer notification settings (on/off, text, reminder time). */
@ApiTags('notification-templates')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('notification-templates')
export class NotificationTemplatesController {
  constructor(private readonly templates: NotificationTemplatesService) {}

  @Permissions('settings:read')
  @Get()
  @ApiOkResponse({ description: 'Every customer notification event with its current text and state' })
  list(): Promise<NotificationTemplateDto[]> {
    return this.templates.list();
  }

  @Permissions('settings:update')
  @Patch(':key')
  @ApiOkResponse({ description: 'The updated event' })
  @ApiValidationError()
  @ApiNotFoundError('NOT_FOUND (unknown event)')
  update(@CurrentUser() actor: AuthUser, @Param('key') key: string, @Body() dto: UpdateNotificationTemplateDto): Promise<NotificationTemplateDto> {
    return this.templates.update(actor, key, dto);
  }
}
