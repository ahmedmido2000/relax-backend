import { Module } from '@nestjs/common';
import { MeStaffController } from './me-staff.controller.js';
import { StaffScheduleService } from './staff-schedule.service.js';
import { StaffController } from './staff.controller.js';
import { StaffService } from './staff.service.js';
import { StaffAlertsController, WorkSchedulesController } from './work-schedules.controller.js';
import { WorkSchedulesService } from './work-schedules.service.js';

@Module({
  controllers: [StaffController, MeStaffController, WorkSchedulesController, StaffAlertsController],
  providers: [StaffService, StaffScheduleService, WorkSchedulesService],
  exports: [StaffService],
})
export class StaffModule {}
