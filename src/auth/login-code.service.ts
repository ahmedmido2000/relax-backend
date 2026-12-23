import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { Locale } from '../common/locale.js';
import { normalizeSaudiMobile, SAUDI_MOBILE } from '../account/dto/account.dto.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { DevOutboxMailProvider } from '../mail/dev-outbox.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { MessagingService } from '../messaging/messaging.service.js';
import { AuthService } from './auth.service.js';
import type { LoginResponseDto } from './dto/auth-user.dto.js';
import type { CodeSignUpProfileDto } from './dto/customer-auth.dto.js';

export type LoginChannel = 'EMAIL' | 'PHONE';

export const LOGIN_CODE_TTL_MS = 5 * 60_000;
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
/** At most this many codes per address in LOGIN_CODE_WINDOW_MS (on top of the per-IP route limit). */
export const LOGIN_CODE_MAX_PER_WINDOW = 5;
export const LOGIN_CODE_WINDOW_MS = 15 * 60_000;

/** The address in its stored form: lower-cased email, or +9665XXXXXXXX. */
export function loginTarget(channel: LoginChannel, value: string): string {
  const ok = channel === 'EMAIL' ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) : SAUDI_MOBILE.test(value.trim());
  if (!ok) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'value', errors: ['invalid'] }] });
  return channel === 'EMAIL' ? value.trim().toLowerCase() : normalizeSaudiMobile(value);
}

const invalidCode = () => new AppException(ErrorCode.AUTH_CODE_INVALID, HttpStatus.BAD_REQUEST);

/**
 * Passwordless customer sign-in (as on the old site): the customer picks phone or email, receives a 4-digit code,
 * and the code opens a session. A first sign-in creates the CLIENT account (name filled in afterwards); a verified
 * code also marks that email / mobile as verified.
 * - Codes are stored as an HMAC (JWT_SECRET as key), never in clear; 5 minutes, 5 wrong attempts, newest code only.
 * - request() always answers the same way, whatever the account state; nothing logs the address or the code.
 * - Email codes go through the mail provider, phone codes through SMS. Without SMS keys a phone code is not delivered
 *   (a warning is logged) and channels() tells the site to open on email; the local dev outbox captures both.
 */
