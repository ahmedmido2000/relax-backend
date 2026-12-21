import { Module } from '@nestjs/common';
import { AbandonedCartsController, MyCartController } from './carts.controller.js';
import { CartsService } from './carts.service.js';

@Module({ controllers: [MyCartController, AbandonedCartsController], providers: [CartsService] })
export class CartsModule {}
