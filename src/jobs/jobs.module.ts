import { Module } from '@nestjs/common';
import { BookingsModule } from '../bookings/bookings.module.js';
import { CustomerNotificationsModule } from '../notifications/customer-notifications.module.js';
import { JobsController } from './jobs.controller.js';
import { JobsService } from './jobs.service.js';

/** Scheduled maintenance: expire unconfirmed bookings, appointment reminders. */
@Module({
  imports: [BookingsModule, CustomerNotificationsModule],
  controllers: [JobsController],
  providers: [JobsService],
  exports: [JobsService],
})
export class JobsModule {}
