import { Module } from '@nestjs/common';
import { CommissionPeriodsController, CommissionsController, MyCommissionsController } from './commissions.controller.js';
import { CommissionPeriodsService } from './commission-periods.service.js';
import { CommissionsService } from './commissions.service.js';

/** W2-F3: staff commissions (earned in the booking/payment transactions; read and paid out here), periods, adjustments. */
@Module({
  controllers: [CommissionsController, MyCommissionsController, CommissionPeriodsController],
  providers: [CommissionsService, CommissionPeriodsService],
})
export class CommissionsModule {}
