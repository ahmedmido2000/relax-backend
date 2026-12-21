import { HttpStatus, Injectable } from '@nestjs/common';
import argon2 from 'argon2';
import { AuditService } from '../audit/audit.service.js';
import { toAuthUser } from '../auth/auth.service.js';
import type { AuthUserDto } from '../auth/dto/auth-user.dto.js';
import { ACTIVE_BOOKING_STATUSES } from '../bookings/booking-rules.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { walletBalance } from '../wallet/ledgers.js';
import {
  normalizeSaudiMobile,
  type AddFavoriteDto,
  type AddressDto,
  type CreateAddressDto,
  type FavoriteDto,
  type UpdateAddressDto,
  type UpdateProfileDto,
} from './dto/account.dto.js';

/** A customer keeps at most this many saved addresses. */
export const MAX_ADDRESSES = 10;

type AddressRow = Prisma.CustomerAddressGetPayload<object>;

/**
 * Site: the customer's own account data — profile, account deletion, saved addresses and favourites.
 * Every query is scoped to the caller (another customer's ids answer 404, never 403).
 */
@Injectable()
export class AccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ---------- Profile ----------

  async updateProfile(userId: string, dto: UpdateProfileDto): Promise<AuthUserDto> {
    const phone = dto.phone === undefined ? undefined : dto.phone === null ? null : normalizeSaudiMobile(dto.phone);
    if (phone) {
      const taken = await this.prisma.user.count({ where: { phone, id: { not: userId } } });
      if (taken) throw new AppException(ErrorCode.PHONE_TAKEN, HttpStatus.CONFLICT);
    }
    const current = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, phone: true, emailVerifiedAt: true } });
    // An email can be added to an account that has none (mobile sign-up); changing an existing one is not offered here.
    const email = dto.email && !current.email ? dto.email.toLowerCase() : undefined;
    if (email && (await this.prisma.user.count({ where: { email } }))) throw new AppException(ErrorCode.EMAIL_TAKEN, HttpStatus.CONFLICT);
    // A new mobile is not verified yet, unless the account would then have nothing verified (it signed in by mobile).
    const phoneVerifiedReset = phone !== undefined && phone !== current.phone && current.emailVerifiedAt ? { phoneVerifiedAt: null } : {};
    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.user.update({ where: { id: userId }, data: { name: dto.name, phone, marketingOptOut: dto.marketingOptOut, ...(email ? { email } : {}), ...phoneVerifiedReset } });
        await this.audit.record(tx, {
          actorUserId: userId, action: 'CUSTOMER_PROFILE_UPDATED', entityType: 'USER', entityId: userId,
          after: { nameChanged: dto.name !== undefined, phoneChanged: dto.phone !== undefined, emailAdded: Boolean(email), ...(dto.marketingOptOut !== undefined ? { marketingOptOut: dto.marketingOptOut } : {}) },
        });
        return updated;
      });
      return toAuthUser(user);
    } catch (err) {
      if ((err as { code?: string; meta?: { target?: unknown } }).code === 'P2002') {
        throw new AppException(String((err as { meta?: { target?: unknown } }).meta?.target ?? '').includes('email') ? ErrorCode.EMAIL_TAKEN : ErrorCode.PHONE_TAKEN, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  /**
   * Deletes the customer's account: personal data is cleared and the account can no longer sign in, while bookings,
   * payments and invoices stay for the business's records (anonymised). Refused while the customer still has
   * upcoming active bookings, an unpaid balance on a past booking, or wallet credit (so no money is lost silently).
   */
  async deleteAccount(userId: string, password: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user?.passwordHash || !(await argon2.verify(user.passwordHash, password).catch(() => false))) {
      throw new AppException(ErrorCode.AUTH_CURRENT_PASSWORD_INVALID, HttpStatus.BAD_REQUEST);
    }
    const now = new Date();
    const active = await this.prisma.booking.count({
      where: { customerId: userId, status: { in: [...ACTIVE_BOOKING_STATUSES] }, endsAt: { gte: now } },
    });
    if (active) throw new AppException(ErrorCode.ACCOUNT_HAS_ACTIVE_BOOKINGS, HttpStatus.CONFLICT, { count: active });
    const unpaid = await this.prisma.booking.count({
      where: { customerId: userId, status: 'COMPLETED', paymentStatus: { not: 'PAID' } },
    });
    const wallet = await walletBalance(this.prisma as never, userId);
    if (unpaid || wallet.greaterThan(0)) {
      throw new AppException(ErrorCode.ACCOUNT_HAS_OPEN_BALANCE, HttpStatus.CONFLICT, { unpaidBookings: unpaid, walletBalance: moneyToApi(wallet) });
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.customerAddress.deleteMany({ where: { customerId: userId } });
      await tx.customerFavorite.deleteMany({ where: { customerId: userId } });
      await tx.authToken.deleteMany({ where: { userId } });
      await tx.user.update({
        where: { id: userId },
        data: {
          name: 'حساب محذوف', email: null, phone: null, passwordHash: null, active: false,
          tokenVersion: { increment: 1 }, deletedAt: now,
        },
      });
      await this.audit.record(tx, { actorUserId: userId, action: 'CUSTOMER_ACCOUNT_DELETED', entityType: 'USER', entityId: userId });
    });
  }

  // ---------- Addresses ----------

  async listAddresses(userId: string): Promise<AddressDto[]> {
    const rows = await this.prisma.customerAddress.findMany({
      where: { customerId: userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
    return this.toAddressDtos(rows);
  }

  async createAddress(userId: string, dto: CreateAddressDto): Promise<AddressDto> {
    await this.assertPlace(dto.cityId, dto.neighborhoodId ?? null);
    const row = await this.prisma.$transaction(async (tx) => {
      const count = await tx.customerAddress.count({ where: { customerId: userId } });
      if (count >= MAX_ADDRESSES) throw new AppException(ErrorCode.ADDRESS_LIMIT_REACHED, HttpStatus.CONFLICT, { max: MAX_ADDRESSES });
      // The first address is the default automatically.
      const isDefault = dto.isDefault === true || count === 0;
      if (isDefault) await tx.customerAddress.updateMany({ where: { customerId: userId }, data: { isDefault: false } });
      return tx.customerAddress.create({
        data: {
          customerId: userId, labelAr: dto.labelAr, cityId: dto.cityId, neighborhoodId: dto.neighborhoodId ?? null,
          details: dto.details, mapUrl: dto.mapUrl ?? null,
          latitude: dto.latitude == null ? null : new Prisma.Decimal(dto.latitude),
          longitude: dto.longitude == null ? null : new Prisma.Decimal(dto.longitude),
          isDefault,
        },
      });
    });
    return (await this.toAddressDtos([row]))[0]!;
  }

  async updateAddress(userId: string, id: string, dto: UpdateAddressDto): Promise<AddressDto> {
    const existing = await this.ownAddress(userId, id);
    if (dto.cityId !== undefined || dto.neighborhoodId !== undefined) {
      // A new city without a neighborhood clears the old neighborhood (it belonged to the old city).
      const cityId = dto.cityId ?? existing.cityId;
      const neighborhoodId = dto.neighborhoodId !== undefined ? dto.neighborhoodId : dto.cityId && dto.cityId !== existing.cityId ? null : existing.neighborhoodId;
      await this.assertPlace(cityId, neighborhoodId);
      dto.neighborhoodId = neighborhoodId;
    }
    const row = await this.prisma.$transaction(async (tx) => {
      if (dto.isDefault === true) await tx.customerAddress.updateMany({ where: { customerId: userId, id: { not: id } }, data: { isDefault: false } });
      return tx.customerAddress.update({
        where: { id },
        data: {
          labelAr: dto.labelAr, cityId: dto.cityId, neighborhoodId: dto.neighborhoodId, details: dto.details, mapUrl: dto.mapUrl,
          latitude: dto.latitude === undefined ? undefined : dto.latitude === null ? null : new Prisma.Decimal(dto.latitude),
          longitude: dto.longitude === undefined ? undefined : dto.longitude === null ? null : new Prisma.Decimal(dto.longitude),
          // Unsetting the only default is ignored: there is always one default while addresses exist.
          isDefault: dto.isDefault === true ? true : undefined,
        },
      });
    });
    return (await this.toAddressDtos([row]))[0]!;
  }

  async deleteAddress(userId: string, id: string): Promise<void> {
    const existing = await this.ownAddress(userId, id);
    await this.prisma.$transaction(async (tx) => {
      await tx.customerAddress.delete({ where: { id } });
      if (existing.isDefault) {
        const next = await tx.customerAddress.findFirst({ where: { customerId: userId }, orderBy: { createdAt: 'asc' } });
        if (next) await tx.customerAddress.update({ where: { id: next.id }, data: { isDefault: true } });
      }
    });
  }

  /** Used by bookings: the caller's address with its city/neighborhood names, or 404 ADDRESS_NOT_FOUND. */
  async addressSnapshot(userId: string, id: string): Promise<{ id: string; snapshot: AddressDto }> {
    const row = await this.ownAddress(userId, id);
    return { id: row.id, snapshot: (await this.toAddressDtos([row]))[0]! };
  }

  private async ownAddress(userId: string, id: string): Promise<AddressRow> {
    const row = await this.prisma.customerAddress.findFirst({ where: { id, customerId: userId } });
    if (!row) throw new AppException(ErrorCode.ADDRESS_NOT_FOUND, HttpStatus.NOT_FOUND);
    return row;
  }

  /** City must be active; the neighborhood, when given, must belong to it and be active. */
  private async assertPlace(cityId: string, neighborhoodId: string | null): Promise<void> {
    const city = await this.prisma.city.findUnique({ where: { id: cityId }, select: { active: true } });
    if (!city?.active) throw new AppException(ErrorCode.CITY_NOT_FOUND, HttpStatus.BAD_REQUEST);
    if (neighborhoodId) {
      const n = await this.prisma.neighborhood.findUnique({ where: { id: neighborhoodId } });
      if (!n || n.cityId !== cityId || n.active === false) throw new AppException(ErrorCode.NEIGHBORHOOD_NOT_FOUND, HttpStatus.BAD_REQUEST);
    }
  }

  private async toAddressDtos(rows: AddressRow[]): Promise<AddressDto[]> {
    const cityIds = [...new Set(rows.map((r) => r.cityId))];
    const nIds = [...new Set(rows.map((r) => r.neighborhoodId).filter((x): x is string => !!x))];
    const [cities, ns] = await Promise.all([
      this.prisma.city.findMany({ where: { id: { in: cityIds } }, select: { id: true, nameAr: true } }),
      this.prisma.neighborhood.findMany({ where: { id: { in: nIds } }, select: { id: true, nameAr: true } }),
    ]);
    const cityName = new Map(cities.map((c) => [c.id, c.nameAr]));
    const nName = new Map(ns.map((n) => [n.id, n.nameAr]));
    return rows.map((r) => ({
      id: r.id, labelAr: r.labelAr, cityId: r.cityId, cityNameAr: cityName.get(r.cityId) ?? '',
      neighborhoodId: r.neighborhoodId, neighborhoodNameAr: r.neighborhoodId ? (nName.get(r.neighborhoodId) ?? null) : null,
      details: r.details, mapUrl: r.mapUrl,
      latitude: r.latitude === null ? null : r.latitude.toNumber(),
      longitude: r.longitude === null ? null : r.longitude.toNumber(),
      isDefault: r.isDefault, createdAt: r.createdAt.toISOString(),
    }));
  }

  // ---------- Favourites ----------

  async listFavorites(userId: string): Promise<FavoriteDto[]> {
    const rows = await this.prisma.customerFavorite.findMany({ where: { customerId: userId }, orderBy: { createdAt: 'desc' } });
    const serviceIds = rows.map((r) => r.serviceId).filter((x): x is string => !!x);
    const packageIds = rows.map((r) => r.packageId).filter((x): x is string => !!x);
    const [services, packages] = await Promise.all([
      this.prisma.service.findMany({ where: { id: { in: serviceIds } }, include: { category: { select: { active: true } } } }),
      this.prisma.servicePackage.findMany({ where: { id: { in: packageIds } } }),
    ]);
    const sMap = new Map(services.map((s) => [s.id, s]));
    const pMap = new Map(packages.map((p) => [p.id, p]));
    const out: FavoriteDto[] = [];
    for (const r of rows) {
      if (r.serviceId) {
        const s = sMap.get(r.serviceId);
        if (!s) continue;
        out.push({ id: r.id, kind: 'SERVICE', itemId: s.id, slug: s.slug, nameAr: s.nameAr, price: moneyToApi(s.price), imageUrl: s.imageUrl,
          available: s.active && s.category.active, createdAt: r.createdAt.toISOString() });
      } else if (r.packageId) {
        const p = pMap.get(r.packageId);
        if (!p) continue;
        out.push({ id: r.id, kind: 'PACKAGE', itemId: p.id, slug: p.slug, nameAr: p.nameAr, price: moneyToApi(p.price), imageUrl: p.imageUrl,
          available: p.active, createdAt: r.createdAt.toISOString() });
      }
    }
    return out;
  }

  /** Idempotent: adding an existing favourite returns the current list unchanged. Only visible items can be added. */
  async addFavorite(userId: string, dto: AddFavoriteDto): Promise<FavoriteDto[]> {
    if (dto.kind === 'SERVICE') {
      const ok = await this.prisma.service.count({ where: { id: dto.itemId, active: true, category: { active: true } } });
      if (!ok) throw new AppException(ErrorCode.FAVORITE_ITEM_NOT_FOUND, HttpStatus.NOT_FOUND);
      await this.prisma.customerFavorite.upsert({
        where: { customerId_serviceId: { customerId: userId, serviceId: dto.itemId } },
        create: { customerId: userId, serviceId: dto.itemId }, update: {},
      });
    } else {
      const ok = await this.prisma.servicePackage.count({ where: { id: dto.itemId, active: true } });
      if (!ok) throw new AppException(ErrorCode.FAVORITE_ITEM_NOT_FOUND, HttpStatus.NOT_FOUND);
      await this.prisma.customerFavorite.upsert({
        where: { customerId_packageId: { customerId: userId, packageId: dto.itemId } },
        create: { customerId: userId, packageId: dto.itemId }, update: {},
      });
    }
    return this.listFavorites(userId);
  }

  /** Removes by favourite id or by the item id (so the heart button can toggle without knowing the favourite id). */
  async removeFavorite(userId: string, idOrItemId: string): Promise<void> {
    const { count } = await this.prisma.customerFavorite.deleteMany({
      where: { customerId: userId, OR: [{ id: idOrItemId }, { serviceId: idOrItemId }, { packageId: idOrItemId }] },
    });
    if (!count) throw new AppException(ErrorCode.FAVORITE_NOT_FOUND, HttpStatus.NOT_FOUND);
  }
}
