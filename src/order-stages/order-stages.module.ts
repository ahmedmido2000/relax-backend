import { Module } from '@nestjs/common';
import { BookingStageController, OrderStagesController } from './order-stages.controller.js';
import { OrderStagesService } from './order-stages.service.js';

@Module({ controllers: [OrderStagesController, BookingStageController], providers: [OrderStagesService] })
export class OrderStagesModule {}
