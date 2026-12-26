import { Controller, Get, Inject, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Roles } from '../auth/auth.decorators.js';
import { ApiAuthErrors } from '../common/swagger.js';
import { MailModule } from '../mail/mail.module.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';

export interface SetupStep { key: 'BRANCHES' | 'SERVICES' | 'STAFF' | 'HOURS' | 'PAYMENT' | 'MAIL'; done: boolean; to: string }
export interface SetupStatusDto { percent: number; steps: SetupStep[] }

/** Stage 7: how ready the business is to take bookings, from real data (sidebar % and checklist). */
@Injectable()
export class SetupStatusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
  ) {}

  async status(): Promise<SetupStatusDto> {
    const [branches, services, staff, branchHours, staffShifts] = await Promise.all([
      this.prisma.branch.count({ where: { active: true } }),
      this.prisma.service.count({ where: { active: true } }),
      this.prisma.staff.count({ where: { active: true, services: { some: {} } } }),
      this.prisma.branchHours.count(),
      this.prisma.staffWeeklyShift.count({ where: { staff: { active: true } } }),
    ]);
    const gateway = this.config.get<string>('PAYMENT_GATEWAY')?.trim();
    const steps: SetupStep[] = [
      { key: 'BRANCHES', done: branches > 0, to: '/admin/cities' },
      { key: 'SERVICES', done: services > 0, to: '/admin/services' },
      { key: 'STAFF', done: staff > 0, to: '/admin/staff' },
      { key: 'HOURS', done: branchHours > 0 && staffShifts > 0, to: '/admin/staff' },
      { key: 'PAYMENT', done: gateway === 'tap' && Boolean(this.config.get<string>('TAP_SECRET_KEY')?.trim()), to: '/admin/settings' },
      // Verification and reset links need it: without it a new customer cannot confirm her email.
      { key: 'MAIL', done: this.mail.configured, to: '/admin/settings' },
    ];
    return { percent: Math.round((steps.filter((s) => s.done).length / steps.length) * 100), steps };
  }
}

@ApiTags('Setup')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('setup-status')
export class SetupStatusController {
  constructor(private readonly setup: SetupStatusService) {}
  @Permissions('settings:read') @Get()
  get(): Promise<SetupStatusDto> { return this.setup.status(); }
}

@Module({ imports: [MailModule], controllers: [SetupStatusController], providers: [SetupStatusService] })
export class SetupStatusModule {}
