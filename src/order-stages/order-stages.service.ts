import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { OrderStage } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertInScope, type BranchScope } from '../rbac/access.js';
import type { BookingStageChangeDto, CreateOrderStageDto, OrderStageDto, UpdateOrderStageDto } from './order-stages.dto.js';

const MAX_STAGES = 20;
const notFound = () => new AppException(ErrorCode.ORDER_STAGE_NOT_FOUND, HttpStatus.NOT_FOUND);

/** Dashboard: the team's own order stages (next to the booking status; never change it). */
@Injectable()
export class OrderStagesService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async list(scope?: BranchScope): Promise<OrderStageDto[]> {
    const rows = await this.prisma.orderStage.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
    const branchFilter = scope && scope !== 'ALL' ? { branchId: { in: [...scope] } } : {};
    // At most MAX_STAGES small counts (indexed by stage).
    const counts = await Promise.all(rows.map((r) => this.prisma.booking.count({ where: { stageId: r.id, ...branchFilter } })));
    return rows.map((r, i) => toDto(r, counts[i]!));
  }

  async create(actor: AuthUser, dto: CreateOrderStageDto): Promise<OrderStageDto> {
    return this.prisma.$transaction(async (tx) => {
      if ((await tx.orderStage.count()) >= MAX_STAGES) {
        throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'nameAr', errors: ['tooMany'] }], max: MAX_STAGES });
      }
      const last = await tx.orderStage.findFirst({ orderBy: { sortOrder: 'desc' }, select: { sortOrder: true } });
      if (dto.isStart) await tx.orderStage.updateMany({ where: { isStart: true }, data: { isStart: false } });
      const row = await tx.orderStage.create({ data: { nameAr: dto.nameAr, color: dto.color ?? 'gray', isStart: dto.isStart ?? false, sortOrder: (last?.sortOrder ?? -1) + 1 } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_STAGE_CREATED', entityType: 'ORDER_STAGE', entityId: row.id, after: row });
      return toDto(row, 0);
    });
  }

  async update(actor: AuthUser, id: string, dto: UpdateOrderStageDto): Promise<OrderStageDto> {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.orderStage.findUnique({ where: { id } });
      if (!before) throw notFound();
      if (dto.isStart) await tx.orderStage.updateMany({ where: { isStart: true, id: { not: id } }, data: { isStart: false } });
      const row = await tx.orderStage.update({ where: { id }, data: { nameAr: dto.nameAr, color: dto.color, isStart: dto.isStart } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_STAGE_UPDATED', entityType: 'ORDER_STAGE', entityId: id, before, after: row });
      return toDto(row, await tx.booking.count({ where: { stageId: id } }));
    });
  }

  /** New order: `ids` must be every stage exactly once. */
  async reorder(actor: AuthUser, ids: string[]): Promise<OrderStageDto[]> {
    await this.prisma.$transaction(async (tx) => {
      const all = await tx.orderStage.findMany({ select: { id: true } });
      if (all.length !== ids.length || all.some((s) => !ids.includes(s.id))) {
        throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'ids', errors: ['mismatch'] }] });
      }
      for (const [i, id] of ids.entries()) await tx.orderStage.update({ where: { id }, data: { sortOrder: i } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_STAGES_REORDERED', entityType: 'ORDER_STAGE', entityId: 'all', after: { ids } });
    });
    return this.list();
  }

  /** Deleting a stage leaves its bookings with no stage (their status is untouched). */
  async remove(actor: AuthUser, id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.orderStage.findUnique({ where: { id } });
      if (!before) throw notFound();
      await tx.booking.updateMany({ where: { stageId: id }, data: { stageId: null } });
      await tx.orderStage.delete({ where: { id } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_STAGE_DELETED', entityType: 'ORDER_STAGE', entityId: id, before });
    });
  }

  /** Moves one booking to a stage (or none) and records the change. Any booking status is allowed. */
  async setBookingStage(actor: AuthUser, bookingId: string, stageId: string | null, scope?: BranchScope): Promise<{ stageId: string | null }> {
    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { id: true, branchId: true, stageId: true } });
      if (!booking) throw new AppException(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
      assertInScope(scope, booking.branchId);
      if (booking.stageId === stageId) return { stageId };
      const to = stageId ? await tx.orderStage.findUnique({ where: { id: stageId } }) : null;
      if (stageId && !to) throw notFound();
      const from = booking.stageId ? await tx.orderStage.findUnique({ where: { id: booking.stageId } }) : null;
      await tx.booking.update({ where: { id: bookingId }, data: { stageId } });
      await tx.bookingStageChange.create({
        data: { bookingId, fromStageId: from?.id ?? null, fromNameAr: from?.nameAr ?? null, toStageId: to?.id ?? null, toNameAr: to?.nameAr ?? null, actorUserId: actor.id },
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'BOOKING_STAGE_CHANGED', entityType: 'BOOKING', entityId: bookingId, before: { stageId: from?.id ?? null }, after: { stageId } });
      return { stageId };
    });
  }

  async history(bookingId: string, scope?: BranchScope): Promise<BookingStageChangeDto[]> {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: { branchId: true } });
    if (!booking) throw new AppException(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
    assertInScope(scope, booking.branchId);
    const rows = await this.prisma.bookingStageChange.findMany({ where: { bookingId }, orderBy: { createdAt: 'desc' }, take: 50 });
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.actorUserId))] } }, select: { id: true, name: true } });
    const names = new Map(users.map((u) => [u.id, u.name]));
    return rows.map((r) => ({
      id: r.id, fromNameAr: r.fromNameAr, toNameAr: r.toNameAr, actorUserId: r.actorUserId, actorName: names.get(r.actorUserId) ?? null, createdAt: r.createdAt.toISOString(),
    }));
  }
}

function toDto(r: OrderStage, bookingsCount: number): OrderStageDto {
  return { id: r.id, nameAr: r.nameAr, color: r.color, sortOrder: r.sortOrder, isStart: r.isStart, bookingsCount };
}
