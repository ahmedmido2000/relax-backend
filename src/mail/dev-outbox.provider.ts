import { Logger } from '@nestjs/common';
import type { AccountEmail, AccountEmailKind, MailProvider, NotificationEmail } from './mail.provider.js';

/** The only value of MAIL_PROVIDER that selects the outbox. */
export const DEV_OUTBOX_PROVIDER = 'dev-outbox';
/** Messages kept in memory (oldest dropped first). Nothing is written to disk or sent anywhere. */
export const DEV_OUTBOX_CAPACITY = 50;

/** True only when NODE_ENV is exactly "development" (unset, "test", "staging", "production" … are all refused). */
export const isDevelopmentEnv = (nodeEnv: string | undefined): boolean => nodeEnv === 'development';

export interface DevOutboxAccountMessage {
  kind: AccountEmailKind | 'LOGIN_CODE';
  to: string;
  token: string;
  expiresAt: string;
  createdAt: string;
}

/**
 * LOCAL DEVELOPMENT ONLY: captures account emails (verification / password reset) in memory so a local E2E run can
 * read the token, instead of delivering them. Selected only with MAIL_PROVIDER=dev-outbox AND NODE_ENV=development
 * (createMailProvider refuses to boot otherwise). Logs only the email kind: never the address, token or link.
 * Notification emails are counted but not stored (they carry no tokens).
 */
export class DevOutboxMailProvider implements MailProvider {
  /** Reported as configured so the normal email path runs; delivery is replaced by in-memory capture. */
  readonly configured = true;
  private readonly logger = new Logger('Mail');
  private readonly messages: DevOutboxAccountMessage[] = [];
  notificationCount = 0;

  async send(message: AccountEmail): Promise<void> {
    this.messages.push({
      kind: message.kind,
      to: message.to.toLowerCase(),
      token: message.token,
      expiresAt: message.expiresAt.toISOString(),
      createdAt: new Date().toISOString(),
    });
    if (this.messages.length > DEV_OUTBOX_CAPACITY) this.messages.splice(0, this.messages.length - DEV_OUTBOX_CAPACITY);
    this.logger.log(`Dev outbox captured a ${message.kind} email (not delivered).`);
  }

  async sendNotification(message: NotificationEmail): Promise<void> {
    this.notificationCount++;
    this.logger.log(`Dev outbox captured a ${message.kind} notification email (not delivered).`);
  }

  /** Sign-in code for an email or a mobile (+9665…): kept like an account email so the local E2E can read it. */
  captureCode(to: string, code: string, expiresAt: Date): void {
    this.messages.push({ kind: 'LOGIN_CODE', to: to.toLowerCase(), token: code, expiresAt: expiresAt.toISOString(), createdAt: new Date().toISOString() });
    if (this.messages.length > DEV_OUTBOX_CAPACITY) this.messages.splice(0, this.messages.length - DEV_OUTBOX_CAPACITY);
    this.logger.log('Dev outbox captured a LOGIN_CODE (not delivered).');
  }

  /** Newest captured account email for this address (and kind), or null. */
  latest(to: string, kind?: AccountEmailKind | 'LOGIN_CODE'): DevOutboxAccountMessage | null {
    const address = to.trim().toLowerCase();
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (m.to === address && (!kind || m.kind === kind)) return { ...m };
    }
    return null;
  }

  get size(): number {
    return this.messages.length;
  }
}
