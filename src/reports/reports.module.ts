import { Module } from '@nestjs/common';
import { ReportsController } from './reports.controller.js';
import { OverviewService } from './overview.service.js';
import { RefundsService } from './refunds.service.js';
import { ReportsService } from './reports.service.js';

@Module({ controllers: [ReportsController], providers: [ReportsService, OverviewService, RefundsService] })
export class ReportsModule {}
