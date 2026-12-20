import { asLocale, type Locale } from '../common/locale.js';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { AuthTokenPurpose, User } from '../generated/prisma/client.js';
import { MAIL_PROVIDER, type AccountEmail, type MailProvider } from '../mail/mail.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { hashPassword, isAcceptableCustomerPassword } from './password-policy.js';

/** Verification links stay valid for 24 h, reset links for 30 min. */
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
/** Per-account abuse limits for issuing emails (on top of the per IP + email request limiter). */
export const TOKEN_COOLDOWN_MS = 60 * 1000;
export const TOKEN_MAX_PER_HOUR = 5;

export const hashToken = (raw: string): string => createHash('sha256').update(raw).digest('hex');
const newRawToken = (): string => randomBytes(32).toString('base64url');

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/**
 * P2: customer (CLIENT) self-service accounts on the existing User/JWT system.
 * - Registration, resend and reset requests answer the same way whether or not the account exists (no enumeration).
 * - Tokens are random, stored only as SHA-256 hashes, expire, and are consumed atomically (single use).
 * - Unverified customers cannot log in or use protected routes (see AuthService.login and AuthGuard).
 * - Self-service password reset is limited to CLIENT accounts: admin/staff passwords stay admin-managed.
 * - Emails go through MAIL_PROVIDER; nothing here logs addresses, names or tokens.
 */
@Injectable()
export class CustomerAuthService {
  private readonly logger = new Logger(CustomerAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
  ) {}

