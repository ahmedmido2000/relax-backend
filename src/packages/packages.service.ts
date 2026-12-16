import { assertOfferWindow, dateFromApi } from '../common/catalog-media.js';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { moneyFromApi } from '../common/money.js';
import { optionalText, rejectNullFields } from '../common/validation.js';
import type { CreatePackageDto, ReorderPackagesDto, UpdatePackageDto } from './dto/package-write.dto.js';
import type { PackageAdminDto, PackageDto } from './dto/package.dto.js';
import { isPackagePublic, toPackageAdminDto, toPackageDto } from './package-mapper.js';
import {
  isOriginalPriceValid,
  isPackageSlugConflict,
  MIN_PACKAGE_SERVICES,
  needsAvailabilityCheck,
  unavailableServiceIds,
  type ServiceAvailability,
} from './package-rules.js';

const packageInclude = {
  items: {
    orderBy: { sortOrder: 'asc' },
    include: {
      service: {
        select: {
          id: true,
          nameAr: true,
          nameEn: true,
          price: true,
          durationMinutes: true,
          active: true,
          category: { select: { active: true } },
        },
      },
    },
  },
} satisfies Prisma.ServicePackageInclude;

const isAdmin = (user?: AuthUser) => user?.role === 'ADMIN';

/** Reads (W1 S5A) and admin writes (W1 S5B). Packages are never deleted: archive with `active = false`. */
@Injectable()
export class PackagesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Visitors: active packages whose services are all available (D1). Admin token: every package + admin fields. */
  async list(user?: AuthUser): Promise<PackageDto[] | PackageAdminDto[]> {
    const rows = await this.prisma.servicePackage.findMany({
      where: isAdmin(user) ? undefined : { active: true },
      include: packageInclude,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    if (isAdmin(user)) return rows.map(toPackageAdminDto);
    return rows.filter(isPackagePublic).map((p) => toPackageDto(p));
  }

  /** By id or slug (the storefront detail route uses the slug). Hidden packages are 404 for visitors. */
  async get(idOrSlug: string, user?: AuthUser): Promise<PackageDto | PackageAdminDto> {
    const row = await this.prisma.servicePackage.findFirst({
      where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
      include: packageInclude,
    });
    if (!row || (!isAdmin(user) && !isPackagePublic(row))) {
      throw new AppException(ErrorCode.PACKAGE_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    return isAdmin(user) ? toPackageAdminDto(row) : toPackageDto(row);
  }

  // ───────────── Writes (W1 S5B, ADMIN only; no delete) ─────────────

  async create(dto: CreatePackageDto): Promise<PackageAdminDto> {
    const originalPrice = dto.originalPrice ?? null;
    this.assertOriginalPrice(dto.price, originalPrice);
    assertOfferWindow(dateFromApi(dto.offerStartsAt) ?? null, dateFromApi(dto.offerEndsAt) ?? null);
    // Service and activation rules are checked before the slug, so a refused activation never depends on the slug.
    const services = await this.loadServices(this.prisma, dto.serviceIds);
    const active = dto.active ?? true;
    if (needsAvailabilityCheck({ wasActive: false, willBeActive: active, servicesChanged: true })) {
      this.assertAllAvailable(services);
    }
    await this.assertSlugFree(this.prisma, dto.slug);
    let sortOrder = dto.sortOrder;
    if (sortOrder === undefined) {
      const last = await this.prisma.servicePackage.aggregate({ _max: { sortOrder: true } });
      sortOrder = (last._max.sortOrder ?? 0) + 1;
    }
    try {
      const created = await this.prisma.servicePackage.create({
        data: {
          slug: dto.slug,
          nameAr: dto.nameAr,
          nameEn: optionalText(dto.nameEn) ?? null,
          descriptionAr: dto.descriptionAr,
          descriptionEn: optionalText(dto.descriptionEn) ?? null,
          badgeAr: optionalText(dto.badgeAr) ?? null,
          badgeEn: optionalText(dto.badgeEn) ?? null,
          price: moneyFromApi(dto.price),
          originalPrice: originalPrice === null ? null : moneyFromApi(originalPrice),
          durationMinutes: dto.durationMinutes,
          featured: dto.featured ?? false,
          active,
          sortOrder,
          imageUrl: dto.imageUrl ?? null,
          offerStartsAt: dateFromApi(dto.offerStartsAt) ?? null,
          offerEndsAt: dateFromApi(dto.offerEndsAt) ?? null,
          items: { create: dto.serviceIds.map((serviceId, i) => ({ serviceId, sortOrder: i + 1 })) },
        },
        include: packageInclude,
      });
      return toPackageAdminDto(created);
    } catch (err) {
      throw slugConflictOr(err); // R2: a concurrent create with the same slug loses at the unique index
    }
  }

  async update(id: string, dto: UpdatePackageDto): Promise<PackageAdminDto> {
    rejectNullFields(dto, [
      'slug', 'nameAr', 'descriptionAr', 'price', 'durationMinutes', 'featured', 'active', 'sortOrder', 'serviceIds',
    ]);
    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        // R1: lock the package row first. Concurrent updates of the same package now run one after another, so a
        // second service-list replacement deletes the first one's rows instead of merging with them. All reads and
        // checks below happen after the lock, on the latest committed state.
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM service_packages WHERE id = ${id} FOR UPDATE`;
        if (locked.length === 0) throw new AppException(ErrorCode.PACKAGE_NOT_FOUND, HttpStatus.NOT_FOUND);
        const existing = await tx.servicePackage.findUniqueOrThrow({ where: { id }, include: packageInclude });
        if (dto.slug && dto.slug !== existing.slug) await this.assertSlugFree(tx, dto.slug);

        // D2 on the resulting values (undefined = keep, null = remove originalPrice).
        if (dto.price !== undefined || dto.originalPrice !== undefined) {
          const price = dto.price ?? existing.price.toNumber();
          const originalPrice =
            dto.originalPrice === undefined ? (existing.originalPrice?.toNumber() ?? null) : dto.originalPrice;
          this.assertOriginalPrice(price, originalPrice);
        }
        if (dto.offerStartsAt !== undefined || dto.offerEndsAt !== undefined) {
          assertOfferWindow(
            dto.offerStartsAt === undefined ? existing.offerStartsAt : dateFromApi(dto.offerStartsAt)!,
            dto.offerEndsAt === undefined ? existing.offerEndsAt : dateFromApi(dto.offerEndsAt)!,
          );
        }

        const servicesChanged = dto.serviceIds !== undefined;
        const services = servicesChanged
          ? await this.loadServices(tx, dto.serviceIds!)
          : existing.items.map((i) => ({ id: i.service.id, active: i.service.active, categoryActive: i.service.category.active }));
        const willBeActive = dto.active ?? existing.active;
        if (needsAvailabilityCheck({ wasActive: existing.active, willBeActive, servicesChanged })) {
          this.assertAllAvailable(services);
        }

        if (servicesChanged) {
          // Replace the ordered membership (link rows only; services and the package are never deleted).
          await tx.servicePackageItem.deleteMany({ where: { packageId: id } });
          await tx.servicePackageItem.createMany({
            data: dto.serviceIds!.map((serviceId, i) => ({ packageId: id, serviceId, sortOrder: i + 1 })),
          });
        }
        return tx.servicePackage.update({
          where: { id },
          data: {
            slug: dto.slug,
            nameAr: dto.nameAr,
            nameEn: optionalText(dto.nameEn),
            descriptionAr: dto.descriptionAr,
            descriptionEn: optionalText(dto.descriptionEn),
            badgeAr: optionalText(dto.badgeAr),
            badgeEn: optionalText(dto.badgeEn),
            price: dto.price === undefined ? undefined : moneyFromApi(dto.price),
            originalPrice:
              dto.originalPrice === undefined ? undefined : dto.originalPrice === null ? null : moneyFromApi(dto.originalPrice),
            durationMinutes: dto.durationMinutes,
            featured: dto.featured,
            active: dto.active,
            sortOrder: dto.sortOrder,
            imageUrl: dto.imageUrl,
            offerStartsAt: dateFromApi(dto.offerStartsAt),
            offerEndsAt: dateFromApi(dto.offerEndsAt),
          },
          include: packageInclude,
        });
      });
      return toPackageAdminDto(updated);
    } catch (err) {
      throw slugConflictOr(err);
    }
  }

  /**
   * Full order of all packages. R4: only rows whose sortOrder actually changes are written (atomically), so
   * re-sending the current order performs no writes and leaves updated_at untouched.
   */
  async reorder(dto: ReorderPackagesDto): Promise<PackageAdminDto[]> {
    const existing = await this.prisma.servicePackage.findMany({ select: { id: true, sortOrder: true } });
    const currentOrder = new Map(existing.map((p) => [p.id, p.sortOrder]));
    const sameSet = dto.ids.length === currentOrder.size && dto.ids.every((id) => currentOrder.has(id));
    if (!sameSet) {
      throw new AppException(ErrorCode.PACKAGE_ORDER_MISMATCH, HttpStatus.BAD_REQUEST, { expectedCount: currentOrder.size });
    }
    const changes = dto.ids
      .map((id, i) => ({ id, sortOrder: i + 1 }))
      .filter((c) => currentOrder.get(c.id) !== c.sortOrder);
    if (changes.length > 0) {
      await this.prisma.$transaction(
        changes.map((c) => this.prisma.servicePackage.update({ where: { id: c.id }, data: { sortOrder: c.sortOrder } })),
      );
    }
    const rows = await this.prisma.servicePackage.findMany({ where: { id: { in: dto.ids } }, include: packageInclude });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return dto.ids.map((id) => toPackageAdminDto(byId.get(id)!));
  }

  private async assertSlugFree(db: Prisma.TransactionClient, slug: string): Promise<void> {
    const taken = await db.servicePackage.count({ where: { slug } });
    if (taken) throw new AppException(ErrorCode.PACKAGE_SLUG_TAKEN, HttpStatus.CONFLICT);
  }

  private assertOriginalPrice(price: number, originalPrice: number | null): void {
    if (!isOriginalPriceValid(price, originalPrice)) {
      throw new AppException(ErrorCode.PACKAGE_ORIGINAL_PRICE_INVALID, HttpStatus.BAD_REQUEST);
    }
  }

  /** D3: at least 2 (uniqueness is checked by the DTO), all existing. Returns availability in the given order. */
  private async loadServices(db: Prisma.TransactionClient, serviceIds: string[]): Promise<ServiceAvailability[]> {
    if (serviceIds.length < MIN_PACKAGE_SERVICES) {
      throw new AppException(ErrorCode.PACKAGE_MIN_SERVICES, HttpStatus.BAD_REQUEST, { min: MIN_PACKAGE_SERVICES });
    }
    const rows = await db.service.findMany({
      where: { id: { in: serviceIds } },
      select: { id: true, active: true, category: { select: { active: true } } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const missing = serviceIds.filter((sid) => !byId.has(sid));
    if (missing.length > 0) {
      throw new AppException(ErrorCode.PACKAGE_SERVICE_NOT_FOUND, HttpStatus.BAD_REQUEST, { missingServiceIds: missing });
    }
    return serviceIds.map((sid) => {
      const r = byId.get(sid)!;
      return { id: r.id, active: r.active, categoryActive: r.category.active };
    });
  }

  private assertAllAvailable(services: ServiceAvailability[]): void {
    const unavailable = unavailableServiceIds(services);
    if (unavailable.length > 0) {
      throw new AppException(ErrorCode.PACKAGE_HAS_INACTIVE_SERVICES, HttpStatus.BAD_REQUEST, {
        unavailableServiceIds: unavailable,
      });
    }
  }
}

/** R2: a unique violation on the package slug becomes 409 PACKAGE_SLUG_TAKEN; any other error is rethrown unchanged. */
function slugConflictOr(err: unknown): unknown {
  return isPackageSlugConflict(err) ? new AppException(ErrorCode.PACKAGE_SLUG_TAKEN, HttpStatus.CONFLICT) : err;
}
