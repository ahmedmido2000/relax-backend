import { Module } from '@nestjs/common';
import { BookingsModule } from '../bookings/bookings.module.js';
import { LoyaltyModule } from '../loyalty/loyalty.module.js';
import { CampaignsModule } from '../campaigns/campaigns.module.js';
import { CustomerNotificationsModule } from '../notifications/customer-notifications.module.js';
import { PaymentLinksModule } from '../payment-links/payment-links.module.js';
import { JobsController } from './jobs.controller.js';
import { JobsService } from './jobs.service.js';

/** Scheduled maintenance: expire unconfirmed bookings, appointment reminders. */
@Module({
  imports: [BookingsModule, CustomerNotificationsModule, CampaignsModule, LoyaltyModule, PaymentLinksModule],
  controllers: [JobsController],
  providers: [JobsService],
  exports: [JobsService],
})
export class JobsModule {}
