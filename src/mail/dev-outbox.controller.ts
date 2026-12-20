import { Controller, Get, HttpStatus, Inject, Query, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { DevOutboxMailProvider, isDevelopmentEnv, type DevOutboxAccountMessage } from './dev-outbox.provider.js';
import { MAIL_PROVIDER, type MailProvider } from './mail.provider.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Exported for tests: the request is allowed only for the dev outbox, in development, from the local machine. */
export function devOutboxAllowed(provider: MailProvider, nodeEnv: string | undefined, remoteAddress: string | undefined): boolean {
  return provider instanceof DevOutboxMailProvider && isDevelopmentEnv(nodeEnv) && LOOPBACK.has(remoteAddress ?? '');
}

/**
 * LOCAL DEVELOPMENT ONLY: GET /api/v1/dev/outbox/latest?to=<email>&kind=EMAIL_VERIFICATION|PASSWORD_RESET
 * returns the newest captured account email (with its token) for the local E2E test.
 * Answers 404 NOT_FOUND — exactly like an unknown route — unless the dev outbox provider is active, NODE_ENV is
 * "development" and the TCP peer is the loopback interface (the socket address, not a header). Hidden from Swagger.
 */
@ApiExcludeController()
@Public()
@Controller('dev/outbox')
export class DevOutboxController {
  constructor(
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
    private readonly config: ConfigService,
  ) {}

  @Get('latest')
  latest(@Req() req: Request, @Query('to') to?: string, @Query('kind') kind?: string): DevOutboxAccountMessage {
    if (!devOutboxAllowed(this.mail, this.config.get<string>('NODE_ENV'), req.socket?.remoteAddress)) {
      throw new AppException(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    const wantedKind = kind === 'EMAIL_VERIFICATION' || kind === 'PASSWORD_RESET' || kind === 'LOGIN_CODE' ? kind : undefined;
    const message = typeof to === 'string' && to ? (this.mail as DevOutboxMailProvider).latest(to, wantedKind) : null;
    if (!message) throw new AppException(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    return message;
  }
}
