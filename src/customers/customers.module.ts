import { Module } from '@nestjs/common';
import { AccountModule } from '../account/account.module.js';
import { CustomerInsightsController } from './customer-insights.controller.js';
import { CustomerInsightsService } from './customer-insights.service.js';
import { CustomersController } from './customers.controller.js';
import { CustomersService } from './customers.service.js';

@Module({
  imports: [AccountModule],
  controllers: [CustomerInsightsController, CustomersController],
  providers: [CustomersService, CustomerInsightsService],
  exports: [CustomerInsightsService],
})
export class CustomersModule {}
