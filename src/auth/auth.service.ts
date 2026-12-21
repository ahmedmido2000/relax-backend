import type { Locale } from '../common/locale.js';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUserDto, LoginResponseDto } from './dto/auth-user.dto.js';
import { hashPassword, isAcceptableCustomerPassword, isAcceptablePassword } from './password-policy.js';
import type { JwtPayload } from './token-claims.js';

@Injectable()
export class AuthService {
  /** Verified when the email is unknown, so response timing does not reveal which accounts exist. */
  private readonly dummyHash = argon2.hash(randomBytes(16).toString('hex'));

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  /** `locale`: the site language the customer signed in from; kept for their emails and notifications. */
  async login(email: string, password: string, locale: Locale = 'ar'): Promise<LoginResponseDto> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    const hash = user?.passwordHash ?? (await this.dummyHash);
    const valid = await argon2.verify(hash, password).catch(() => false);
    if (!user || !user.passwordHash || !valid) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS, HttpStatus.UNAUTHORIZED);
    }
    if (!user.active) {
      throw new AppException(ErrorCode.AUTH_ACCOUNT_DISABLED, HttpStatus.FORBIDDEN);
    }
    // P2: a customer must verify their email before getting a session (checked only after the password matched).
    if (user.role === 'CLIENT' && !user.emailVerifiedAt) {
      throw new AppException(ErrorCode.AUTH_EMAIL_NOT_VERIFIED, HttpStatus.FORBIDDEN);
    }
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date(), ...(user.role === 'CLIENT' ? { locale } : {}) } });
    return this.issueSession(user);
  }

  /** A session for an account another sign-in path already proved (sign-in codes). */
  sessionFor(user: User): Promise<LoginResponseDto> {
    return this.issueSession(user);
  }

  /** Signs a token carrying the account's current session version (`tv`); every token-issuing path uses this. */
  private async issueSession(user: User): Promise<LoginResponseDto> {
    const claims: JwtPayload = { sub: user.id, role: user.role, tv: user.tokenVersion };
    return {
      accessToken: await this.jwt.signAsync(claims),
      expiresIn: this.config.get<string>('JWT_EXPIRES_IN') ?? '12h',
      user: toAuthUser(user),
    };
  }

  async me(userId: string): Promise<AuthUserDto> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.active) throw new AppException(ErrorCode.UNAUTHENTICATED, HttpStatus.UNAUTHORIZED);
    return toAuthUser(user);
  }

  /**
   * W2: change the caller's own password (required after an admin-issued temporary password). Verifies the current
   * password, refuses reusing it, stores only the argon2 hash and clears mustChangePassword. Audited without secrets.
   * The same update increments tokenVersion, so every token issued before (including the caller's) stops working;
   * the caller gets a fresh token for the new version in the response.
   */
  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<LoginResponseDto> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.active || !user.passwordHash) {
      throw new AppException(ErrorCode.UNAUTHENTICATED, HttpStatus.UNAUTHORIZED);
    }
    const valid = await argon2.verify(user.passwordHash, currentPassword).catch(() => false);
    if (!valid) throw new AppException(ErrorCode.AUTH_CURRENT_PASSWORD_INVALID, HttpStatus.BAD_REQUEST);
    if (newPassword === currentPassword) throw new AppException(ErrorCode.AUTH_PASSWORD_REUSED, HttpStatus.BAD_REQUEST);
    const acceptable = user.role === 'CLIENT' ? isAcceptableCustomerPassword(newPassword) : isAcceptablePassword(newPassword);
    if (!acceptable) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    const passwordHash = await hashPassword(newPassword);
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.user.update({
        where: { id: userId },
        data: { passwordHash, mustChangePassword: false, tokenVersion: { increment: 1 } },
      });
      await this.audit.record(tx, {
        actorUserId: userId,
        action: 'AUTH_PASSWORD_CHANGED',
        entityType: 'USER',
        entityId: userId,
        after: { mustChangePassword: false },
      });
      return u;
    });
    return this.issueSession(updated);
  }

  /**
   * A dashboard account (not a customer) edits its own name and sign-in email. A new email needs the current
   * password and must be unused. Errors: FORBIDDEN (customer), AUTH_CURRENT_PASSWORD_INVALID (400), EMAIL_TAKEN (409).
   */
  async updateOwnProfile(userId: string, input: { name: string; email?: string; currentPassword?: string }): Promise<AuthUserDto> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.active) throw new AppException(ErrorCode.UNAUTHENTICATED, HttpStatus.UNAUTHORIZED);
    if (user.role === 'CLIENT') throw new AppException(ErrorCode.FORBIDDEN, HttpStatus.FORBIDDEN);
    const name = input.name.trim();
    if (name.length < 2) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    const email = input.email?.trim().toLowerCase();
    const emailChanges = !!email && email !== (user.email ?? '').toLowerCase();
    if (emailChanges) {
      const valid = !!user.passwordHash && !!input.currentPassword && (await argon2.verify(user.passwordHash, input.currentPassword).catch(() => false));
      if (!valid) throw new AppException(ErrorCode.AUTH_CURRENT_PASSWORD_INVALID, HttpStatus.BAD_REQUEST);
      const taken = await this.prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' }, id: { not: userId } }, select: { id: true } });
      if (taken) throw new AppException(ErrorCode.EMAIL_TAKEN, HttpStatus.CONFLICT);
    }
    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const u = await tx.user.update({ where: { id: userId }, data: { name, ...(emailChanges ? { email } : {}) } });
        await this.audit.record(tx, {
          actorUserId: userId,
          action: 'AUTH_PROFILE_UPDATED',
          entityType: 'USER',
          entityId: userId,
          before: { name: user.name, email: user.email },
          after: { name: u.name, email: u.email },
        });
        return u;
      });
      return toAuthUser(updated);
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') throw new AppException(ErrorCode.EMAIL_TAKEN, HttpStatus.CONFLICT);
      throw err;
    }
  }

}

export function toAuthUser(user: User): AuthUserDto {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    mustChangePassword: user.mustChangePassword,
    emailVerified: Boolean(user.emailVerifiedAt),
    phoneVerified: Boolean(user.phoneVerifiedAt),
    marketingOptOut: user.marketingOptOut,
  };
}
