import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isDevelopmentEnv } from '../mail/dev-outbox.provider.js';
import { CustomerNotificationsModule } from '../notifications/customer-notifications.module.js';
import { DevGateway, PAYMENT_GATEWAY, TABBY_GATEWAY, TapGateway, type PaymentGateway } from './payment-gateway.js';
import { DevGatewayController, GatewayRefundsController, GiftCardOrderPaymentsController, MyOrderPaymentsController, PaymentLinksController, PaymentMethodsController, PaymentWebhooksController, PublicPayController } from './payment-links.controller.js';
import { GatewayRefundsService } from './gateway-refunds.service.js';
import { PaymentLinksService } from './payment-links.service.js';
import { TabbyGateway } from './tabby-gateway.js';

/**
 * PAYMENT_GATEWAY:
 * - tap  + TAP_SECRET_KEY (sk_test_... or sk_live_...) -> Tap Payments.
 * - dev  -> in-memory test gateway, ONLY with NODE_ENV=development (disabled otherwise).
 * - unset -> no gateway: making or paying a link answers PAYMENT_GATEWAY_NOT_CONFIGURED.
 */
export function createPaymentGateway(config: ConfigService): PaymentGateway | null {
  const choice = (config.get<string>('PAYMENT_GATEWAY') ?? '').trim().toLowerCase();
  const logger = new Logger('PaymentGateway');
  if (choice === 'tap') {
    const key = config.get<string>('TAP_SECRET_KEY')?.trim();
    if (!key || !/^sk_(test|live)_/.test(key)) {
      logger.error('PAYMENT_GATEWAY=tap but TAP_SECRET_KEY is missing or invalid; payment links are disabled.');
      return null;
    }
    return new TapGateway(key);
  }
  if (choice === 'dev') {
    if (!isDevelopmentEnv(config.get<string>('NODE_ENV'))) {
      logger.error('PAYMENT_GATEWAY=dev is only allowed when NODE_ENV=development; payment links are disabled.');
      return null;
    }
    return new DevGateway();
  }
  if (choice) logger.error('PAYMENT_GATEWAY has an unsupported value; payment links are disabled.');
  return null;
}

/** Tabby is on when both TABBY_SECRET_KEY and TABBY_MERCHANT_CODE are set, whatever PAYMENT_GATEWAY is. */
export function createTabbyGateway(config: ConfigService): PaymentGateway | null {
  const key = config.get<string>('TABBY_SECRET_KEY')?.trim();
  const merchant = config.get<string>('TABBY_MERCHANT_CODE')?.trim();
  if (!key && !merchant) return null;
  if (!key || !/^sk_/.test(key) || !merchant) {
    new Logger('PaymentGateway').warn('Tabby is off: it needs a valid TABBY_SECRET_KEY and TABBY_MERCHANT_CODE.');
    return null;
  }
  return new TabbyGateway(key, merchant);
}

@Module({
  imports: [CustomerNotificationsModule],
  controllers: [PaymentLinksController, GatewayRefundsController, PaymentMethodsController, MyOrderPaymentsController, GiftCardOrderPaymentsController, PublicPayController, PaymentWebhooksController, DevGatewayController],
  providers: [
    PaymentLinksService,
    GatewayRefundsService,
    { provide: PAYMENT_GATEWAY, inject: [ConfigService], useFactory: createPaymentGateway },
    { provide: TABBY_GATEWAY, inject: [ConfigService], useFactory: createTabbyGateway },
  ],
  exports: [GatewayRefundsService],
})
export class PaymentLinksModule {}
