import { WhatsAppModule } from './whatsapp/whatsapp.module.js';
import { SetupStatusModule } from './setup-status/setup-status.controller.js';
import { OrdersModule } from './orders/orders.controller.js';
import { DeliveryZonesModule } from './delivery-zones/delivery-zones.module.js';
import { CampaignsModule } from './campaigns/campaigns.module.js';
import { MessagingModule } from './messaging/messaging.service.js';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { LocaleInterceptor } from './common/locale.interceptor.js';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module.js';
import { BranchesModule } from './branches/branches.module.js';
import { CitiesModule } from './cities/cities.module.js';
import { validateEnv } from './common/env.js';
import { AllExceptionsFilter } from './common/http-exception.filter.js';
import { throttlerOptions } from './common/rate-limit.js';
import { HybridThrottlerStorage } from './common/rate-limit-storage.js';
import { PrismaService } from './prisma/prisma.service.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { ServicesModule } from './services/services.module.js';
import { PackagesModule } from './packages/packages.module.js';
import { AuditModule } from './audit/audit.module.js';
import { HolidaysModule } from './holidays/holidays.module.js';
import { OrderStagesModule } from './order-stages/order-stages.module.js';
import { PaymentLinksModule } from './payment-links/payment-links.module.js';
import { CartsModule } from './carts/carts.module.js';
import { SessionPacksModule } from './session-packs/session-packs.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { StaffModule } from './staff/staff.module.js';
import { AvailabilityModule } from './availability/availability.module.js';
import { BookingsModule } from './bookings/bookings.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { ReviewsModule } from './reviews/reviews.module.js';
import { CommissionsModule } from './commissions/commissions.module.js';
import { RbacModule } from './rbac/rbac.module.js';
import { CustomerNotificationsModule } from './notifications/customer-notifications.module.js';
import { HealthModule } from './health/health.module.js';
import { CustomersModule } from './customers/customers.module.js';
import { CouponsModule } from './coupons/coupons.module.js';
import { AutomaticDiscountsModule } from './automatic-discounts/automatic-discounts.module.js';
import { LoyaltyModule } from './loyalty/loyalty.module.js';
import { WalletModule } from './wallet/wallet.module.js';
import { GiftCardsModule } from './gift-cards/gift-cards.module.js';
import { AccountModule } from './account/account.module.js';
import { SiteModule } from './site/site.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { JobsModule } from './jobs/jobs.module.js';

@Module({
  imports: [
    WhatsAppModule,
    MessagingModule,
    CampaignsModule,
    DeliveryZonesModule,
    SetupStatusModule,
    OrdersModule,
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    // Strict limits count in Postgres (shared by every serverless instance); see common/rate-limit-storage.ts.
    ThrottlerModule.forRootAsync({
      imports: [PrismaModule],
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) => ({ ...throttlerOptions, storage: new HybridThrottlerStorage(prisma) }),
    }),
    PrismaModule,
    // W2: global services used by auth and the staff modules
    AuditModule,
    NotificationsModule,
    AuthModule,
    AccountModule,
    SiteModule,
    ReportsModule,
    JobsModule,
    CitiesModule,
    BranchesModule,
    ServicesModule,
    PackagesModule,
    StaffModule,
    HolidaysModule,
    OrderStagesModule,
    PaymentLinksModule,
    SessionPacksModule,
    CartsModule,
    AvailabilityModule,
    BookingsModule,
    PaymentsModule,
    ReviewsModule,
    CommissionsModule,
    RbacModule,
    CustomerNotificationsModule,
    HealthModule,
    CustomersModule,
    CouponsModule,
    AutomaticDiscountsModule,
    LoyaltyModule,
    WalletModule,
    GiftCardsModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: LocaleInterceptor },
    // Global rate limiting; applies to public routes too (see common/rate-limit.ts).
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
