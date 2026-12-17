import { Module } from '@nestjs/common';
import { MailModule } from '../mail/mail.module.js';
import { CustomerNotificationsController } from './customer-notifications.controller.js';
import { AdminNotifier } from './admin-notifier.service.js';
import { CustomerNotifier } from './customer-notifier.service.js';
import { GiftNotifier } from './gift-notifier.service.js';
import { NotificationTemplatesController } from './notification-templates.controller.js';
import { NotificationTemplatesService } from './notification-templates.service.js';

/** P7: customer notifications (routes + notifier used by bookings and payments). NotificationsService is global. */
@Module({
  imports: [MailModule],
  controllers: [CustomerNotificationsController, NotificationTemplatesController],
  providers: [CustomerNotifier, AdminNotifier, NotificationTemplatesService, GiftNotifier],
  exports: [CustomerNotifier, AdminNotifier, NotificationTemplatesService, GiftNotifier],
})
export class CustomerNotificationsModule {}
