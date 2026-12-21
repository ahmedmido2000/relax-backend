import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertInScope, type BranchScope } from '../rbac/access.js';
import { fromDbDate, toDbDate } from './staff-rules.js';
import { StaffScheduleService } from './staff-schedule.service.js';

export interface WorkShift { weekday: number; startTime: string; endTime: string }
export interface WorkScheduleDto { id: string; nameAr: string; shifts: WorkShift[]; staff: { id: string; nameAr: string }[]; updatedAt: string }
/** Applying a schedule to each specialist: some may be refused (bookings outside the new hours). */
export interface ApplyResultDto { applied: string[]; failed: { staffId: string; code: string; details?: unknown }[] }

export interface StaffAlertsDto {
  /** Active specialists with no weekly hours: never shown on the site. */
  noHours: { id: string; nameAr: string }[];
  /** Active specialists with no services: nobody can book them. */
  noServices: { id: string; nameAr: string }[];
  /** On time off at some point in the next 7 days. */
  timeOffThisWeek: { id: string; nameAr: string; from: string; to: string }[];
  /** No login account for the staff app. */
  noAccount: { id: string; nameAr: string }[];
}

const notFound = () => new AppException(ErrorCode.WORK_SCHEDULE_NOT_FOUND, HttpStatus.NOT_FOUND);