@Injectable()
export class LoginCodeService {
  private readonly logger = new Logger('LoginCode');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
    @Optional() private readonly messaging?: MessagingService,
  ) {}

  /** Which channels can deliver a code right now, so the site opens on one that works. */
  channels(): { email: boolean; phone: boolean } {
    const dev = this.mail instanceof DevOutboxMailProvider;
    return { email: this.mail.configured, phone: dev || Boolean(this.messaging?.isConfigured('SMS')) };
  }

  private hash(target: string, code: string): string {
    return createHmac('sha256', this.config.getOrThrow<string>('JWT_SECRET')).update(`login-code|${target}|${code}`).digest('hex');
  }

  /**
   * Returns the code itself only in local development (dev outbox provider, which refuses to boot outside
   * NODE_ENV=development), so testers can sign in without SMS; otherwise null.
   */
  async request(channel: LoginChannel, value: string, locale: Locale = 'ar', now: Date = new Date(), profile?: CodeSignUpProfileDto): Promise<string | null> {
    const target = loginTarget(channel, value);
    const name = await this.receiverName(channel, target, profile);
    const recent = await this.prisma.loginCode.count({ where: { target, createdAt: { gt: new Date(now.getTime() - LOGIN_CODE_WINDOW_MS) } } });
    if (recent >= LOGIN_CODE_MAX_PER_WINDOW) throw new AppException(ErrorCode.RATE_LIMITED, HttpStatus.TOO_MANY_REQUESTS);

    const code = String(randomInt(0, 10_000)).padStart(4, '0');
    const expiresAt = new Date(now.getTime() + LOGIN_CODE_TTL_MS);
    await this.prisma.loginCode.create({ data: { channel, target, codeHash: this.hash(target, code), expiresAt } });
    // No account: the answer (and the limits above) are the same, but nothing is sent.
    if (name === null) return null;
    await this.deliver(channel, target, code, expiresAt, locale, name);
    return this.mail instanceof DevOutboxMailProvider ? code : null;
  }

  private async deliver(channel: LoginChannel, target: string, code: string, expiresAt: Date, locale: Locale, name: string): Promise<void> {
    try {
      if (this.mail instanceof DevOutboxMailProvider) {
        this.mail.captureCode(target, code, expiresAt);
        return;
      }
      const en = locale === 'en';
      if (channel === 'PHONE') {
        if (!this.messaging?.isConfigured('SMS')) {
          this.logger.warn('SMS delivery is not configured; a sign-in code for a mobile number was not sent.');
          return;
        }
        const text = en ? `Your Let's Relax sign-in code is ${code}. Valid for 5 minutes.` : `رمز الدخول إلى ليتس ريلاكس: ${code}. صالح لمدة 5 دقائق.`;
        await this.messaging.send({ channel: 'SMS', to: target, text, kind: 'LOGIN_CODE' });
        return;
      }
      if (!this.mail.sendNotification) return;
      await this.mail.sendNotification({
        kind: 'LOGIN_CODE',
        to: target,
        recipientName: name,
        subject: en ? `Your sign-in code: ${code} - Let's Relax` : `رمز الدخول: ${code} - ليتس ريلاكس`,
        lines: en
          ? ["Your Let's Relax sign-in code:", 'It is valid for 5 minutes. If you did not ask for it, ignore this email.']
          : ['رمز الدخول إلى ليتس ريلاكس:', 'صالح لمدة 5 دقائق. إن لم تطلب هذا الرمز فتجاهل الرسالة.'],
        code,
        locale,
      });
    } catch {
      this.logger.error('A sign-in code could not be sent.');
    }
  }

  /**
   * The name to greet (may be empty), or null when no code may be sent. Never tells the caller whether an address has an account. Sign in: only a customer's own address gets a code.
   * Create account: the code goes to the profile's own address, and a taken one is reported only after it is verified.
   */
  private async receiverName(channel: LoginChannel, target: string, profile?: CodeSignUpProfileDto): Promise<string | null> {
    if (profile) {
      this.checkProfileAddress(channel, target, profile);
      return profile.firstName.trim();
    }
    const owner = await this.prisma.user.findFirst({ where: channel === 'EMAIL' ? { email: target } : { phone: target }, select: { role: true, name: true } });
    return owner?.role === 'CLIENT' ? owner.name.trim() : null;
  }

  private checkProfileAddress(channel: LoginChannel, target: string, profile: CodeSignUpProfileDto): void {
    const own = channel === 'EMAIL' ? loginTarget('EMAIL', profile.email) : loginTarget('PHONE', profile.phone);
    if (own !== target) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'value', errors: ['mismatch'] }] });
  }

  async verify(channel: LoginChannel, value: string, code: string, locale: Locale = 'ar', now: Date = new Date(), profile?: CodeSignUpProfileDto): Promise<LoginResponseDto & { isNew: boolean }> {
    const target = loginTarget(channel, value);
    if (profile) this.checkProfileAddress(channel, target, profile);
    const latest = await this.prisma.loginCode.findFirst({ where: { target, channel }, orderBy: { createdAt: 'desc' } });
    if (!latest || latest.usedAt || latest.expiresAt <= now || latest.attempts >= LOGIN_CODE_MAX_ATTEMPTS) throw invalidCode();
    const expected = Buffer.from(latest.codeHash, 'hex');
    const given = Buffer.from(this.hash(target, code.trim()), 'hex');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      await this.prisma.loginCode.update({ where: { id: latest.id }, data: { attempts: { increment: 1 } } });
      throw invalidCode();
    }

    // Used up before anything else is checked, so one code never answers more than one question about other accounts.
    const used = await this.prisma.loginCode.updateMany({ where: { id: latest.id, usedAt: null }, data: { usedAt: now } });
    if (used.count !== 1) throw invalidCode();

    const result = await this.prisma.$transaction(async (tx) => {
      let user = await tx.user.findFirst({ where: channel === 'EMAIL' ? { email: target } : { phone: target } });
      if (profile && !user) {
        const email = loginTarget('EMAIL', profile.email);
        const phone = loginTarget('PHONE', profile.phone);
        // The proven address is free; the other one may belong to someone else.
        if (channel === 'PHONE' && (await tx.user.findFirst({ where: { email }, select: { id: true } }))) throw new AppException(ErrorCode.EMAIL_TAKEN, HttpStatus.CONFLICT);
        if (channel === 'EMAIL' && (await tx.user.findFirst({ where: { phone }, select: { id: true } }))) throw new AppException(ErrorCode.PHONE_TAKEN, HttpStatus.CONFLICT);
        // Create account: the code proves the channel's address; the other one is saved unverified.
        const verified = channel === 'EMAIL' ? { emailVerifiedAt: now } : { phoneVerifiedAt: now };
        const created = await tx.user.create({ data: {
          name: `${profile.firstName.trim()} ${profile.lastName.trim()}`, role: 'CLIENT', active: true, locale, lastLoginAt: now,
          email, phone, ...verified,
        } });
        await this.audit.record(tx, { actorUserId: created.id, action: 'CUSTOMER_REGISTERED', entityType: 'USER', entityId: created.id, after: { via: `${channel}_CODE` } });
        return { user: created, isNew: true };
      }
      // Creating an account with an address she already uses signs her in to that account (the code proved it is hers).
      if (!user || user.role !== 'CLIENT') throw invalidCode();
      if (!user.active) throw new AppException(ErrorCode.AUTH_ACCOUNT_DISABLED, HttpStatus.FORBIDDEN);
      const verified = channel === 'EMAIL' ? { emailVerifiedAt: user.emailVerifiedAt ?? now } : { phoneVerifiedAt: user.phoneVerifiedAt ?? now };
      user = await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: now, locale, ...verified } });
      return { user, isNew: false };
    });
    return { ...(await this.auth.sessionFor(result.user)), isNew: result.isNew };
  }
}
