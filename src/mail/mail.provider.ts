import { Injectable, Logger } from '@nestjs/common';

/**
 * P2: transactional account emails (not notifications; D29 covers notification channels only).
 * The raw token is only ever placed in the message handed to the provider; it is never logged or returned by the API.
 * A real provider builds the link (frontend URL + token) and delivers the message.
 */
export type AccountEmailKind = 'EMAIL_VERIFICATION' | 'PASSWORD_RESET';

export interface AccountEmail {
  kind: AccountEmailKind;
  to: string;
  recipientName: string;
  token: string;
  expiresAt: Date;
  /** Customer language; Arabic when missing. */
  locale?: 'ar' | 'en';
}

/**
 * P7: booking/payment lifecycle email to a customer (the same event also creates an in-app notification).
 * Plain text lines only; no tokens or secrets.
 */
export interface NotificationEmail {
  kind: string;
  to: string;
  recipientName: string;
  subject: string;
  lines: string[];
  /** Shown large on its own line (the sign-in code). */
  code?: string;
  /** Customer language; Arabic when missing. */
  locale?: 'ar' | 'en';
}

export interface MailProvider {
  /** False while no real delivery is configured. */
  readonly configured: boolean;
  send(message: AccountEmail): Promise<void>;
  /** P7: optional so account-only providers keep working; callers skip email when it is missing. */
  sendNotification?(message: NotificationEmail): Promise<void>;
}

export const MAIL_PROVIDER = Symbol('MAIL_PROVIDER');

/**
 * Default until a delivery provider is configured: sends nothing and logs only the email kind (no address, name or
 * token). Accounts therefore cannot complete verification or reset until a real provider replaces this binding.
 */
@Injectable()
export class UnconfiguredMailProvider implements MailProvider {
  readonly configured = false;
  private readonly logger = new Logger('Mail');

  async send(message: AccountEmail): Promise<void> {
    this.logger.warn(`Email delivery is not configured; ${message.kind} email was not sent.`);
  }

  async sendNotification(message: NotificationEmail): Promise<void> {
    this.logger.warn(`Email delivery is not configured; ${message.kind} notification email was not sent.`);
  }
}
