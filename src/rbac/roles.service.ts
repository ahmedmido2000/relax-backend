import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { hashPassword } from '../auth/password-policy.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { Prisma, type RoleAssignment } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type {
  AdminUserDto,
  AdminUsersQueryDto,
  AssignRoleDto,
  CreateAdminUserDto,
  MyPermissionsDto,
  PermissionGroupDto,
  RoleAssignmentDto,
  RoleDto,
  UpdateRoleAssignmentDto,
  UserRolesDto,
} from './dto/rbac.dto.js';
import { loadAdminAccess } from './access-loader.js';
import { PERMISSIONS, ROLES, SYSTEM_ADMIN, type RoleDef } from './permissions.js';

type Tx = Prisma.TransactionClient;

/**
 * W2-F4 role assignments of ADMIN accounts. Every write runs under one advisory lock (all RBAC writes in order), so
 * duplicate assignments and "last full administrator" checks cannot race. Rules:
 * - only ADMIN accounts get roles; BRANCH_MANAGER needs a branch; SYSTEM_ADMIN cannot be branch-limited;
 * - the same role + branch is assigned once (409 ROLE_ALREADY_ASSIGNED);
 * - the last assignment of a user cannot be removed (409 ROLE_LAST_ASSIGNMENT): without any row the account would
 *   become a legacy full administrator, i.e. removing a limited role must never grant more access;
 * - at least one active full administrator (legacy or global SYSTEM_ADMIN) must remain (409 ROLE_LAST_SYSTEM_ADMIN).
 */
