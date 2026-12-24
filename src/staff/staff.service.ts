import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { hashPassword } from '../auth/password-policy.js';
import { AuditService, type Db } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { optionalText, rejectNullFields } from '../common/validation.js';
import type { Prisma } from '../generated/prisma/client.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { activeFutureBookings, staffBookingConflict } from './staff-booking-conflicts.js';
import type {
  CreateStaffAccountDto,
  CreateStaffDto,
  LinkStaffAccountDto,
  ResetStaffPasswordDto,
  SetStaffServicesDto,
  UpdateStaffDto,
} from './dto/staff.dto.js';
import { scopedBranchFilter, type BranchScope } from '../rbac/access.js';

export const staffInclude = {
  branch: { select: { id: true, nameAr: true, active: true } },
  services: {
    orderBy: { assignedAt: 'asc' },
    select: { serviceId: true, service: { select: { id: true, nameAr: true, active: true } } },
  },
  user: { select: { id: true, email: true, active: true, mustChangePassword: true, lastLoginAt: true } },
} satisfies Prisma.StaffInclude;
export type StaffRow = Prisma.StaffGetPayload<{ include: typeof staffInclude }>;

/** Admin view: everything, including private contact details, commission and account state (never secrets). */
export interface StaffAdminDto {
  id: string;
  nameAr: string;
  nameEn: string | null;
  phone: string | null;
  email: string | null;
  specialtyAr: string | null;
  bioAr: string | null;
  specialtyEn: string | null;
  bioEn: string | null;
  branchId: string | null;
  branchName: string | null;
  serviceIds: string[];
  services: { id: string; nameAr: string; active: boolean }[];
  commissionRate: number;
  maxDailyBookings: number | null;
  /** Shared schedule she follows (null = her own hours). */
  workScheduleId: string | null;
  active: boolean;
  deactivatedAt: string | null;
  account: { userId: string; email: string | null; active: boolean; mustChangePassword: boolean; lastLoginAt: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

/** What roles without staff:read may know about the team. */
export interface StaffNameDto { id: string; nameAr: string; branchId: string | null; active: boolean; serviceIds: string[] }

/** The staff member's own view: their profile and read-only commission rate; no account internals. */
export interface StaffSelfDto {
  id: string;
  nameAr: string;
  nameEn: string | null;
  phone: string | null;
  email: string | null;
  specialtyAr: string | null;
  bioAr: string | null;
  specialtyEn: string | null;
  bioEn: string | null;
  branch: { id: string; nameAr: string } | null;
  services: { id: string; nameAr: string }[];
  commissionRate: number;
  active: boolean;
}

export function toStaffAdminDto(s: StaffRow): StaffAdminDto {
  return {
    id: s.id,
    nameAr: s.nameAr,
    nameEn: s.nameEn,
    phone: s.phone,
    email: s.email,
    specialtyAr: s.specialtyAr,
    bioAr: s.bioAr,
    specialtyEn: s.specialtyEn,
    bioEn: s.bioEn,
    branchId: s.branchId,
    branchName: s.branch?.nameAr ?? null,
    serviceIds: s.services.map((x) => x.serviceId),
    services: s.services.map((x) => ({ id: x.service.id, nameAr: x.service.nameAr, active: x.service.active })),
    commissionRate: s.commissionRate.toNumber(),
    maxDailyBookings: s.maxDailyBookings,
    workScheduleId: s.workScheduleId ?? null,
    active: s.active,
    deactivatedAt: s.deactivatedAt?.toISOString() ?? null,
    account: s.user
      ? {
          userId: s.user.id,
          email: s.user.email,
          active: s.user.active,
          mustChangePassword: s.user.mustChangePassword,
          lastLoginAt: s.user.lastLoginAt?.toISOString() ?? null,
        }
      : null,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

export function toStaffSelfDto(s: StaffRow): StaffSelfDto {
  return {
    id: s.id,
    nameAr: s.nameAr,
    nameEn: s.nameEn,
    phone: s.phone,
    email: s.email,
    specialtyAr: s.specialtyAr,
    bioAr: s.bioAr,
    specialtyEn: s.specialtyEn,
    bioEn: s.bioEn,
    branch: s.branch ? { id: s.branch.id, nameAr: s.branch.nameAr } : null,
    services: s.services.filter((x) => x.service.active).map((x) => ({ id: x.service.id, nameAr: x.service.nameAr })),
    commissionRate: s.commissionRate.toNumber(),
    active: s.active,
  };
}

/** Audit snapshot of the editable profile (no account secrets). */
function profileSnapshot(s: StaffRow) {
  return {
    nameAr: s.nameAr,
    nameEn: s.nameEn,
    phone: s.phone,
    email: s.email,
    specialtyAr: s.specialtyAr,
    bioAr: s.bioAr,
    specialtyEn: s.specialtyEn,
    bioEn: s.bioEn,
    branchId: s.branchId,
    commissionRate: s.commissionRate.toNumber(),
    maxDailyBookings: s.maxDailyBookings,
  };
}

/** Locks the staff row for the rest of the transaction (concurrent changes to one staff member run in order). */
export async function lockStaff(db: Db, staffId: string): Promise<StaffRow> {
  const locked = await db.$queryRaw<{ id: string }[]>`SELECT id FROM staff WHERE id = ${staffId} FOR UPDATE`;
  if (locked.length === 0) throw new AppException(ErrorCode.STAFF_NOT_FOUND, HttpStatus.NOT_FOUND);
  return db.staff.findUniqueOrThrow({ where: { id: staffId }, include: staffInclude });
}

/**
 * W2 staff profiles, status, branch, services and login account (ADMIN only). Staff are never deleted. Every change
 * is audited inside its transaction; the affected staff member gets an in-app notification when it concerns them.
 * Booking-dependent checks (branch transfer with future bookings, unassigning a booked service) belong to W4.
 */
@Injectable()
export class StaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /** W2-F4: `scope` limits the list to the caller's branches (staff without a branch are then hidden). */
  async list(q: { branchId?: string; active?: boolean }, scope?: BranchScope): Promise<StaffAdminDto[]> {
    const rows = await this.prisma.staff.findMany({
      where: { branchId: scopedBranchFilter(scope, q.branchId), active: q.active },
      include: staffInclude,
      orderBy: [{ active: 'desc' }, { nameAr: 'asc' }],
    });
    return rows.map(toStaffAdminDto);
  }

  async names(scope?: BranchScope): Promise<StaffNameDto[]> {
    const rows = await this.list({}, scope);
    return rows.map((r) => ({ id: r.id, nameAr: r.nameAr, branchId: r.branchId, active: r.active, serviceIds: r.serviceIds }));
  }

  /** W2-F4: the staff member's branch (null = none), or undefined when the staff member does not exist. */
  async branchIdOf(id: string): Promise<string | null | undefined> {
    const row = await this.prisma.staff.findUnique({ where: { id }, select: { branchId: true } });
    return row ? row.branchId : undefined;
  }

  async get(id: string): Promise<StaffAdminDto> {
    const row = await this.prisma.staff.findUnique({ where: { id }, include: staffInclude });
    if (!row) throw new AppException(ErrorCode.STAFF_NOT_FOUND, HttpStatus.NOT_FOUND);
    return toStaffAdminDto(row);
  }

  async create(actor: AuthUser, dto: CreateStaffDto): Promise<StaffAdminDto> {
    const created = await this.prisma.$transaction(async (tx) => {
      if (dto.branchId) await this.assertActiveBranch(tx, dto.branchId);
      const serviceIds = dto.serviceIds ?? [];
      await this.assertServicesExist(tx, serviceIds);
      const row = await tx.staff.create({
        data: {
          nameAr: dto.nameAr,
          nameEn: optionalText(dto.nameEn) ?? null,
          phone: optionalText(dto.phone) ?? null,
          email: optionalText(dto.email) ?? null,
          specialtyAr: optionalText(dto.specialtyAr) ?? null,
          bioAr: optionalText(dto.bioAr) ?? null,
          specialtyEn: optionalText(dto.specialtyEn) ?? null,
          bioEn: optionalText(dto.bioEn) ?? null,
          branchId: dto.branchId ?? null,
          commissionRate: dto.commissionRate ?? undefined,
          maxDailyBookings: dto.maxDailyBookings ?? null,
          services: { create: serviceIds.map((serviceId) => ({ serviceId })) },
        },
        include: staffInclude,
      });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_CREATED',
        entityType: 'STAFF',
        entityId: row.id,
        after: { ...profileSnapshot(row), serviceIds },
      });
      return row;
    });
    return toStaffAdminDto(created);
  }

  async update(actor: AuthUser, id: string, dto: UpdateStaffDto): Promise<StaffAdminDto> {
    rejectNullFields(dto, ['nameAr', 'commissionRate', 'serviceIds']);
    if (dto.serviceIds !== undefined) {
      // Services have their own endpoint (full replacement, audited separately).
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, {
        fields: [{ field: 'serviceIds', errors: ['useServicesEndpoint'] }],
      });
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await lockStaff(tx, id);
      if (dto.branchId) await this.assertActiveBranch(tx, dto.branchId);
      const row = await tx.staff.update({
        where: { id },
        data: {
          nameAr: dto.nameAr,
          nameEn: optionalText(dto.nameEn),
          phone: optionalText(dto.phone),
          email: optionalText(dto.email),
          specialtyAr: optionalText(dto.specialtyAr),
          bioAr: optionalText(dto.bioAr),
          specialtyEn: optionalText(dto.specialtyEn),
          bioEn: optionalText(dto.bioEn),
          branchId: dto.branchId === undefined ? undefined : dto.branchId,
          commissionRate: dto.commissionRate,
          maxDailyBookings: dto.maxDailyBookings,
        },
        include: staffInclude,
      });
      const before = profileSnapshot(existing);
      const after = profileSnapshot(row);
      const changed = (Object.keys(after) as (keyof typeof after)[]).filter((k) => before[k] !== after[k]);
      if (changed.length === 0) return row;
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_UPDATED',
        entityType: 'STAFF',
        entityId: id,
        before: Object.fromEntries(changed.map((k) => [k, before[k]])),
        after: Object.fromEntries(changed.map((k) => [k, after[k]])),
      });
      if (changed.includes('branchId')) {
        await this.notifications.notify(tx, row.userId, {
          type: 'STAFF_BRANCH_CHANGED',
          titleAr: 'تغيير الفرع',
          bodyAr: row.branch ? `تم نقلك إلى فرع ${row.branch.nameAr}.` : 'تم إلغاء إسناد الفرع لك مؤقتاً.',
          data: { staffId: id, fromBranchId: existing.branchId, toBranchId: row.branchId },
        });
      }
      if (changed.includes('commissionRate')) {
        await this.notifications.notify(tx, row.userId, {
          type: 'STAFF_COMMISSION_CHANGED',
          titleAr: 'تحديث نسبة العمولة',
          bodyAr: `أصبحت نسبة عمولتك ${row.commissionRate.toNumber()}٪.`,
          data: { staffId: id, commissionRate: row.commissionRate.toNumber() },
        });
      }
      const profileFields = changed.filter((k) => k !== 'branchId' && k !== 'commissionRate');
      if (profileFields.length > 0) {
        await this.notifications.notify(tx, row.userId, {
          type: 'STAFF_PROFILE_UPDATED',
          titleAr: 'تحديث بياناتك',
          bodyAr: 'قامت الإدارة بتحديث بيانات ملفك الشخصي.',
          data: { staffId: id, fields: profileFields },
        });
      }
      return row;
    });
    return toStaffAdminDto(updated);
  }

  /** Deactivate: the profile stays (history), and a linked account loses access immediately (guard re-check). */
  async deactivate(actor: AuthUser, id: string): Promise<StaffAdminDto> {
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await lockStaff(tx, id);
      if (!existing.active) return existing;
      // Batch 3c: never strand active future bookings (reassign or cancel them first). Checked under the staff lock.
      const stranded = await activeFutureBookings(tx, id, new Date());
      if (stranded.length > 0) throw staffBookingConflict(stranded);
      // Disabling the account also revokes its sessions (tokenVersion + 1), so they stay dead after a reactivation.
      if (existing.userId) {
        await tx.user.update({ where: { id: existing.userId }, data: { active: false, tokenVersion: { increment: 1 } } });
      }
      const r = await tx.staff.update({ where: { id }, data: { active: false, deactivatedAt: new Date() }, include: staffInclude });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_DEACTIVATED',
        entityType: 'STAFF',
        entityId: id,
        before: { active: true },
        after: { active: false, accountDisabled: Boolean(existing.userId) },
      });
      return r;
    });
    return toStaffAdminDto(row);
  }

  /** Reactivate: the profile and, if still linked, its account become active again. */
  async reactivate(actor: AuthUser, id: string): Promise<StaffAdminDto> {
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await lockStaff(tx, id);
      if (existing.active) return existing;
      // Bumped again so no token from before this reactivation can be valid (defence in depth; deactivation already bumped).
      if (existing.userId) {
        await tx.user.update({ where: { id: existing.userId }, data: { active: true, tokenVersion: { increment: 1 } } });
      }
      const r = await tx.staff.update({ where: { id }, data: { active: true, deactivatedAt: null }, include: staffInclude });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_REACTIVATED',
        entityType: 'STAFF',
        entityId: id,
        before: { active: false },
        after: { active: true, accountEnabled: Boolean(existing.userId) },
      });
      await this.notifications.notify(tx, r.userId, {
        type: 'STAFF_REACTIVATED',
        titleAr: 'إعادة تفعيل حسابك',
        bodyAr: 'تمت إعادة تفعيل ملفك في ليتس ريلاكس.',
        data: { staffId: id },
      });
      return r;
    });
    return toStaffAdminDto(row);
  }

  /** Full replacement of the services this staff member performs. Kept rows keep their assignment date. */
  async setServices(actor: AuthUser, id: string, dto: SetStaffServicesDto): Promise<StaffAdminDto> {
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await lockStaff(tx, id);
      await this.assertServicesExist(tx, dto.serviceIds);
      const before = existing.services.map((s) => s.serviceId);
      const added = dto.serviceIds.filter((s) => !before.includes(s));
      const removed = before.filter((s) => !dto.serviceIds.includes(s));
      if (added.length === 0 && removed.length === 0) return existing;
      if (removed.length > 0) await tx.staffService.deleteMany({ where: { staffId: id, serviceId: { in: removed } } });
      if (added.length > 0) await tx.staffService.createMany({ data: added.map((serviceId) => ({ staffId: id, serviceId })) });
      const r = await tx.staff.findUniqueOrThrow({ where: { id }, include: staffInclude });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_SERVICES_SET',
        entityType: 'STAFF',
        entityId: id,
        before: { serviceIds: before },
        after: { serviceIds: dto.serviceIds, added, removed },
      });
      await this.notifications.notify(tx, r.userId, {
        type: 'STAFF_SERVICES_CHANGED',
        titleAr: 'تحديث الخدمات المسندة',
        bodyAr: 'قامت الإدارة بتحديث قائمة الخدمات التي تقدمها.',
        data: { staffId: id, added, removed },
      });
      return r;
    });
    return toStaffAdminDto(row);
  }

  // ───────────── Login account ─────────────

  /** New STAFF account with a temporary password (stored as a hash only); must be changed at first login. */
  async createAccount(actor: AuthUser, id: string, dto: CreateStaffAccountDto): Promise<StaffAdminDto> {
    const passwordHash = await hashPassword(dto.temporaryPassword);
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await lockStaff(tx, id);
      if (!existing.active) throw new AppException(ErrorCode.STAFF_INACTIVE, HttpStatus.CONFLICT);
      if (existing.userId) throw new AppException(ErrorCode.STAFF_ACCOUNT_ALREADY_LINKED, HttpStatus.CONFLICT);
      if (await tx.user.count({ where: { email: dto.email } })) throw new AppException(ErrorCode.EMAIL_TAKEN, HttpStatus.CONFLICT);
      const user = await tx.user.create({
        data: { name: existing.nameAr, email: dto.email, role: 'STAFF', passwordHash, mustChangePassword: true, active: true },
      });
      const r = await tx.staff.update({ where: { id }, data: { userId: user.id }, include: staffInclude });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_ACCOUNT_CREATED',
        entityType: 'STAFF',
        entityId: id,
        after: { userId: user.id, email: user.email, mustChangePassword: true },
      });
      await this.notifications.notify(tx, user.id, {
        type: 'STAFF_ACCOUNT_CREATED',
        titleAr: 'مرحباً بك في ليتس ريلاكس',
        bodyAr: 'تم إنشاء حسابك. يرجى تغيير كلمة المرور المؤقتة عند أول دخول.',
        data: { staffId: id },
      });
      return r;
    });
    return toStaffAdminDto(row);
  }

  /** Link an existing STAFF account that is not linked to another profile. Its active state follows the profile. */
  async linkAccount(actor: AuthUser, id: string, dto: LinkStaffAccountDto): Promise<StaffAdminDto> {
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await lockStaff(tx, id);
      if (existing.userId) throw new AppException(ErrorCode.STAFF_ACCOUNT_ALREADY_LINKED, HttpStatus.CONFLICT);
      const user = await tx.user.findUnique({ where: { id: dto.userId }, include: { staff: { select: { id: true } } } });
      if (!user) throw new AppException(ErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
      if (user.role !== 'STAFF') throw new AppException(ErrorCode.USER_NOT_STAFF_ROLE, HttpStatus.CONFLICT);
      if (user.staff) throw new AppException(ErrorCode.USER_ALREADY_LINKED, HttpStatus.CONFLICT);
      // Always bump: a token issued before this (re)link, e.g. before an earlier unlink, must never become valid again.
      await tx.user.update({ where: { id: user.id }, data: { active: existing.active, tokenVersion: { increment: 1 } } });
      const r = await tx.staff.update({ where: { id }, data: { userId: user.id }, include: staffInclude });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_ACCOUNT_LINKED',
        entityType: 'STAFF',
        entityId: id,
        after: { userId: user.id, email: user.email, accountActive: existing.active },
      });
      await this.notifications.notify(tx, user.id, {
        type: 'STAFF_ACCOUNT_LINKED',
        titleAr: 'ربط حسابك',
        bodyAr: 'تم ربط حسابك بملفك في ليتس ريلاكس.',
        data: { staffId: id },
      });
      return r;
    });
    return toStaffAdminDto(row);
  }

  /** Unlink: the account is disabled at once (it has no profile any more); the profile and account both remain. */
  async unlinkAccount(actor: AuthUser, id: string): Promise<StaffAdminDto> {
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await lockStaff(tx, id);
      if (!existing.userId) throw new AppException(ErrorCode.STAFF_ACCOUNT_NOT_LINKED, HttpStatus.CONFLICT);
      const userId = existing.userId;
      const r = await tx.staff.update({ where: { id }, data: { userId: null }, include: staffInclude });
      await tx.user.update({ where: { id: userId }, data: { active: false, tokenVersion: { increment: 1 } } });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_ACCOUNT_UNLINKED',
        entityType: 'STAFF',
        entityId: id,
        before: { userId },
        after: { userId: null, accountDisabled: true },
      });
      return r;
    });
    return toStaffAdminDto(row);
  }

  /** New temporary password for the linked account; must be changed at next login. */
  async resetPassword(actor: AuthUser, id: string, dto: ResetStaffPasswordDto): Promise<StaffAdminDto> {
    const passwordHash = await hashPassword(dto.temporaryPassword);
    const row = await this.prisma.$transaction(async (tx) => {
      const existing = await lockStaff(tx, id);
      if (!existing.userId) throw new AppException(ErrorCode.STAFF_ACCOUNT_NOT_LINKED, HttpStatus.CONFLICT);
      // Same update revokes every session of the account (tokenVersion + 1).
      await tx.user.update({
        where: { id: existing.userId },
        data: { passwordHash, mustChangePassword: true, tokenVersion: { increment: 1 } },
      });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_PASSWORD_RESET',
        entityType: 'STAFF',
        entityId: id,
        after: { userId: existing.userId, mustChangePassword: true },
      });
      await this.notifications.notify(tx, existing.userId, {
        type: 'STAFF_PASSWORD_RESET',
        titleAr: 'إعادة تعيين كلمة المرور',
        bodyAr: 'أصدرت الإدارة كلمة مرور مؤقتة جديدة. يرجى تغييرها عند الدخول.',
        data: { staffId: id },
      });
      return tx.staff.findUniqueOrThrow({ where: { id }, include: staffInclude });
    });
    return toStaffAdminDto(row);
  }

  // ───────────── Self service ─────────────

  /** The caller's own active staff profile (STAFF role). */
  async getOwn(userId: string): Promise<StaffSelfDto> {
    return toStaffSelfDto(await this.ownRow(userId));
  }

  async ownRow(userId: string): Promise<StaffRow> {
    const row = await this.prisma.staff.findUnique({ where: { userId }, include: staffInclude });
    if (!row || !row.active) throw new AppException(ErrorCode.STAFF_PROFILE_NOT_FOUND, HttpStatus.FORBIDDEN);
    return row;
  }

  // ───────────── Helpers ─────────────

  private async assertActiveBranch(db: Db, branchId: string): Promise<void> {
    const b = await db.branch.findUnique({ where: { id: branchId }, select: { active: true } });
    if (!b) throw new AppException(ErrorCode.BRANCH_NOT_FOUND, HttpStatus.BAD_REQUEST);
    if (!b.active) throw new AppException(ErrorCode.BRANCH_INACTIVE, HttpStatus.BAD_REQUEST);
  }

  private async assertServicesExist(db: Db, serviceIds: string[]): Promise<void> {
    if (serviceIds.length === 0) return;
    const found = await db.service.findMany({ where: { id: { in: serviceIds } }, select: { id: true } });
    const missing = serviceIds.filter((s) => !found.some((f) => f.id === s));
    if (missing.length > 0) {
      throw new AppException(ErrorCode.SERVICE_NOT_FOUND, HttpStatus.BAD_REQUEST, { missingServiceIds: missing });
    }
  }
}

