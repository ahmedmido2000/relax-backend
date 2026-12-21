import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { optionalText, rejectNullFields } from '../common/validation.js';
import { isOriginalPriceValid } from '../packages/package-rules.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateServiceDto, ServiceDto, UpdateServiceDto } from './dto/service.dto.js';
import { toHighlightDto } from './service-highlights.service.js';
import { assertOfferWindow, dateFromApi, dateToApi, isOfferActive } from '../common/catalog-media.js';

/** Popularity window for `bookingsCount`. */
const POPULARITY_DAYS = 90;

const serviceInclude = {
  category: true,
  addons: { where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
  // All highlights are loaded; toServiceDto filters inactive ones for non-admin callers.
  highlights: { orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }, { id: 'asc' }] },
  branchPrices: { orderBy: { branchId: 'asc' } },
} satisfies Prisma.ServiceInclude;

type ServiceWithRelations = Prisma.ServiceGetPayload<{ include: typeof serviceInclude }>;

/** Admins see inactive services too; everyone else (storefront) only active ones. */
const canSeeInactive = (user?: AuthUser) => user?.role === 'ADMIN';

@Injectable()
export class ServicesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(user?: AuthUser): Promise<ServiceDto[]> {
    const services = await this.prisma.service.findMany({
      // Public: the service AND its category must be active (never show a service under an inactive category).
      where: canSeeInactive(user) ? undefined : { active: true, category: { active: true } },
      include: serviceInclude,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    const counts = await this.bookingCounts(services.map((s) => s.id));
    return services.map((s) => toServiceDto(s, canSeeInactive(user), counts.get(s.id) ?? 0));
  }

  /** Confirmed + completed bookings per service in the popularity window (package bookings excluded). */
  private async bookingCounts(serviceIds: string[]): Promise<Map<string, number>> {
    if (serviceIds.length === 0) return new Map();
    const since = new Date(Date.now() - POPULARITY_DAYS * 86_400_000);
    const rows = await this.prisma.booking.groupBy({
      by: ['serviceId'],
      where: { serviceId: { in: serviceIds }, packageId: null, status: { in: ['CONFIRMED', 'COMPLETED'] }, createdAt: { gte: since } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.serviceId, r._count._all]));
  }

  async get(id: string, user?: AuthUser): Promise<ServiceDto> {
    const service = await this.prisma.service.findUnique({ where: { id }, include: serviceInclude });
    if (!service || (!canSeeInactive(user) && (!service.active || !service.category.active))) {
      throw new AppException(ErrorCode.SERVICE_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    const counts = await this.bookingCounts([service.id]);
    return toServiceDto(service, canSeeInactive(user), counts.get(service.id) ?? 0);
  }

  async create(dto: CreateServiceDto): Promise<ServiceDto> {
    this.assertOriginalPrice(dto.price, dto.originalPrice ?? null);
    await this.assertCategory(dto.categoryId, dto.active ?? true);
    await this.assertSlugFree(dto.slug);
    assertOfferWindow(dateFromApi(dto.offerStartsAt) ?? null, dateFromApi(dto.offerEndsAt) ?? null);
    const service = await this.prisma.service.create({
      data: {
        slug: dto.slug,
        categoryId: dto.categoryId,
        nameAr: dto.nameAr,
        nameEn: optionalText(dto.nameEn) ?? null,
        shortDescriptionAr: dto.shortDescriptionAr,
        shortDescriptionEn: optionalText(dto.shortDescriptionEn) ?? null,
        descriptionAr: dto.descriptionAr,
        descriptionEn: optionalText(dto.descriptionEn) ?? null,
        price: moneyFromApi(dto.price),
        originalPrice: dto.originalPrice == null ? null : moneyFromApi(dto.originalPrice),
        commissionRate: dto.commissionRate == null ? null : dto.commissionRate,
        durationMinutes: dto.durationMinutes,
        popular: dto.popular ?? false,
        active: dto.active ?? true,
        accentColor: dto.accentColor,
        sortOrder: dto.sortOrder ?? 0,
        imageUrl: dto.imageUrl ?? null,
        offerStartsAt: dateFromApi(dto.offerStartsAt) ?? null,
        offerEndsAt: dateFromApi(dto.offerEndsAt) ?? null,
      },
      include: serviceInclude,
    });
    return toServiceDto(service, true);
  }

  /**
   * Management (2026-12-17): replaces the per-branch prices of a service. A branch not listed uses the service price.
   * BRANCH_NOT_FOUND (400) for an unknown branch.
   */
  async setBranchPrices(id: string, prices: { branchId: string; price: number }[]): Promise<ServiceDto> {
    const service = await this.prisma.service.findUnique({ where: { id }, select: { id: true } });
    if (!service) throw new AppException(ErrorCode.SERVICE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const ids = [...new Set(prices.map((p) => p.branchId))];
    if (ids.length !== prices.length) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'prices', errors: ['duplicateBranch'] }] });
    if (ids.length && (await this.prisma.branch.count({ where: { id: { in: ids } } })) !== ids.length) {
      throw new AppException(ErrorCode.BRANCH_NOT_FOUND, HttpStatus.BAD_REQUEST);
    }
    await this.prisma.$transaction([
      this.prisma.serviceBranchPrice.deleteMany({ where: { serviceId: id } }),
      this.prisma.serviceBranchPrice.createMany({ data: prices.map((p) => ({ serviceId: id, branchId: p.branchId, price: moneyFromApi(p.price) })) }),
    ]);
    const updated = await this.prisma.service.findUniqueOrThrow({ where: { id }, include: serviceInclude });
    return toServiceDto(updated, true);
  }

