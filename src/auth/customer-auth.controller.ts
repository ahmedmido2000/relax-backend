import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { LANG_HEADER } from '../common/locale.interceptor.js';
import { localeFromHeader } from '../common/locale.js';
import { ApiAcceptedResponse, ApiBadRequestResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { LoginRateLimit } from '../common/rate-limit.js';
import { ApiRateLimitError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { Public } from './auth.decorators.js';
import { CustomerAuthService, TOKEN_COOLDOWN_MS } from './customer-auth.service.js';
import { AcceptedResponseDto, EmailOnlyDto, RegisterCustomerDto, ResendAcceptedDto, ResetPasswordDto, TokenDto } from './dto/customer-auth.dto.js';

const ACCEPTED: AcceptedResponseDto = { accepted: true };

/**
 * P2: customer self-service. Public routes; the ones that take an email are limited per IP + email (5/min) and
 * always answer 202 `{ accepted: true }`, whatever the account state. Tokens are never returned.
 */
@ApiTags('auth')
@Controller('auth')
export class CustomerAuthController {
  constructor(private readonly customers: CustomerAuthService) {}

  @Public()
  @LoginRateLimit()
  @Post('register')
  @HttpCode(202)
  @ApiAcceptedResponse({ type: AcceptedResponseDto, description: 'Same answer for new and existing emails' })
  @ApiValidationError()
  @ApiRateLimitError()
  async register(@Body() dto: RegisterCustomerDto, @Headers(LANG_HEADER) lang?: string): Promise<AcceptedResponseDto> {
    await this.customers.register(dto.name, dto.email, dto.password, localeFromHeader(lang));
    return ACCEPTED;
  }

  @Public()
  @LoginRateLimit()
  @Post('verify-email')
  @HttpCode(200)
  @ApiOkResponse({ schema: { example: { verified: true } } })
  @ApiBadRequestResponse({ type: ErrorResponseDto, description: 'AUTH_TOKEN_INVALID (unknown, used or expired)' })
  @ApiRateLimitError()
  async verifyEmail(@Body() dto: TokenDto): Promise<{ verified: true }> {
    await this.customers.verifyEmail(dto.token);
    return { verified: true };
  }

  @Public()
  @LoginRateLimit()
  @Post('verify-email/resend')
  @HttpCode(202)
  @ApiAcceptedResponse({ type: ResendAcceptedDto })
  @ApiValidationError()
  @ApiRateLimitError()
  async resendVerification(@Body() dto: EmailOnlyDto): Promise<ResendAcceptedDto> {
    await this.customers.resendVerification(dto.email);
    return { ...ACCEPTED, retryAfterSeconds: TOKEN_COOLDOWN_MS / 1000 };
  }

  @Public()
  @LoginRateLimit()
  @Post('password-reset/request')
  @HttpCode(202)
  @ApiAcceptedResponse({ type: AcceptedResponseDto })
  @ApiValidationError()
  @ApiRateLimitError()
  async requestPasswordReset(@Body() dto: EmailOnlyDto): Promise<AcceptedResponseDto> {
    await this.customers.requestPasswordReset(dto.email);
    return ACCEPTED;
  }

  @Public()
  @LoginRateLimit()
  @Post('password-reset/confirm')
  @HttpCode(200)
  @ApiOkResponse({ schema: { example: { reset: true } } })
  @ApiBadRequestResponse({ type: ErrorResponseDto, description: 'AUTH_TOKEN_INVALID or VALIDATION_FAILED' })
  @ApiRateLimitError()
  async resetPassword(@Body() dto: ResetPasswordDto): Promise<{ reset: true }> {
    await this.customers.resetPassword(dto.token, dto.newPassword);
    return { reset: true };
  }
}