@Injectable()
export class RolesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listRoles(): Promise<RoleDto[]> {
    const [roles, links, permissions] = await Promise.all([
      this.prisma.role.findMany({ orderBy: { key: 'asc' } }),
      this.prisma.rolePermission.findMany(),
      this.prisma.permission.findMany({ select: { id: true, key: true } }),
    ]);
    const keyOf = new Map(permissions.map((p) => [p.id, p.key]));
    const order = (key: string) => {
      const i = ROLES.findIndex((r) => r.key === key);
      return i < 0 ? ROLES.length : i;
    };
    return roles
      .sort((a, b) => order(a.key) - order(b.key) || a.key.localeCompare(b.key))
      .map((r) => ({
        id: r.id,
        key: r.key,
        nameAr: r.nameAr,
        system: r.system,
        permissions: links.filter((l) => l.roleId === r.id).map((l) => keyOf.get(l.permissionId)).filter((k): k is string => Boolean(k)).sort(),
      }));
  }

  async listPermissions(): Promise<PermissionGroupDto[]> {
    const rows = await this.prisma.permission.findMany({ orderBy: { key: 'asc' } });
    const catalogOrder = new Map(PERMISSIONS.map((p, i) => [p.key as string, i]));
    const groups = new Map<string, PermissionGroupDto>();
    for (const p of [...rows].sort((a, b) => (catalogOrder.get(a.key) ?? 1e6) - (catalogOrder.get(b.key) ?? 1e6))) {
      const resource = p.key.split(':')[0]!;
      const g = groups.get(resource) ?? { resource, permissions: [] };
      g.permissions.push({ key: p.key, descriptionAr: p.descriptionAr });
      groups.set(resource, g);
    }
    return [...groups.values()];
  }

  async listUserRoles(userId: string): Promise<UserRolesDto> {
    await this.adminUser(this.prisma, userId);
    const rows = await this.prisma.roleAssignment.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return { userId, legacyFullAccess: rows.length === 0, assignments: await this.toDtos(this.prisma, rows) };
  }

  async assign(actor: AuthUser, userId: string, dto: AssignRoleDto): Promise<RoleAssignmentDto> {
    const branchId = dto.branchId ?? null;
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        await lock(tx);
        await this.adminUser(tx, userId);
        const role = await tx.role.findUnique({ where: { id: dto.roleId } });
        if (!role) throw new AppException(ErrorCode.ROLE_NOT_FOUND, HttpStatus.NOT_FOUND);
        await this.checkBranchRule(tx, role.key, branchId);
        const existing = await tx.roleAssignment.findMany({ where: { userId } });
        if (existing.some((r) => r.roleId === role.id && r.branchId === branchId)) throw alreadyAssigned();
        // A legacy (unassigned) admin who gets a limited role stops being a full administrator.
        if (existing.length === 0 && !(role.key === SYSTEM_ADMIN && branchId === null)) {
          await this.assertFullAdminRemains(tx, { userId, after: [{ roleKey: role.key, branchId }] });
        }
        const row = await tx.roleAssignment.create({ data: { userId, roleId: role.id, branchId, assignedByUserId: actor.id } });
        await this.audit.record(tx, {
          actorUserId: actor.id,
          action: 'ROLE_ASSIGNED',
          entityType: 'ROLE_ASSIGNMENT',
          entityId: row.id,
          after: { userId, roleKey: role.key, branchId },
        });
        return row;
      });
      return (await this.toDtos(this.prisma, [created]))[0]!;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw alreadyAssigned();
      throw e;
    }
  }

  async updateBranch(actor: AuthUser, userId: string, assignmentId: string, dto: UpdateRoleAssignmentDto): Promise<RoleAssignmentDto> {
    const branchId = dto.branchId ?? null;
    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        await lock(tx);
        const row = await this.assignmentOf(tx, userId, assignmentId);
        const role = await tx.role.findUniqueOrThrow({ where: { id: row.roleId } });
        await this.checkBranchRule(tx, role.key, branchId);
        if (row.branchId === branchId) return row;
        const others = await tx.roleAssignment.findMany({ where: { userId, roleId: row.roleId } });
        if (others.some((r) => r.id !== row.id && r.branchId === branchId)) throw alreadyAssigned();
        const changed = await tx.roleAssignment.update({ where: { id: row.id }, data: { branchId } });
        await this.audit.record(tx, {
          actorUserId: actor.id,
          action: 'ROLE_UPDATED',
          entityType: 'ROLE_ASSIGNMENT',
          entityId: row.id,
          before: { branchId: row.branchId },
          after: { userId, roleKey: role.key, branchId },
        });
        return changed;
      });
      return (await this.toDtos(this.prisma, [updated]))[0]!;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw alreadyAssigned();
      throw e;
    }
  }

  async remove(actor: AuthUser, userId: string, assignmentId: string): Promise<UserRolesDto> {
    await this.prisma.$transaction(async (tx) => {
      await lock(tx);
      const row = await this.assignmentOf(tx, userId, assignmentId);
      const all = await tx.roleAssignment.findMany({ where: { userId } });
      if (all.length === 1) throw new AppException(ErrorCode.ROLE_LAST_ASSIGNMENT, HttpStatus.CONFLICT);
      const role = await tx.role.findUniqueOrThrow({ where: { id: row.roleId } });
      if (role.key === SYSTEM_ADMIN && row.branchId === null) {
        const roles = await tx.role.findMany({ where: { id: { in: all.map((r) => r.roleId) } }, select: { id: true, key: true } });
        const keyOf = new Map(roles.map((r) => [r.id, r.key]));
        const after = all.filter((r) => r.id !== row.id).map((r) => ({ roleKey: keyOf.get(r.roleId) ?? '', branchId: r.branchId }));
        await this.assertFullAdminRemains(tx, { userId, after });
      }
      await tx.roleAssignment.delete({ where: { id: row.id } });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'ROLE_REMOVED',
        entityType: 'ROLE_ASSIGNMENT',
        entityId: row.id,
        before: { userId, roleKey: role.key, branchId: row.branchId },
      });
    });
    return this.listUserRoles(userId);
  }

  /** ADMIN accounts for the role-assignment picker (no secrets: id, name, email, active, createdAt). */
  async listAdmins(q: AdminUsersQueryDto): Promise<AdminUserDto[]> {
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;
    const term = q.q?.trim();
    const rows = await this.prisma.user.findMany({
      where: {
        role: 'ADMIN',
        ...(term ? { OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }] } : {}),
      },
      select: adminUserSelect,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * limit,
      take: limit,
    });
    return rows.map(toAdminUserDto);
  }

  // ───────────── Team member accounts ─────────────

  /** New ADMIN account with one role; the temporary password is stored as a hash and must be changed at first sign-in. */
  async createAdmin(actor: AuthUser, dto: CreateAdminUserDto): Promise<AdminUserDto> {
    const passwordHash = await hashPassword(dto.temporaryPassword);
    const branchId = dto.branchId ?? null;
    const user = await this.prisma.$transaction(async (tx) => {
      await lock(tx);
      if (await tx.user.count({ where: { email: dto.email } })) throw new AppException(ErrorCode.EMAIL_TAKEN, HttpStatus.CONFLICT);
      const role = await tx.role.findUnique({ where: { id: dto.roleId } });
      if (!role) throw new AppException(ErrorCode.ROLE_NOT_FOUND, HttpStatus.NOT_FOUND);
      await this.checkBranchRule(tx, role.key, branchId);
      const created = await tx.user.create({
        data: { name: dto.name, email: dto.email, role: 'ADMIN', passwordHash, mustChangePassword: true, active: true },
        select: adminUserSelect,
      });
      // Always created with a role, so a new member never becomes a legacy (unassigned) full administrator.
      await tx.roleAssignment.create({ data: { userId: created.id, roleId: role.id, branchId, assignedByUserId: actor.id } });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'ADMIN_ACCOUNT_CREATED',
        entityType: 'USER',
        entityId: created.id,
        after: { email: created.email, roleKey: role.key, branchId, mustChangePassword: true },
      });
      return created;
    });
    return toAdminUserDto(user);
  }

  /** Deactivate (sessions revoked) or reactivate a team member. Not your own account, and never the last full administrator. */
  async setAdminActive(actor: AuthUser, userId: string, active: boolean): Promise<AdminUserDto> {
    if (userId === actor.id) throw new AppException(ErrorCode.ADMIN_SELF_CHANGE, HttpStatus.CONFLICT);
    const user = await this.prisma.$transaction(async (tx) => {
      await lock(tx);
      await this.adminUser(tx, userId);
      const before = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: adminUserSelect });
      if (before.active === active) return before;
      // Deactivating: check as if the account had no full access left (an inactive account never counts).
      if (!active) await this.assertFullAdminRemains(tx, { userId, after: [{ roleKey: '', branchId: '' }] });
      const changed = await tx.user.update({ where: { id: userId }, data: { active, tokenVersion: { increment: 1 } }, select: adminUserSelect });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: active ? 'ADMIN_ACCOUNT_REACTIVATED' : 'ADMIN_ACCOUNT_DEACTIVATED',
        entityType: 'USER',
        entityId: userId,
        before: { active: before.active },
        after: { active },
      });
      return changed;
    });
    return toAdminUserDto(user);
  }

  /** New temporary password for a team member; every session of the account is revoked. Your own: use change-password. */
  async resetAdminPassword(actor: AuthUser, userId: string, temporaryPassword: string): Promise<AdminUserDto> {
    if (userId === actor.id) throw new AppException(ErrorCode.ADMIN_SELF_CHANGE, HttpStatus.CONFLICT);
    const passwordHash = await hashPassword(temporaryPassword);
    const user = await this.prisma.$transaction(async (tx) => {
      await this.adminUser(tx, userId);
      const changed = await tx.user.update({
        where: { id: userId },
        data: { passwordHash, mustChangePassword: true, tokenVersion: { increment: 1 } },
        select: adminUserSelect,
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ADMIN_PASSWORD_RESET', entityType: 'USER', entityId: userId, after: { mustChangePassword: true } });
      return changed;
    });
    return toAdminUserDto(user);
  }

  /**
   * The caller's own access, for any signed-in account (no roles:read needed). Legacy ADMIN (no assignment):
   * roles ["SYSTEM_ADMIN"], permissions ["*"]. STAFF / CLIENT: no admin roles or permissions.
   */
  async myPermissions(user: AuthUser): Promise<MyPermissionsDto> {
    if (user.role !== 'ADMIN') return { userId: user.id, role: user.role, roles: [], permissions: [] };
    const access = await loadAdminAccess(this.prisma, user.id);
    if (access.legacy) return { userId: user.id, role: user.role, roles: [SYSTEM_ADMIN], permissions: ['*'] };
    return {
      userId: user.id,
      role: user.role,
      roles: [...new Set(access.grants.map((g) => g.roleKey))].sort(),
      permissions: [...new Set(access.grants.flatMap((g) => [...g.permissions]))].sort(),
    };
  }

  // ───────────── Internals ─────────────

  private async adminUser(db: Tx, userId: string): Promise<void> {
    const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
    if (!user) throw new AppException(ErrorCode.USER_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (user.role !== 'ADMIN') throw new AppException(ErrorCode.USER_NOT_ADMIN, HttpStatus.CONFLICT);
  }

  private async assignmentOf(db: Tx, userId: string, assignmentId: string): Promise<RoleAssignment> {
    const row = await db.roleAssignment.findUnique({ where: { id: assignmentId } });
    if (!row || row.userId !== userId) throw new AppException(ErrorCode.ROLE_ASSIGNMENT_NOT_FOUND, HttpStatus.NOT_FOUND);
    return row;
  }

  private async checkBranchRule(db: Tx, roleKey: string, branchId: string | null): Promise<void> {
    const rule: RoleDef['branch'] = ROLES.find((r) => r.key === roleKey)?.branch ?? 'optional';
    if (rule === 'required' && branchId === null) throw new AppException(ErrorCode.ROLE_BRANCH_REQUIRED, HttpStatus.BAD_REQUEST);
    if (rule === 'forbidden' && branchId !== null) throw new AppException(ErrorCode.ROLE_BRANCH_NOT_ALLOWED, HttpStatus.BAD_REQUEST);
    if (branchId !== null && !(await db.branch.findUnique({ where: { id: branchId }, select: { id: true } }))) {
      throw new AppException(ErrorCode.BRANCH_NOT_FOUND, HttpStatus.BAD_REQUEST);
    }
  }

  /**
   * At least one active ADMIN must keep full access after the change. Full access = no assignment (legacy) or a
   * global SYSTEM_ADMIN assignment. `after` = the changed user's assignments once the change is applied.
   */
  private async assertFullAdminRemains(db: Tx, change: { userId: string; after: { roleKey: string; branchId: string | null }[] }): Promise<void> {
    const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } });
    const others = admins.map((a) => a.id).filter((id) => id !== change.userId);
    const isFull = (rows: { roleKey: string; branchId: string | null }[]) =>
      rows.length === 0 || rows.some((r) => r.roleKey === SYSTEM_ADMIN && r.branchId === null);
    // An inactive account never counts, so changing it cannot reduce the number of active full administrators.
    if (!admins.some((a) => a.id === change.userId) || isFull(change.after)) return;
    if (others.length > 0) {
      const rows = await db.roleAssignment.findMany({ where: { userId: { in: others } }, select: { userId: true, roleId: true, branchId: true } });
      const roles = await db.role.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.roleId))] } }, select: { id: true, key: true } });
      const keyOf = new Map(roles.map((r) => [r.id, r.key]));
      for (const id of others) {
        if (isFull(rows.filter((r) => r.userId === id).map((r) => ({ roleKey: keyOf.get(r.roleId) ?? '', branchId: r.branchId })))) return;
      }
    }
    throw new AppException(ErrorCode.ROLE_LAST_SYSTEM_ADMIN, HttpStatus.CONFLICT);
  }

  private async toDtos(db: Tx, rows: RoleAssignment[]): Promise<RoleAssignmentDto[]> {
    if (rows.length === 0) return [];
    const [roles, branches] = await Promise.all([
      db.role.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.roleId))] } }, select: { id: true, key: true, nameAr: true } }),
      db.branch.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.branchId).filter((b): b is string => b !== null))] } }, select: { id: true, nameAr: true } }),
    ]);
    const role = new Map(roles.map((r) => [r.id, r]));
    const branch = new Map(branches.map((b) => [b.id, b.nameAr]));
    return rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      roleId: r.roleId,
      roleKey: role.get(r.roleId)?.key ?? '',
      roleNameAr: role.get(r.roleId)?.nameAr ?? '',
      branchId: r.branchId,
      branchNameAr: r.branchId ? branch.get(r.branchId) ?? null : null,
      assignedByUserId: r.assignedByUserId,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}

const adminUserSelect = { id: true, name: true, email: true, active: true, mustChangePassword: true, lastLoginAt: true, createdAt: true } as const;

function toAdminUserDto(u: { id: string; name: string; email: string | null; active: boolean; mustChangePassword: boolean; lastLoginAt: Date | null; createdAt: Date }): AdminUserDto {
  return {
    id: u.id, name: u.name, email: u.email ?? null, role: 'ADMIN', active: u.active, mustChangePassword: u.mustChangePassword,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null, createdAt: u.createdAt.toISOString(),
  };
}

const lock = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('relax:rbac'))`;
const alreadyAssigned = () => new AppException(ErrorCode.ROLE_ALREADY_ASSIGNED, HttpStatus.CONFLICT);