  async update(id: string, dto: UpdateServiceDto): Promise<ServiceDto> {
    rejectNullFields(dto, [
      'slug', 'categoryId', 'nameAr', 'shortDescriptionAr', 'descriptionAr', 'price',
      'durationMinutes', 'popular', 'active', 'accentColor', 'sortOrder',
    ]);
    const existing = await this.prisma.service.findUnique({ where: { id } });
    if (!existing) throw new AppException(ErrorCode.SERVICE_NOT_FOUND, HttpStatus.NOT_FOUND);
    // Same rule as packages (D2), checked on the resulting values (undefined = keep, null = remove originalPrice).
    if (dto.price !== undefined || dto.originalPrice !== undefined) {
      const price = dto.price ?? existing.price.toNumber();
      const originalPrice =
        dto.originalPrice === undefined ? (existing.originalPrice?.toNumber() ?? null) : dto.originalPrice;
      this.assertOriginalPrice(price, originalPrice);
    }
    if (dto.categoryId !== undefined || dto.active !== undefined) {
      // Check the resulting state: an active service must end up in an active category.
      await this.assertCategory(dto.categoryId ?? existing.categoryId, dto.active ?? existing.active);
    }
    if (dto.slug && dto.slug !== existing.slug) await this.assertSlugFree(dto.slug);
    if (dto.offerStartsAt !== undefined || dto.offerEndsAt !== undefined) {
      const start = dto.offerStartsAt === undefined ? existing.offerStartsAt : dateFromApi(dto.offerStartsAt)!;
      const end = dto.offerEndsAt === undefined ? existing.offerEndsAt : dateFromApi(dto.offerEndsAt)!;
      assertOfferWindow(start ?? null, end ?? null);
    }

    const service = await this.prisma.service.update({
      where: { id },
      data: {
        slug: dto.slug,
        categoryId: dto.categoryId,
        nameAr: dto.nameAr,
        nameEn: optionalText(dto.nameEn),
        shortDescriptionAr: dto.shortDescriptionAr,
        shortDescriptionEn: optionalText(dto.shortDescriptionEn),
        descriptionAr: dto.descriptionAr,
        descriptionEn: optionalText(dto.descriptionEn),
        price: dto.price === undefined ? undefined : moneyFromApi(dto.price),
        // undefined = unchanged, null = remove the strike-through price
        originalPrice:
          dto.originalPrice === undefined ? undefined : dto.originalPrice === null ? null : moneyFromApi(dto.originalPrice),
        commissionRate: dto.commissionRate === undefined ? undefined : dto.commissionRate,
        durationMinutes: dto.durationMinutes,
        popular: dto.popular,
        active: dto.active,
        accentColor: dto.accentColor,
        sortOrder: dto.sortOrder,
        imageUrl: dto.imageUrl,
        offerStartsAt: dateFromApi(dto.offerStartsAt),
        offerEndsAt: dateFromApi(dto.offerEndsAt),
      },
      include: serviceInclude,
    });
    return toServiceDto(service, true);
  }

