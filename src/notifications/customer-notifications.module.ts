import { Module } from '@nestjs/common';
import { MailModule } from '../mail/mail.module.js';
import { CustomerNotificationsController } from './customer-notifications.controller.js';
import { AdminNotifier } from './admin-notifier.service.js';
import { CustomerNotifier } from './customer-notifier.service.js';

/** P7: customer notifications (routes + notifier used by bookings and payments). NotificationsService is global. */
@Module({
  imports: [MailModule],
  controllers: [CustomerNotificationsController],
  providers: [CustomerNotifier, AdminNotifier],
  exports: [CustomerNotifier, AdminNotifier],
})
export class CustomerNotificationsModule {}
