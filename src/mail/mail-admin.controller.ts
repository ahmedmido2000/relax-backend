import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Post } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOkResponse, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsOptional } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { MAIL_PROVIDER, type MailProvider } from './mail.provider.js';

export class MailTestDto {
  /** Defaults to the signed-in admin's own email. */
  @ApiPropertyOptional() @IsOptional() @IsEmail() to?: string;
}

export interface MailStatusDto {
  /** True when a real provider (Resend) is configured and will deliver. */
  configured: boolean;
  provider: 'resend' | 'none';
  /** Sender address only (no secrets). */
  from: string | null;
}

/** Dashboard: is email delivery connected, and a test email to check it end to end. */
@ApiTags('mail')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('mail')
export class MailAdminController {
  constructor(
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  @Permissions('settings:read')
  @Get('status')
  @ApiOkResponse({ description: 'Email delivery state' })
  status(): MailStatusDto {
    const from = (this.config.get<string>('MAIL_FROM') ?? '').trim();
    return { configured: this.mail.configured, provider: this.mail.configured ? 'resend' : 'none', from: this.mail.configured ? from : null };
  }

  /** Sends one test email. Errors come back as codes: not configured, no address, or the provider refused it. */
  @Permissions('settings:update')
  @Post('test')
  @HttpCode(200)
  @ApiValidationError()
  async test(@CurrentUser() user: AuthUser, @Body() dto: MailTestDto): Promise<{ sent: true; to: string }> {
    if (!this.mail.configured || !this.mail.sendNotification) throw new AppException(ErrorCode.MAIL_NOT_CONFIGURED, HttpStatus.CONFLICT);
    const to = dto.to ?? (await this.prisma.user.findUnique({ where: { id: user.id }, select: { email: true } }))?.email ?? null;
    if (!to) throw new AppException(ErrorCode.MAIL_NO_RECIPIENT, HttpStatus.BAD_REQUEST);
    try {
      await this.mail.sendNotification({
        kind: 'TEST', to, recipientName: '', subject: 'رسالة تجريبية من ليتس ريلاكس',
        lines: ['هذه رسالة تجريبية للتأكد من ربط البريد الإلكتروني.', 'إذا وصلتك فالربط يعمل بشكل صحيح.'],
      });
    } catch {
      throw new AppException(ErrorCode.MAIL_SEND_FAILED, HttpStatus.BAD_GATEWAY);
    }
    return { sent: true, to };
  }
}
