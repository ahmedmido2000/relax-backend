import { Module } from '@nestjs/common';
import { CustomerNotificationsModule } from '../notifications/customer-notifications.module.js';
import { MyPaymentsController, PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';

/** P5: manual cash / bank-transfer payments (no gateway). */
@Module({
  imports: [CustomerNotificationsModule],
  controllers: [MyPaymentsController, PaymentsController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