  /** Creates an unverified CLIENT and emails a verification token. Existing emails get the same answer. */
  async register(name: string, email: string, password: string, locale: Locale = 'ar'): Promise<void> {
    if (!isAcceptableCustomerPassword(password)) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    // Hash first in every case so an existing email does not answer measurably faster.
    const passwordHash = await hashPassword(password);
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      // Unverified customer registering again: treat as a resend (password is NOT changed).
      if (isPendingCustomer(existing)) {
        const updated = existing.locale === locale ? existing : await this.prisma.user.update({ where: { id: existing.id }, data: { locale } });
        await this.issueAndSend(updated, 'EMAIL_VERIFICATION');
      }
      return;
    }
    let created: { user: User; raw: string; expiresAt: Date } | null = null;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: { name, email, passwordHash, role: 'CLIENT', active: true, emailVerifiedAt: null, locale },
        });
        const token = await this.createToken(tx, user.id, 'EMAIL_VERIFICATION');
        await this.audit.record(tx, {
          actorUserId: user.id,
          action: 'AUTH_CUSTOMER_REGISTERED',
          entityType: 'USER',
          entityId: user.id,
          after: { role: 'CLIENT', emailVerified: false },
        });
        return { user, ...token };
      });
    } catch (err) {
      // Concurrent registration of the same email: same generic answer.
      if ((err as { code?: string }).code === 'P2002') return;
      throw err;
    }
    await this.deliver(created.user, 'EMAIL_VERIFICATION', created.raw, created.expiresAt);
  }

  /** Consumes a verification token (single use) and marks the email verified. */
  async verifyEmail(rawToken: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const userId = await this.consumeToken(tx, rawToken, 'EMAIL_VERIFICATION');
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user || !user.active || user.role !== 'CLIENT') throw invalidToken();
      if (!user.emailVerifiedAt) {
        await tx.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
        await this.audit.record(tx, {
          actorUserId: userId,
          action: 'AUTH_EMAIL_VERIFIED',
          entityType: 'USER',
          entityId: userId,
          after: { emailVerified: true },
        });
      }
    });
  }

  /** Sends a new verification email to an unverified customer; silent for anything else. */
  async resendVerification(email: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (user && isPendingCustomer(user)) await this.issueAndSend(user, 'EMAIL_VERIFICATION');
  }

  /** Sends a reset email to an active CLIENT account with a password; silent for anything else. */
  async requestPasswordReset(email: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (user && user.role === 'CLIENT' && user.active && user.passwordHash) await this.issueAndSend(user, 'PASSWORD_RESET');
  }

  /**
   * Consumes a reset token and sets the new password. The same update increments tokenVersion (all sessions revoked)
   * and every other open reset token of the account is invalidated. Does not verify the email.
   */
  async resetPassword(rawToken: string, newPassword: string): Promise<void> {
    if (!isAcceptableCustomerPassword(newPassword)) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    const passwordHash = await hashPassword(newPassword);
    await this.prisma.$transaction(async (tx) => {
      const userId = await this.consumeToken(tx, rawToken, 'PASSWORD_RESET');
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user || !user.active || user.role !== 'CLIENT') throw invalidToken();
      await tx.user.update({
        where: { id: userId },
        data: { passwordHash, mustChangePassword: false, tokenVersion: { increment: 1 } },
      });
      await tx.authToken.updateMany({
        where: { userId, purpose: 'PASSWORD_RESET', usedAt: null },
        data: { usedAt: new Date() },
      });
      await this.audit.record(tx, {
        actorUserId: userId,
        action: 'AUTH_PASSWORD_RESET',
        entityType: 'USER',
        entityId: userId,
        after: { sessionsRevoked: true },
      });
    });
  }

  // ───────────── Tokens ─────────────

  /** Abuse limits per account: one email per cooldown, at most TOKEN_MAX_PER_HOUR per hour. Silent when exceeded. */
  private async issueAndSend(user: User, purpose: AuthTokenPurpose): Promise<void> {
    const now = Date.now();
    const recent = await this.prisma.authToken.findMany({
      where: { userId: user.id, purpose, createdAt: { gte: new Date(now - 60 * 60 * 1000) } },
      orderBy: { createdAt: 'desc' },
    });
    const last = recent[0];
    if (recent.length >= TOKEN_MAX_PER_HOUR || (last && now - last.createdAt.getTime() < TOKEN_COOLDOWN_MS)) return;
    const token = await this.prisma.$transaction(async (tx) => {
      // Only the newest token of a purpose stays usable.
      await tx.authToken.updateMany({ where: { userId: user.id, purpose, usedAt: null }, data: { usedAt: new Date(now) } });
      return this.createToken(tx, user.id, purpose);
    });
    await this.deliver(user, purpose, token.raw, token.expiresAt);
  }

  private async createToken(tx: Tx, userId: string, purpose: AuthTokenPurpose): Promise<{ raw: string; expiresAt: Date }> {
    const raw = newRawToken();
    const ttl = purpose === 'EMAIL_VERIFICATION' ? EMAIL_VERIFICATION_TTL_MS : PASSWORD_RESET_TTL_MS;
    const expiresAt = new Date(Date.now() + ttl);
    await tx.authToken.create({ data: { userId, purpose, tokenHash: hashToken(raw), expiresAt } });
    return { raw, expiresAt };
  }

  /**
   * Atomically marks the token used if it exists, has this purpose, is unused and unexpired; returns its user.
   * Every failure is the same 400 AUTH_TOKEN_INVALID (no hint whether it was unknown, used or expired).
   */
  private async consumeToken(tx: Tx, rawToken: string, purpose: AuthTokenPurpose): Promise<string> {
    const row = await tx.authToken.findUnique({ where: { tokenHash: hashToken(rawToken) } });
    const now = new Date();
    if (!row || row.purpose !== purpose) throw invalidToken();
    const claimed = await tx.authToken.updateMany({
      where: { id: row.id, usedAt: null, expiresAt: { gte: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) throw invalidToken();
    return row.userId;
  }

  private async deliver(user: User, kind: AccountEmail['kind'], token: string, expiresAt: Date): Promise<void> {
    if (!user.email) return;
    try {
      await this.mail.send({ kind, to: user.email, recipientName: user.name, token, expiresAt, locale: asLocale(user.locale) });
    } catch {
      // Never log the address or token. The user can request another email.
      this.logger.error(`Sending a ${kind} email failed.`);
    }
  }
}

function isPendingCustomer(user: User): boolean {
  return user.role === 'CLIENT' && user.active && !user.emailVerifiedAt;
}

function invalidToken(): AppException {
  return new AppException(ErrorCode.AUTH_TOKEN_INVALID, HttpStatus.BAD_REQUEST);
}
