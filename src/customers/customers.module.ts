import { Module } from '@nestjs/common';
import { AccountModule } from '../account/account.module.js';
import { CustomersController } from './customers.controller.js';
import { CustomersService } from './customers.service.js';

@Module({ imports: [AccountModule], controllers: [CustomersController], providers: [CustomersService] })
export class CustomersModule {}
