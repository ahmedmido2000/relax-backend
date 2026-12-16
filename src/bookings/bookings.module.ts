import { Module } from '@nestjs/common';
import { AccountModule } from '../account/account.module.js';
import { AvailabilityModule } from '../availability/availability.module.js';
import { CustomerNotificationsModule } from '../notifications/customer-notifications.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { BookingsController, MyBookingsController, StaffBookingsController } from './bookings.controller.js';
import { BookingsService } from './bookings.service.js';

/** P4: bookings (payments are P5). */
@Module({
  imports: [AvailabilityModule, CustomerNotificationsModule, NotificationsModule, AccountModule],
  controllers: [BookingsController, MyBookingsController, StaffBookingsController],
  providers: [BookingsService],
  exports: [BookingsService],
})
export class BookingsModule {}
