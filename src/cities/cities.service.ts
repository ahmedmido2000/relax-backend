import { HttpStatus, Injectable } from '@nestjs/common';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { optionalText, rejectNullFields } from '../common/validation.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CityDto, CreateCityDto, UpdateCityDto } from './dto/city.dto.js';

const cityInclude = {
  neighborhoods: { orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }] },
  _count: { select: { branches: true } },
} satisfies Prisma.CityInclude;

/** Visitor view: `branchesCount` counts active branches only. */
const publicCityInclude = {
  neighborhoods: cityInclude.neighborhoods,
  _count: { select: { branches: { where: { active: true } } } },
} satisfies Prisma.CityInclude;

type CityWithRelations = Prisma.CityGetPayload<{ include: typeof cityInclude }>;

const isAdmin = (user?: AuthUser) => user?.role === 'ADMIN';

/** A city the site may show: switched on, with at least one branch switched on (nothing to book otherwise). */
export const PUBLIC_CITY_WHERE = { active: true, branches: { some: { active: true } } } as const;

@Injectable()
export class CitiesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Visitors (anonymous, CLIENT, STAFF): active cities with at least one active branch. Admin token: every city. */
  async list(user?: AuthUser): Promise<CityDto[]> {
    const admin = isAdmin(user);
    const cities = await this.prisma.city.findMany({
      where: admin ? undefined : PUBLIC_CITY_WHERE,
      include: admin ? cityInclude : publicCityInclude,
      orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }],
    });
    return cities.map(toCityDto);
  }

  /** An inactive city is 404 for visitors. */
  async get(id: string, user?: AuthUser): Promise<CityDto> {
    return toCityDto(await this.find(id, isAdmin(user)));
  }

  private async find(id: string, admin: boolean): Promise<CityWithRelations> {
    const city = await this.prisma.city.findUnique({ where: { id }, include: admin ? cityInclude : publicCityInclude });
    if (!city || (!admin && !city.active)) throw new AppException(ErrorCode.CITY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (!admin && (await this.prisma.branch.count({ where: { cityId: id, active: true } })) === 0) throw new AppException(ErrorCode.CITY_NOT_FOUND, HttpStatus.NOT_FOUND);
    return city;
  }

  async create(dto: CreateCityDto): Promise<CityDto> {
    const city = await this.prisma.city.create({
      data: {
        nameAr: dto.nameAr.trim(),
        nameEn: dto.nameEn?.trim() || null,
        active: dto.active ?? true,
        deliveryFee: moneyFromApi(dto.deliveryFee ?? 0),
        sortOrder: dto.sortOrder ?? 0,
        neighborhoods: dto.neighborhoods
          ? { create: dto.neighborhoods.map((n, i) => ({ nameAr: n.nameAr.trim(), nameEn: n.nameEn?.trim() || null, sortOrder: i })) }
          : undefined,
      },
      include: cityInclude,
    });
    return toCityDto(city);
  }

  async update(id: string, dto: UpdateCityDto): Promise<CityDto> {
    rejectNullFields(dto, ['nameAr', 'active', 'deliveryFee', 'sortOrder', 'neighborhoods']);
    await this.find(id, true); // admin route: inactive cities are editable
    const city = await this.prisma.$transaction(async (tx) => {
      if (dto.neighborhoods) {
        await tx.neighborhood.deleteMany({ where: { cityId: id } });
        await tx.neighborhood.createMany({
          data: dto.neighborhoods.map((n, i) => ({ cityId: id, nameAr: n.nameAr.trim(), nameEn: n.nameEn?.trim() || null, sortOrder: i })),
        });
      }
      return tx.city.update({
        where: { id },
        data: {
          nameAr: dto.nameAr?.trim(),
          nameEn: optionalText(dto.nameEn),
          active: dto.active,
          deliveryFee: dto.deliveryFee === undefined ? undefined : moneyFromApi(dto.deliveryFee),
          sortOrder: dto.sortOrder,
        },
        include: cityInclude,
      });
    });
    return toCityDto(city);
  }
}

function toCityDto(city: CityWithRelations): CityDto {
  return {
    id: city.id,
    nameAr: city.nameAr,
    nameEn: city.nameEn,
    active: city.active,
    deliveryFee: moneyToApi(city.deliveryFee),
    branchesCount: city._count.branches,
    neighborhoods: city.neighborhoods.filter((n) => n.active).map((n) => n.nameAr),
    neighborhoodItems: city.neighborhoods
      .filter((n) => n.active)
      .map((n) => ({ id: n.id, nameAr: n.nameAr, nameEn: n.nameEn })),
  };
}
