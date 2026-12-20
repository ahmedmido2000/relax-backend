import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { UserRole } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ALLOW_PENDING_PASSWORD_KEY, IS_PUBLIC_KEY, ROLES_KEY, type AuthUser } from './auth.decorators.js';
import { tokenFromRequest } from './session-cookie.js';
import { tokenVersionOf, type JwtPayload } from './token-claims.js';

/** The account state the guard needs on every request (W2: never trust only the token's claims). */
export interface GuardAccount {
  role: UserRole;
  active: boolean;
  mustChangePassword: boolean;
  tokenVersion: number;
  emailVerifiedAt: Date | null;
  phoneVerifiedAt: Date | null;
}

/** P2: a CLIENT account counts only once its email is verified (admin/staff are not affected). */
const isUnverifiedCustomer = (account: GuardAccount): boolean => account.role === 'CLIENT' && !account.emailVerifiedAt && !account.phoneVerifiedAt;

/** A token is valid for the account only if the account is live, the role matches and the session version matches. */
export function isLiveSession(account: GuardAccount | null, payload: JwtPayload): account is GuardAccount {
  return Boolean(account && account.active && account.role === payload.role && tokenVersionOf(payload) === account.tokenVersion);
}

/**
 * Global guard: verifies the session JWT (Bearer header or httpOnly cookie), enforces @Roles(), then re-reads the account so that a deactivated or
 * unlinked account, a changed role, or a revoked session (token version behind the account's) loses access
 * immediately instead of when the 12 h token expires (W2).
 * Accounts with a temporary password may only call routes marked @AllowPendingPasswordChange(). Deny by default.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  /** Current account state, or null when the account no longer exists. */
  private loadAccount(userId: string): Promise<GuardAccount | null> {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, active: true, mustChangePassword: true, tokenVersion: true, emailVerifiedAt: true, phoneVerifiedAt: true },
    });
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    // Bearer header (scripts) or the httpOnly session cookie (browsers); see session-cookie.ts for the CSRF rule.
    const { token, csrfMissing } = tokenFromRequest(req);

    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) {
      // Public route: a valid token of a live account only enriches the request (e.g. admins also see inactive
      // items); an invalid/expired token or a disabled/changed account is simply treated as anonymous, and so is a
      // cookie on a write without the CSRF header.
      if (token && !csrfMissing) {
        try {
          const payload = await this.jwt.verifyAsync<JwtPayload>(token);
          const account = await this.loadAccount(payload.sub);
          if (isLiveSession(account, payload) && !isUnverifiedCustomer(account)) {
            req.user = { id: payload.sub, role: payload.role };
          }
        } catch {
          // ignore invalid/expired tokens on public routes
        }
      }
      return true;
    }

    if (!token) throw new AppException(ErrorCode.UNAUTHENTICATED, HttpStatus.UNAUTHORIZED);
    if (csrfMissing) throw new AppException(ErrorCode.CSRF_REQUIRED, HttpStatus.FORBIDDEN);

    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(token);
    } catch {
      throw new AppException(ErrorCode.UNAUTHENTICATED, HttpStatus.UNAUTHORIZED);
    }

    // Route roles first: a token whose role may not use this route is refused (403) without a database read.
    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(ROLES_KEY, targets);
    if (roles && !roles.includes(payload.role)) {
      throw new AppException(ErrorCode.FORBIDDEN, HttpStatus.FORBIDDEN);
    }

    // Then the live account: missing, disabled, role changed, or session revoked (token version behind) -> 401.
    const account = await this.loadAccount(payload.sub);
    if (!isLiveSession(account, payload)) {
      throw new AppException(ErrorCode.UNAUTHENTICATED, HttpStatus.UNAUTHORIZED);
    }
    if (isUnverifiedCustomer(account)) {
      throw new AppException(ErrorCode.AUTH_EMAIL_NOT_VERIFIED, HttpStatus.FORBIDDEN);
    }
    if (account.mustChangePassword && !this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_PASSWORD_KEY, targets)) {
      throw new AppException(ErrorCode.PASSWORD_CHANGE_REQUIRED, HttpStatus.FORBIDDEN);
    }
    req.user = { id: payload.sub, role: payload.role };
    return true;
  }
}