/** Shared working hours: one template, many specialists. Editing it rewrites the hours of everyone linked to it. */
@Injectable()
export class WorkSchedulesService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly schedules: StaffScheduleService) {}

  async list(): Promise<WorkScheduleDto[]> {
    const rows = await this.prisma.workSchedule.findMany({ orderBy: { createdAt: 'asc' }, include: { staff: { select: { id: true, nameAr: true }, orderBy: { nameAr: 'asc' } } } });
    return rows.map((r) => ({ id: r.id, nameAr: r.nameAr, shifts: r.shifts as unknown as WorkShift[], staff: r.staff, updatedAt: r.updatedAt.toISOString() }));
  }

  private async one(id: string): Promise<WorkScheduleDto> {
    const found = (await this.list()).find((s) => s.id === id);
    if (!found) throw notFound();
    return found;
  }

  /** Same validation as a specialist's own weekly hours (checked by a dry run on no one: shapes only). */
  private validate(shifts: WorkShift[]): void {
    const re = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
    const bad = shifts.findIndex((s) => !re.test(s.startTime) || !re.test(s.endTime) || s.startTime >= s.endTime || s.weekday < 0 || s.weekday > 6);
    if (bad >= 0) throw new AppException(ErrorCode.SCHEDULE_INVALID_TIME_RANGE, HttpStatus.BAD_REQUEST, { index: bad });
    for (let i = 0; i < shifts.length; i++) for (let j = i + 1; j < shifts.length; j++) {
      const a = shifts[i]!, b = shifts[j]!;
      if (a.weekday === b.weekday && a.startTime < b.endTime && b.startTime < a.endTime) throw new AppException(ErrorCode.SCHEDULE_SHIFT_OVERLAP, HttpStatus.BAD_REQUEST, { indexes: [i, j] });
    }
  }

  async create(actor: AuthUser, dto: { nameAr: string; shifts: WorkShift[] }): Promise<WorkScheduleDto> {
    this.validate(dto.shifts);
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.workSchedule.create({ data: { nameAr: dto.nameAr, shifts: dto.shifts as never } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'WORK_SCHEDULE_CREATED', entityType: 'STAFF', entityId: r.id, after: { nameAr: dto.nameAr, shifts: dto.shifts } });
      return r;
    });
    return this.one(row.id);
  }

  /** New hours are pushed to every linked specialist (each one refused alone if it would strand her bookings). */
  async update(actor: AuthUser, id: string, dto: { nameAr?: string; shifts?: WorkShift[] }): Promise<WorkScheduleDto & { result: ApplyResultDto | null }> {
    const current = await this.one(id);
    if (dto.shifts) this.validate(dto.shifts);
    await this.prisma.$transaction(async (tx) => {
      await tx.workSchedule.update({ where: { id }, data: { nameAr: dto.nameAr, shifts: dto.shifts as never } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'WORK_SCHEDULE_UPDATED', entityType: 'STAFF', entityId: id, before: { nameAr: current.nameAr, shifts: current.shifts }, after: { ...dto } });
    });
    const result = dto.shifts ? await this.applyTo(actor, id, dto.shifts, current.staff.map((s) => s.id)) : null;
    return { ...(await this.one(id)), result };
  }

  /** Links the specialists and gives them these hours. */
  async assign(actor: AuthUser, id: string, staffIds: string[], scope?: BranchScope): Promise<WorkScheduleDto & { result: ApplyResultDto }> {
    const current = await this.one(id);
    const staff = await this.prisma.staff.findMany({ where: { id: { in: staffIds } }, select: { id: true, branchId: true } });
    if (staff.length !== new Set(staffIds).size) throw new AppException(ErrorCode.STAFF_NOT_FOUND, HttpStatus.NOT_FOUND);
    for (const s of staff) assertInScope(scope, s.branchId);
    const result = await this.applyTo(actor, id, current.shifts, staffIds);
    return { ...(await this.one(id)), result };
  }

  /** Unlinks a specialist; she keeps her current hours as her own. */
  async unassign(actor: AuthUser, id: string, staffId: string): Promise<WorkScheduleDto> {
    await this.one(id);
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.staff.updateMany({ where: { id: staffId, workScheduleId: id }, data: { workScheduleId: null } });
      if (changed.count === 0) throw new AppException(ErrorCode.STAFF_NOT_FOUND, HttpStatus.NOT_FOUND);
      await this.audit.record(tx, { actorUserId: actor.id, action: 'WORK_SCHEDULE_UNASSIGNED', entityType: 'STAFF', entityId: staffId, after: { workScheduleId: id } });
    });
    return this.one(id);
  }

  /** Deletes the template; linked specialists keep their hours. */
  async remove(actor: AuthUser, id: string): Promise<void> {
    await this.one(id);
    await this.prisma.$transaction(async (tx) => {
      await tx.staff.updateMany({ where: { workScheduleId: id }, data: { workScheduleId: null } });
      await tx.workSchedule.delete({ where: { id } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'WORK_SCHEDULE_DELETED', entityType: 'STAFF', entityId: id });
    });
  }

  private async applyTo(actor: AuthUser, id: string, shifts: WorkShift[], staffIds: string[]): Promise<ApplyResultDto> {
    const result: ApplyResultDto = { applied: [], failed: [] };
    for (const staffId of staffIds) {
      try {
        await this.schedules.setWeekly(actor, staffId, { shifts }, id);
        result.applied.push(staffId);
      } catch (e) {
        if (!(e instanceof AppException)) throw e;
        const body = e.getResponse() as { error?: { code?: string; details?: unknown } };
        result.failed.push({ staffId, code: body.error?.code ?? 'ERROR', details: body.error?.details });
      }
    }
    return result;
  }

  // ───────────── Alerts ─────────────

  async alerts(scope?: BranchScope, now = new Date()): Promise<StaffAlertsDto> {
    const branchFilter = scope && scope !== 'ALL' ? { branchId: { in: [...scope] } } : {};
    const staff = await this.prisma.staff.findMany({
      where: { active: true, ...branchFilter },
      select: { id: true, nameAr: true, userId: true, _count: { select: { weeklyShifts: true, services: true } } },
      orderBy: { nameAr: 'asc' },
    });
    const riyadh = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(d); // YYYY-MM-DD
    const today = riyadh(now);
    const weekEnd = riyadh(new Date(now.getTime() + 7 * 86_400_000));
    const off = await this.prisma.staffTimeOff.findMany({
      where: { staffId: { in: staff.map((s) => s.id) }, cancelledAt: null, startDate: { lte: toDbDate(weekEnd) }, endDate: { gte: toDbDate(today) } },
      select: { staffId: true, startDate: true, endDate: true },
      orderBy: { startDate: 'asc' },
    });
    const name = new Map(staff.map((s) => [s.id, s.nameAr]));
    const pick = (s: (typeof staff)[number]) => ({ id: s.id, nameAr: s.nameAr });
    return {
      noHours: staff.filter((s) => s._count.weeklyShifts === 0).map(pick),
      noServices: staff.filter((s) => s._count.services === 0).map(pick),
      timeOffThisWeek: off.map((o) => ({ id: o.staffId, nameAr: name.get(o.staffId) ?? '', from: fromDbDate(o.startDate), to: fromDbDate(o.endDate) })),
      noAccount: staff.filter((s) => !s.userId).map(pick),
    };
  }
}
