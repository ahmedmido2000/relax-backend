import { Body, Controller, Get, Headers, HttpCode, Patch, Post, Res } from '@nestjs/common';
import { LANG_HEADER } from '../common/locale.interceptor.js';
import { localeFromHeader } from '../common/locale.js';
import { JwtService } from '@nestjs/jwt';
import type { Response } from 'express';
import { ApiConflictResponse, ApiForbiddenResponse, ApiOkResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { LoginRateLimit } from '../common/rate-limit.js';
import { ApiAuthErrors, ApiRateLimitError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { AllowPendingPasswordChange, CurrentUser, Public, type AuthUser } from './auth.decorators.js';
import { AuthService } from './auth.service.js';
import { AuthUserDto, LoginResponseDto, LogoutResponseDto, SessionResponseDto } from './dto/auth-user.dto.js';
import { clearSessionCookie, setSessionCookie } from './session-cookie.js';
import { ChangePasswordDto } from './dto/change-password.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { UpdateOwnProfileDto } from './dto/update-own-profile.dto.js';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly jwt: JwtService,
  ) {}

  /** Puts the token in the httpOnly cookie (expiring with the token) and returns only the account. */
  private toSession(res: Response, session: LoginResponseDto): SessionResponseDto {
    const exp = (this.jwt.decode(session.accessToken) as { exp?: number } | null)?.exp ?? Math.floor(Date.now() / 1000) + 12 * 3600;
    setSessionCookie(res, session.accessToken, exp);
    return { expiresIn: session.expiresIn, user: session.user };
  }

  /** Email + password login (admin/staff). Limited to 5 attempts per minute per IP + email. */
  @Public()
  @LoginRateLimit()
  @Post('login')
  @HttpCode(200)
  @ApiOkResponse({ type: SessionResponseDto, description: 'Sets the httpOnly session cookie' })
  @ApiValidationError()
  @ApiUnauthorizedResponse({ type: ErrorResponseDto, description: 'AUTH_INVALID_CREDENTIALS' })
  @ApiForbiddenResponse({ type: ErrorResponseDto, description: 'AUTH_ACCOUNT_DISABLED' })
  @ApiRateLimitError()
  async login(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response, @Headers(LANG_HEADER) lang?: string): Promise<SessionResponseDto> {
    return this.toSession(res, await this.auth.login(dto.email, dto.password, localeFromHeader(lang)));
  }

  /** Clears the session cookie. Public, so an expired session can still sign out cleanly. */
  @Public()
  @Post('logout')
  @HttpCode(200)
  @ApiOkResponse({ type: LogoutResponseDto })
  logout(@Res({ passthrough: true }) res: Response): LogoutResponseDto {
    clearSessionCookie(res);
    return { signedOut: true };
  }

  /** Also allowed while a temporary password is pending (the frontend reads mustChangePassword here). */
  @AllowPendingPasswordChange()
  @Get('me')
  @ApiOkResponse({ type: AuthUserDto })
  @ApiAuthErrors()
  me(@CurrentUser() user: AuthUser): Promise<AuthUserDto> {
    return this.auth.me(user.id);
  }

  /**
   * W2: change the caller's own password. The only protected route (besides /auth/me) open to an account with a
   * temporary password. Errors: AUTH_CURRENT_PASSWORD_INVALID (400), AUTH_PASSWORD_REUSED (400), VALIDATION_FAILED.
   * Success revokes every earlier token of the account (tokenVersion + 1) and sets a fresh session cookie.
   */
  @AllowPendingPasswordChange()
  @LoginRateLimit()
  @Post('change-password')
  @HttpCode(200)
  @ApiOkResponse({ type: SessionResponseDto, description: 'Replaces the session cookie' })
  @ApiValidationError()
  @ApiAuthErrors()
  @ApiRateLimitError()
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangePasswordDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionResponseDto> {
    return this.toSession(res, await this.auth.changePassword(user.id, dto.currentPassword, dto.newPassword));
  }

  /**
   * A dashboard account edits its own name and sign-in email (a new email needs currentPassword).
   * Errors: FORBIDDEN (customer accounts use PATCH /me/profile), AUTH_CURRENT_PASSWORD_INVALID (400), EMAIL_TAKEN (409).
   */
  @Patch('profile')
  @ApiOkResponse({ type: AuthUserDto })
  @ApiValidationError()
  @ApiAuthErrors()
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'EMAIL_TAKEN' })
  updateOwnProfile(@CurrentUser() user: AuthUser, @Body() dto: UpdateOwnProfileDto): Promise<AuthUserDto> {
    return this.auth.updateOwnProfile(user.id, dto);
  }
}
