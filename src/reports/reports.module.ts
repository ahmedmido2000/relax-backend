import { Module } from '@nestjs/common';
import { ReportsController } from './reports.controller.js';
import { OverviewService } from './overview.service.js';
import { ReportsService } from './reports.service.js';

@Module({ controllers: [ReportsController], providers: [ReportsService, OverviewService] })
export class ReportsModule {}
