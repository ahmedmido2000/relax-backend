import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentUser, Public, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { setTotal } from '../common/paging.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError } from '../common/swagger.js';
import { isDevelopmentEnv } from '../mail/dev-outbox.provider.js';
import { branchScope } from '../rbac/access.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { DevGateway, PAYMENT_GATEWAY, type PaymentGateway } from './payment-gateway.js';
import { ConfirmPaymentDto, CreatePaymentLinkDto, PaymentLinkDto, PaymentLinkQueryDto, PaymentMethodsDto, PublicPaymentLinkDto, StartPaymentDto } from './payment-links.dto.js';
import { GatewayRefundsService } from './gateway-refunds.service.js';
import { PaymentLinksService } from './payment-links.service.js';

/** Dashboard: make, list and cancel payment links (payments:confirm to make or cancel, payments:read to list). */
@ApiTags('payment-links')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('payment-links')
export class PaymentLinksController {
  constructor(private readonly links: PaymentLinksService) {}

  @Permissions('payments:read')
  @Get()
  @ApiOkResponse({ type: [PaymentLinkDto] })
  async list(@CurrentUser() user: AuthUser, @Query() q: PaymentLinkQueryDto, @Res({ passthrough: true }) res: Response): Promise<PaymentLinkDto[]> {
    const { rows, total } = await this.links.list(q, branchScope(user.access, 'payments:read'));
    setTotal(res, total);
    return rows;
  }

  @Permissions('payments:read')
  @Get('counts')
  @ApiOkResponse({ description: '{ PENDING, PAID, EXPIRED, CANCELLED }' })
  counts(@CurrentUser() user: AuthUser) {
    return this.links.counts(branchScope(user.access, 'payments:read'));
  }

  /** Errors: PAYMENT_GATEWAY_NOT_CONFIGURED (503), BOOKING_NOT_PAYABLE / PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING (409). */
  @Permissions('payments:confirm')
  @Post()
  @ApiOkResponse({ type: PaymentLinkDto })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreatePaymentLinkDto): Promise<PaymentLinkDto> {
    return this.links.create(user, dto, branchScope(user.access, 'payments:confirm'));
  }

  @Permissions('payments:confirm')
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: PaymentLinkDto })
  @ApiNotFoundError('PAYMENT_LINK_NOT_FOUND')
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<PaymentLinkDto> {
    return this.links.cancel(user, id, branchScope(user.access, 'payments:confirm'));
  }
}

/** Dashboard: refunds to a card or Tabby that did not go through (the refunds page lists them, GET /reports/refunds). */
@ApiTags('payment-links')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('gateway-refunds')
export class GatewayRefundsController {
  constructor(private readonly refunds: GatewayRefundsService) {}

  /** Tries now. Errors: REFUND_INVALID_STATE (409) when it already finished. */
  @Permissions('payments:confirm')
  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: '{ status }' })
  @ApiNotFoundError('REFUND_NOT_FOUND')
  retry(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<{ status: string }> {
    return this.refunds.retry(user, id, branchScope(user.access, 'payments:confirm'));
  }

  /** Credits a refused refund to the customer's wallet instead. */
  @Permissions('payments:confirm')
  @Post(':id/wallet')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: '{ status }' })
  @ApiNotFoundError('REFUND_NOT_FOUND')
  toWallet(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<{ status: string }> {
    return this.refunds.toWallet(user, id, branchScope(user.access, 'payments:confirm'));
  }
}

/** Public pay page (by the link's unguessable token). */
@ApiTags('payment-links')
@Public()
@Controller('pay')
export class PublicPayController {
  constructor(private readonly links: PaymentLinksService) {}

  @Get(':token')
  @ApiOkResponse({ type: PublicPaymentLinkDto })
  @ApiNotFoundError('PAYMENT_LINK_NOT_FOUND')
  view(@Param('token') token: string): Promise<PublicPaymentLinkDto> {
    return this.links.publicView(token);
  }

