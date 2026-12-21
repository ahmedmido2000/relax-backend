import { Module } from '@nestjs/common';
import { CustomerLoyaltyController, LoyaltySettingsController, MyLoyaltyController } from './loyalty.controller.js';
import { LoyaltyService } from './loyalty.service.js';

@Module({ controllers: [MyLoyaltyController, CustomerLoyaltyController, LoyaltySettingsController], providers: [LoyaltyService], exports: [LoyaltyService] })
export class LoyaltyModule {}
