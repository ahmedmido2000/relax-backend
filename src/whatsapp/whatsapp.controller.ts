import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOkResponse, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Roles } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { WhatsAppService, type WhatsAppStatusDto } from './whatsapp.service.js';

export class WhatsAppConnectDto {
  /** International number of the WhatsApp account to link (pairing code flow), e.g. +966501234567. */
  @ApiPropertyOptional() @IsOptional() @Matches(/^\+?\d{8,15}$/) phone?: string;
}
export class WhatsAppTestDto {
  @ApiPropertyOptional() @IsOptional() @Matches(/^\+?\d{8,15}$/) to?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) text?: string;
}

/** Dashboard: WhatsApp Lite connection (link by pairing code, status, unlink, test message). */
@ApiTags('whatsapp')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('whatsapp')
export class WhatsAppController {
  constructor(private readonly wa: WhatsAppService) {}

  @Permissions('settings:read')
  @Get('status')
  @ApiOkResponse({ description: 'Connection state' })
  status(): WhatsAppStatusDto {
    return this.wa.status();
  }

  @Permissions('settings:update')
  @Post('connect')
  @HttpCode(200)
  @ApiValidationError()
  connect(@Body() dto: WhatsAppConnectDto): Promise<WhatsAppStatusDto> {
    return this.wa.connect(dto.phone);
  }

  @Permissions('settings:update')
  @Post('logout')
  @HttpCode(200)
  logout(): Promise<WhatsAppStatusDto> {
    return this.wa.logout();
  }

  /** Sends a test message (to `to`, or to the test redirect number). Returns whether it was queued. */
  @Permissions('settings:update')
  @Post('test')
  @HttpCode(200)
  @ApiValidationError()
  test(@Body() dto: WhatsAppTestDto): { queued: boolean } {
    const to = dto.to ?? (this.wa.redirectTo ? `+${this.wa.redirectTo}` : null);
    return { queued: this.wa.enqueue(to, dto.text?.trim() || 'رسالة تجربة من ليتس ريلاكس ✅') };
  }
}