  /**
   * Errors: PAYMENT_LINK_UNAVAILABLE (409), PAYMENT_GATEWAY_NOT_CONFIGURED (503), PAYMENT_GATEWAY_ERROR (502).
   * Tabby only: TABBY_REJECTED / TABBY_AMOUNT_TOO_HIGH / TABBY_AMOUNT_TOO_LOW (409), and TABBY_CONTACT_REQUIRED (409, details.missing:
   * "email" and/or "phone"): call again with the missing ones in the body.
   */
  @Post(':token/checkout')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: '{ redirectUrl }: the gateway payment page' })
  checkout(@Param('token') token: string, @Body() dto?: StartPaymentDto): Promise<{ redirectUrl: string }> {
    return this.links.checkout(token, undefined, dto?.method, dto);
  }

  /** After the gateway redirect. Errors: PAYMENT_NOT_COMPLETED (409) when the gateway says it is not paid. */
  @Post(':token/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: PublicPaymentLinkDto })
  @ApiValidationError()
  confirm(@Param('token') token: string, @Body() dto: ConfirmPaymentDto): Promise<PublicPaymentLinkDto> {
    return this.links.confirmByToken(token, dto.chargeId, undefined, dto.method);
  }
}

/** Which online methods the booking page may offer. */
@ApiTags('payment-links')
@Public()
@Controller('payment-methods')
export class PaymentMethodsController {
  constructor(private readonly links: PaymentLinksService) {}

  @Get()
  @ApiOkResponse({ type: PaymentMethodsDto })
  get(): PaymentMethodsDto {
    return { methods: this.links.methods() };
  }
}

/** The customer pays her own order online. */
@ApiTags('payment-links')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me/orders')
export class MyOrderPaymentsController {
  constructor(private readonly links: PaymentLinksService) {}

  /** Same errors as POST /pay/:token/checkout, and ORDER_NOT_FOUND (404) / ORDER_NOTHING_OUTSTANDING (409). */
  @Post(':id/pay')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: '{ redirectUrl }: the payment page' })
  @ApiNotFoundError('ORDER_NOT_FOUND')
  pay(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto?: StartPaymentDto): Promise<{ redirectUrl: string }> {
    return this.links.payOwnOrder(user, id, dto?.method, undefined, dto);
  }
}

/** The buyer (guest or signed in) pays the gift card request just made on the site. */
@ApiTags('payment-links')
@Public()
@Controller('public/gift-card-orders')
export class GiftCardOrderPaymentsController {
  constructor(private readonly links: PaymentLinksService) {}

  /** Same errors as POST /pay/:token/checkout, and GIFT_CARD_ORDER_NOT_FOUND (404). */
  @Post(':id/pay')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: '{ redirectUrl }: the payment page' })
  @ApiNotFoundError('GIFT_CARD_ORDER_NOT_FOUND')
  pay(@Param('id') id: string, @Body() dto?: StartPaymentDto): Promise<{ redirectUrl: string }> {
    return this.links.payGiftOrder(id, dto?.method, undefined, dto);
  }
}

/** Gateway webhooks. The body is only a hint: the charge is always read back from the gateway. */
@ApiExcludeController()
@Public()
@Controller('webhooks')
export class PaymentWebhooksController {
  constructor(private readonly links: PaymentLinksService, private readonly refunds: GatewayRefundsService) {}

  @Post('tap')
  @HttpCode(HttpStatus.OK)
  async tap(@Body() body: { id?: unknown }): Promise<{ ok: true }> {
    if (typeof body?.id === 'string' && body.id.startsWith('re_')) await this.refunds.onWebhook(body.id);
    else if (typeof body?.id === 'string') await this.links.onWebhook(body.id);
    return { ok: true };
  }

  /** Not 200 when Tabby could not be read or captured, so that Tabby sends the notice again. */
  @Post('tabby')
  @HttpCode(HttpStatus.OK)
  async tabby(@Body() body: { id?: unknown }): Promise<{ ok: true }> {
    if (typeof body?.id === 'string') await this.links.onTabbyWebhook(body.id);
    return { ok: true };
  }
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** LOCAL DEVELOPMENT ONLY: the dev gateway's "paid / declined" buttons. 404 anywhere else. */
@ApiExcludeController()
@Public()
@Controller('dev/gateway')
export class DevGatewayController {
  constructor(@Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway | null, private readonly config: ConfigService) {}

  @Post('charges/:id')
  @HttpCode(HttpStatus.OK)
  finish(@Req() req: Request, @Param('id') id: string, @Body() body: { result?: string }): { returnUrl: string } {
    if (!(this.gateway instanceof DevGateway) || !isDevelopmentEnv(this.config.get<string>('NODE_ENV')) || !LOOPBACK.has(req.socket?.remoteAddress ?? '')) {
      throw new AppException(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    const returnUrl = this.gateway.finish(id, body?.result === 'CAPTURED' ? 'CAPTURED' : 'DECLINED');
    if (!returnUrl) throw new AppException(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    return { returnUrl };
  }
}
