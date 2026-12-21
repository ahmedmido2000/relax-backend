import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { Prisma, type DeliveryZone } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { cleanRing, pointInRing, type Ring } from './zone-geometry.js';

export interface DeliveryZoneDto { id: string; nameAr: string; branchId: string; fee: number; polygon: Ring; active: boolean }
export interface ZoneInput { nameAr?: string; branchId?: string; fee?: number; polygon?: unknown; active?: boolean }
type Db = PrismaService | Prisma.TransactionClient;

/** The fee of the first active zone of the branch containing the point (oldest zone first), or null. */
export async function zoneFeeFor(db: Db, branchId: string, lat: number | null | undefined, lng: number | null | undefined): Promise<Prisma.Decimal | null> {
  if (lat == null || lng == null) return null;
  const zones = await db.deliveryZone.findMany({ where: { branchId, active: true }, orderBy: { createdAt: 'asc' } });
  for (const z of zones) {
    const ring = cleanRing(z.polygon);
    if (ring && pointInRing(lng, lat, ring)) return z.fee;
  }
  return null;
}

@Injectable()
export class DeliveryZonesService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly config: ConfigService) {}

  /** Map settings for the dashboard: provider and the browser key (a public, referrer-restricted key by design). */
  mapConfig(): { provider: string | null; apiKey: string | null } {
    const provider = this.config.get<string>('MAPS_PROVIDER')?.trim() || null;
    const apiKey = this.config.get<string>('MAPS_API_KEY')?.trim() || null;
    return { provider: provider && apiKey ? provider : null, apiKey: provider && apiKey ? apiKey : null };
  }

  private dto(z: DeliveryZone): DeliveryZoneDto {
    return { id: z.id, nameAr: z.nameAr, branchId: z.branchId, fee: moneyToApi(z.fee), polygon: cleanRing(z.polygon) ?? [], active: z.active };
  }

  async list(): Promise<DeliveryZoneDto[]> {
    return (await this.prisma.deliveryZone.findMany({ orderBy: { createdAt: 'asc' } })).map((z) => this.dto(z));
  }

  private shape(polygon: unknown): Ring {
    const ring = cleanRing(polygon);
    if (!ring) throw new AppException(ErrorCode.DELIVERY_ZONE_INVALID_SHAPE, HttpStatus.BAD_REQUEST);
    return ring;
  }

  async create(actor: AuthUser, input: Required<Pick<ZoneInput, 'nameAr' | 'branchId' | 'fee' | 'polygon'>> & ZoneInput): Promise<DeliveryZoneDto> {
    const polygon = this.shape(input.polygon);
    if (!(await this.prisma.branch.count({ where: { id: input.branchId } }))) throw new AppException(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    return this.prisma.$transaction(async (tx) => {
      const z = await tx.deliveryZone.create({ data: { nameAr: input.nameAr.trim(), branchId: input.branchId, fee: moneyFromApi(input.fee), polygon, active: input.active ?? true } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'DELIVERY_ZONE_CREATED', entityType: 'DELIVERY_ZONE', entityId: z.id, after: { nameAr: z.nameAr, fee: input.fee, points: polygon.length } });
      return this.dto(z);
    });
  }

  async update(actor: AuthUser, id: string, input: ZoneInput): Promise<DeliveryZoneDto> {
    const data: Prisma.DeliveryZoneUpdateInput = {
      ...(input.nameAr !== undefined ? { nameAr: input.nameAr.trim() } : {}),
      ...(input.fee !== undefined ? { fee: moneyFromApi(input.fee) } : {}),
      ...(input.polygon !== undefined ? { polygon: this.shape(input.polygon) } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...(input.branchId !== undefined ? { branch: { connect: { id: input.branchId } } } : {}),
    };
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.deliveryZone.count({ where: { id } }))) throw new AppException(ErrorCode.DELIVERY_ZONE_NOT_FOUND, HttpStatus.NOT_FOUND);
      const z = await tx.deliveryZone.update({ where: { id }, data });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'DELIVERY_ZONE_UPDATED', entityType: 'DELIVERY_ZONE', entityId: id, after: { changed: Object.keys(input) } });
      return this.dto(z);
    });
  }

  async remove(actor: AuthUser, id: string): Promise<{ ok: true }> {
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.deliveryZone.deleteMany({ where: { id } });
      if (!n.count) throw new AppException(ErrorCode.DELIVERY_ZONE_NOT_FOUND, HttpStatus.NOT_FOUND);
      await this.audit.record(tx, { actorUserId: actor.id, action: 'DELIVERY_ZONE_DELETED', entityType: 'DELIVERY_ZONE', entityId: id });
    });
    return { ok: true };
  }

  /** Which zone and fee a point gets for a branch (dashboard check tool). */
  async check(branchId: string, lat: number, lng: number) {
    const fee = await zoneFeeFor(this.prisma, branchId, lat, lng);
    return { inZone: fee !== null, fee: fee === null ? null : moneyToApi(fee) };
  }
}