  /** S6: when set, originalPrice must be strictly greater than price (shared rule with packages, D2). */
  private assertOriginalPrice(price: number, originalPrice: number | null): void {
    if (!isOriginalPriceValid(price, originalPrice)) {
      throw new AppException(ErrorCode.SERVICE_ORIGINAL_PRICE_INVALID, HttpStatus.BAD_REQUEST);
    }
  }

  /** Category must exist; an active service additionally needs an active category (400 CATEGORY_INACTIVE). */
  private async assertCategory(categoryId: string, serviceActive: boolean): Promise<void> {
    const category = await this.prisma.serviceCategory.findUnique({ where: { id: categoryId }, select: { active: true } });
    if (!category) throw new AppException(ErrorCode.CATEGORY_NOT_FOUND, HttpStatus.BAD_REQUEST);
    if (serviceActive && !category.active) {
      throw new AppException(ErrorCode.CATEGORY_INACTIVE, HttpStatus.BAD_REQUEST);
    }
  }

  private async assertSlugFree(slug: string): Promise<void> {
    const taken = await this.prisma.service.count({ where: { slug } });
    if (taken) throw new AppException(ErrorCode.SERVICE_SLUG_TAKEN, HttpStatus.CONFLICT);
  }
}

/**
 * `benefits` / `includes` (mock contract) are always active-only Arabic strings.
 * The additive `highlights` list carries textEn for the storefront's language choice; it is active-only
 * for the public and includes inactive rows for admins (for the management UI).
 */
export function toServiceDto(s: ServiceWithRelations, includeInactive: boolean, bookingsCount = 0): ServiceDto {
  // Admins see the stored offer; visitors only while the offer window is open.
  const offerOpen = includeInactive || isOfferActive(s.offerStartsAt, s.offerEndsAt);
  const activeHighlights = s.highlights.filter((h) => h.active);
  const visibleHighlights = includeInactive ? s.highlights : activeHighlights;
  const dto: ServiceDto = {
    id: s.id,
    slug: s.slug,
    nameAr: s.nameAr,
    nameEn: s.nameEn,
    category: s.category.nameAr,
    categoryId: s.categoryId,
    categoryEn: s.category.nameEn,
    price: moneyToApi(s.price),
    branchPrices: (s.branchPrices ?? []).map((b) => ({ branchId: b.branchId, price: moneyToApi(b.price) })),
    durationMinutes: s.durationMinutes,
    shortDescription: s.shortDescriptionAr,
    description: s.descriptionAr,
    benefits: activeHighlights.filter((h) => h.kind === 'BENEFIT').map((h) => h.textAr),
    includes: activeHighlights.filter((h) => h.kind === 'INCLUDE').map((h) => h.textAr),
    benefitsEn: activeHighlights.filter((h) => h.kind === 'BENEFIT').map((h) => h.textEn?.trim() || h.textAr),
    includesEn: activeHighlights.filter((h) => h.kind === 'INCLUDE').map((h) => h.textEn?.trim() || h.textAr),
    popular: s.popular,
    active: s.active,
    rating: Number(s.rating.toFixed(2)),
    reviewsCount: s.reviewsCount,
    accentColor: s.accentColor,
    addons: s.addons.map((a) => ({
      id: a.id,
      nameAr: a.nameAr,
      nameEn: a.nameEn,
      price: moneyToApi(a.price),
      durationMinutes: a.durationMinutes,
      descriptionAr: a.descriptionAr,
      descriptionEn: a.descriptionEn,
    })),
    shortDescriptionEn: s.shortDescriptionEn,
    descriptionEn: s.descriptionEn,
    sortOrder: s.sortOrder,
    highlights: visibleHighlights.map(toHighlightDto),
    imageUrl: s.imageUrl,
    offerStartsAt: offerOpen && s.originalPrice !== null ? dateToApi(s.offerStartsAt) : null,
    offerEndsAt: offerOpen && s.originalPrice !== null ? dateToApi(s.offerEndsAt) : null,
    bookingsCount,
  };
  // Same shape as the mock: the key is absent (not null) when there is no strike-through price.
  if (s.originalPrice !== null && offerOpen) dto.originalPrice = moneyToApi(s.originalPrice);
  if (includeInactive) dto.commissionRate = s.commissionRate === null ? null : Number(s.commissionRate);
  return dto;
}
