import { Prisma } from '../generated/prisma/client.js';
import { moneyToApi } from '../common/money.js';
import { dateToApi, isOfferActive } from '../common/catalog-media.js';
import type { PackageAdminDto, PackageDto, PackageServiceDto } from './dto/package.dto.js';

/** Structural input (what the Prisma query returns), kept minimal so the mapper is testable without a database. */
export interface PackageRow {
  id: string;
  slug: string;
  nameAr: string;
  nameEn: string | null;
  descriptionAr: string;
  descriptionEn: string | null;
  badgeAr: string | null;
  badgeEn: string | null;
  price: Prisma.Decimal;
  originalPrice: Prisma.Decimal | null;
  durationMinutes: number;
  featured: boolean;
  active: boolean;
  sortOrder: number;
  imageUrl?: string | null;
  offerStartsAt?: Date | null;
  offerEndsAt?: Date | null;
  items: {
    sortOrder: number;
    service: {
      id: string;
      nameAr: string;
      nameEn: string | null;
      price: Prisma.Decimal;
      durationMinutes: number;
      active: boolean;
      category: { active: boolean };
    };
  }[];
}

/** A service is unavailable when it is inactive or its category is inactive. */
export const isServiceAvailable = (s: PackageRow['items'][number]['service']) => s.active && s.category.active;

/** D1: visitors only see active packages whose services are all available. */
export function isPackagePublic(p: PackageRow): boolean {
  return p.active && p.items.every((i) => isServiceAvailable(i.service));
}

/** D2: max(0, originalPrice - price); 0 when there is no original price. */
export function packageSavings(price: Prisma.Decimal, originalPrice: Prisma.Decimal | null): number {
  if (originalPrice === null) return 0;
  const diff = originalPrice.minus(price);
  return diff.isNegative() ? 0 : moneyToApi(diff);
}

const orderedServices = (p: PackageRow) => [...p.items].sort((a, b) => a.sortOrder - b.sortOrder).map((i) => i.service);

/**
 * Public shape = the frontend `SpaPackage` contract (+ additive English/sortOrder fields).
 * `description` = descriptionAr, `badgeText` = badgeAr ('' when none), `serviceNames` = current service names (D6).
 * `originalPrice` is omitted when not set (same convention as services).
 */
export function toPackageDto(p: PackageRow, admin = false, now = new Date()): PackageDto {
  const services = orderedServices(p);
  // Visitors only see the strike-through price / savings while the offer window is open; admins see the stored values.
  const offerOpen = admin || isOfferActive(p.offerStartsAt ?? null, p.offerEndsAt ?? null, now);
  const originalPrice = offerOpen ? p.originalPrice : null;
  const dto: PackageDto = {
    id: p.id,
    slug: p.slug,
    nameAr: p.nameAr,
    nameEn: p.nameEn,
    price: moneyToApi(p.price),
    savings: packageSavings(p.price, originalPrice),
    durationMinutes: p.durationMinutes,
    serviceIds: services.map((s) => s.id),
    serviceNames: services.map((s) => s.nameAr),
    serviceNamesEn: services.map((s) => s.nameEn?.trim() || s.nameAr),
    description: p.descriptionAr,
    badgeText: p.badgeAr ?? '',
    active: p.active,
    featured: p.featured,
    descriptionEn: p.descriptionEn,
    badgeEn: p.badgeEn,
    sortOrder: p.sortOrder,
    imageUrl: p.imageUrl ?? null,
    offerStartsAt: originalPrice !== null ? dateToApi(p.offerStartsAt ?? null) : null,
    offerEndsAt: originalPrice !== null ? dateToApi(p.offerEndsAt ?? null) : null,
  };
  if (originalPrice !== null) dto.originalPrice = moneyToApi(originalPrice);
  return dto;
}

/** Admin shape: public fields + current services with availability and informational totals (D4). */
export function toPackageAdminDto(p: PackageRow): PackageAdminDto {
  const services = orderedServices(p);
  const serviceDtos: PackageServiceDto[] = services.map((s) => ({
    id: s.id,
    nameAr: s.nameAr,
    nameEn: s.nameEn,
    price: moneyToApi(s.price),
    durationMinutes: s.durationMinutes,
    active: s.active,
    categoryActive: s.category.active,
    available: isServiceAvailable(s),
  }));
  const totalPrice = services.reduce((sum, s) => sum.plus(s.price), new Prisma.Decimal(0));
  return {
    ...toPackageDto(p, true),
    services: serviceDtos,
    servicesTotalPrice: moneyToApi(totalPrice),
    servicesTotalDuration: services.reduce((sum, s) => sum + s.durationMinutes, 0),
    hasUnavailableServices: serviceDtos.some((s) => !s.available),
  };
}
