import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MAIL_PROVIDER, UnconfiguredMailProvider, type MailProvider } from './mail.provider.js';
import { isValidMailFrom, ResendMailProvider } from './resend.provider.js';
import { DevOutboxController } from './dev-outbox.controller.js';
import { MailAdminController } from './mail-admin.controller.js';
import { DEV_OUTBOX_PROVIDER, DevOutboxMailProvider, isDevelopmentEnv } from './dev-outbox.provider.js';

/**
 * Chooses the account-email provider from configuration (names only; values are never logged):
 * - MAIL_PROVIDER=resend with RESEND_API_KEY and a valid MAIL_FROM -> Resend (optional MAIL_LINK_BASE_URL, https).
 * - MAIL_PROVIDER=dev-outbox -> DevOutboxMailProvider, ONLY with NODE_ENV=development; any other NODE_ENV throws at boot.
 * - Anything else, or missing/invalid settings -> UnconfiguredMailProvider (sends nothing). The API still boots.
 */
export function createMailProvider(config: Pick<ConfigService, 'get'>, fetchImpl?: ConstructorParameters<typeof ResendMailProvider>[1]): MailProvider {
  const logger = new Logger('Mail');
  const choice = (config.get<string>('MAIL_PROVIDER') ?? '').trim().toLowerCase();
  if (!choice) return new UnconfiguredMailProvider();
  if (choice === DEV_OUTBOX_PROVIDER) {
    // Local E2E only. Refuse to boot anywhere else, so captured tokens can never be exposed outside development.
    if (!isDevelopmentEnv(config.get<string>('NODE_ENV'))) {
      throw new Error('MAIL_PROVIDER=dev-outbox is only allowed when NODE_ENV=development.');
    }
    logger.warn('Dev outbox active: account emails are captured locally and NOT delivered (development only).');
    return new DevOutboxMailProvider();
  }
  if (choice !== 'resend') {
    logger.error('MAIL_PROVIDER has an unsupported value; email delivery is disabled.');
    return new UnconfiguredMailProvider();
  }
  const apiKey = (config.get<string>('RESEND_API_KEY') ?? '').trim();
  const from = (config.get<string>('MAIL_FROM') ?? '').trim();
  const missing = [!apiKey && 'RESEND_API_KEY', !isValidMailFrom(from) && 'MAIL_FROM'].filter(Boolean);
  if (missing.length > 0) {
    logger.error(`MAIL_PROVIDER=resend but ${missing.join(' and ')} is missing or invalid; email delivery is disabled.`);
    return new UnconfiguredMailProvider();
  }
  return new ResendMailProvider({ apiKey, from, linkBaseUrl: config.get<string>('MAIL_LINK_BASE_URL') ?? null }, fetchImpl);
}

/** P2: binds the account-email provider (see createMailProvider). The dev outbox route answers 404 unless active. */
@Module({
  controllers: [DevOutboxController, MailAdminController],
  providers: [{ provide: MAIL_PROVIDER, inject: [ConfigService], useFactory: (config: ConfigService) => createMailProvider(config) }],
  exports: [MAIL_PROVIDER],
})
export class MailModule {}
