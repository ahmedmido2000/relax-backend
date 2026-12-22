import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { Locale } from '../common/locale.js';
import { normalizeSaudiMobile, SAUDI_MOBILE } from '../account/dto/account.dto.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { DevOutboxMailProvider } from '../mail/dev-outbox.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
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
 * - Email codes go through the mail provider. Phone codes need an SMS provider, which is not configured yet: they are
 *   only captured by the local dev outbox (development) and otherwise not delivered (a warning is logged).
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
  ) {}

  private hash(target: string, code: string): string {
    return createHmac('sha256', this.config.getOrThrow<string>('JWT_SECRET')).update(`login-code|${target}|${code}`).digest('hex');
  }

  /**
   * Returns the code itself only in local development (dev outbox provider, which refuses to boot outside
   * NODE_ENV=development), so testers can sign in without SMS; otherwise null.
   */
  async request(channel: LoginChannel, value: string, locale: Locale = 'ar', now: Date = new Date(), profile?: CodeSignUpProfileDto): Promise<string | null> {
    const target = loginTarget(channel, value);
    await this.checkPurpose(channel, target, profile);
    const recent = await this.prisma.loginCode.count({ where: { target, createdAt: { gt: new Date(now.getTime() - LOGIN_CODE_WINDOW_MS) } } });
    if (recent >= LOGIN_CODE_MAX_PER_WINDOW) throw new AppException(ErrorCode.RATE_LIMITED, HttpStatus.TOO_MANY_REQUESTS);

    const code = String(randomInt(0, 10_000)).padStart(4, '0');
    const expiresAt = new Date(now.getTime() + LOGIN_CODE_TTL_MS);
    await this.prisma.loginCode.create({ data: { channel, target, codeHash: this.hash(target, code), expiresAt } });
    await this.deliver(channel, target, code, expiresAt, locale);
    return this.mail instanceof DevOutboxMailProvider ? code : null;
  }

  private async deliver(channel: LoginChannel, target: string, code: string, expiresAt: Date, locale: Locale): Promise<void> {
    try {
      if (this.mail instanceof DevOutboxMailProvider) {
        this.mail.captureCode(target, code, expiresAt);
        return;
      }
      if (channel === 'PHONE') {
        this.logger.warn('SMS delivery is not configured; a sign-in code for a mobile number was not sent.');
        return;
      }
      if (!this.mail.sendNotification) return;
      const en = locale === 'en';
      await this.mail.sendNotification({
        kind: 'LOGIN_CODE',
        to: target,
        recipientName: en ? 'there' : 'عميلتنا',
        subject: en ? `Your sign-in code: ${code} - Let's Relax` : `رمز الدخول: ${code} - ليتس ريلاكس`,
        lines: en
          ? [`Your Let's Relax sign-in code is ${code}.`, 'It is valid for 5 minutes. If you did not ask for it, ignore this email.']
          : [`رمز الدخول إلى ليتس ريلاكس هو ${code}.`, 'صالح لمدة 5 دقائق. إن لم تطلبي هذا الرمز فتجاهلي الرسالة.'],
        locale,
      });
    } catch {
      this.logger.error('A sign-in code could not be sent.');
    }
  }

  /**
   * Sign in (no profile): a customer account must already use this address; dashboard accounts get the same answer.
   * Create account (profile): the address must be the profile's own email or mobile, and neither may be taken.
   */
  private async checkPurpose(channel: LoginChannel, target: string, profile?: CodeSignUpProfileDto): Promise<void> {
    if (!profile) {
      const owner = await this.prisma.user.findFirst({ where: channel === 'EMAIL' ? { email: target } : { phone: target }, select: { role: true } });
      if (!owner || owner.role !== 'CLIENT') throw new AppException(ErrorCode.ACCOUNT_NOT_FOUND, HttpStatus.NOT_FOUND);
      return;
    }
    const email = loginTarget('EMAIL', profile.email);
    const phone = loginTarget('PHONE', profile.phone);
    if ((channel === 'EMAIL' ? email : phone) !== target) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'value', errors: ['mismatch'] }] });
    }
    if (await this.prisma.user.findFirst({ where: { email }, select: { id: true } })) throw new AppException(ErrorCode.EMAIL_TAKEN, HttpStatus.CONFLICT);
    if (await this.prisma.user.findFirst({ where: { phone }, select: { id: true } })) throw new AppException(ErrorCode.PHONE_TAKEN, HttpStatus.CONFLICT);
  }

  async verify(channel: LoginChannel, value: string, code: string, locale: Locale = 'ar', now: Date = new Date(), profile?: CodeSignUpProfileDto): Promise<LoginResponseDto & { isNew: boolean }> {
    const target = loginTarget(channel, value);
    await this.checkPurpose(channel, target, profile);
    const latest = await this.prisma.loginCode.findFirst({ where: { target, channel }, orderBy: { createdAt: 'desc' } });
    if (!latest || latest.usedAt || latest.expiresAt <= now || latest.attempts >= LOGIN_CODE_MAX_ATTEMPTS) throw invalidCode();
    const expected = Buffer.from(latest.codeHash, 'hex');
    const given = Buffer.from(this.hash(target, code.trim()), 'hex');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      await this.prisma.loginCode.update({ where: { id: latest.id }, data: { attempts: { increment: 1 } } });
      throw invalidCode();
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const used = await tx.loginCode.updateMany({ where: { id: latest.id, usedAt: null }, data: { usedAt: now } });
      if (used.count !== 1) throw invalidCode();
      if (profile) {
        // Create account: the code proves the channel's address; the other one is saved unverified.
        const verified = channel === 'EMAIL' ? { emailVerifiedAt: now } : { phoneVerifiedAt: now };
        const user = await tx.user.create({ data: {
          name: `${profile.firstName.trim()} ${profile.lastName.trim()}`, role: 'CLIENT', active: true, locale, lastLoginAt: now,
          email: loginTarget('EMAIL', profile.email), phone: loginTarget('PHONE', profile.phone), ...verified,
        } });
        await this.audit.record(tx, { actorUserId: user.id, action: 'CUSTOMER_REGISTERED', entityType: 'USER', entityId: user.id, after: { via: `${channel}_CODE` } });
        return { user, isNew: true };
      }
      let user = await tx.user.findFirst({ where: channel === 'EMAIL' ? { email: target } : { phone: target } });
      if (!user || user.role !== 'CLIENT') throw new AppException(ErrorCode.ACCOUNT_NOT_FOUND, HttpStatus.NOT_FOUND);
      if (!user.active) throw new AppException(ErrorCode.AUTH_ACCOUNT_DISABLED, HttpStatus.FORBIDDEN);
      const verified = channel === 'EMAIL' ? { emailVerifiedAt: user.emailVerifiedAt ?? now } : { phoneVerifiedAt: user.phoneVerifiedAt ?? now };
      user = await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: now, locale, ...verified } });
      return { user, isNew: false };
    });
    return { ...(await this.auth.sessionFor(result.user)), isNew: result.isNew };
  }
}
