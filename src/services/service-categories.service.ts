import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { optionalText, rejectNullFields } from '../common/validation.js';
import type { ServiceCategory } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type {
  CreateServiceCategoryDto,
  ReorderServiceCategoriesDto,
  ServiceCategoryAdminDto,
  ServiceCategoryDto,
  UpdateServiceCategoryDto,
} from './dto/service-category.dto.js';

const ORDER = [{ sortOrder: 'asc' as const }, { nameAr: 'asc' as const }];

/**
 * Category rules (see AGENTS.md "Catalog lifecycle"):
 * - never deleted; archived with `active = false`;
 * - an ACTIVE service must belong to an ACTIVE category, so a category with active services cannot be deactivated
 *   (409 CATEGORY_HAS_ACTIVE_SERVICES, listing them). Services are never moved or changed implicitly.
 */
@Injectable()
export class ServiceCategoriesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Public: active categories only (public shape). Admin token: all categories with service counts. */
  async list(user?: AuthUser): Promise<ServiceCategoryDto[] | ServiceCategoryAdminDto[]> {
    if (user?.role !== 'ADMIN') {
      const rows = await this.prisma.serviceCategory.findMany({ where: { active: true }, orderBy: ORDER });
      return rows.map(toPublicDto);
    }
    const rows = await this.prisma.serviceCategory.findMany({ orderBy: ORDER });
    return Promise.all(rows.map((c) => this.toAdminDto(c)));
  }

  async create(dto: CreateServiceCategoryDto): Promise<ServiceCategoryAdminDto> {
    await this.assertSlugFree(dto.slug);
    let sortOrder = dto.sortOrder;
    if (sortOrder === undefined) {
      const last = await this.prisma.serviceCategory.aggregate({ _max: { sortOrder: true } });
      sortOrder = (last._max.sortOrder ?? 0) + 1;
    }
    const created = await this.prisma.serviceCategory.create({
      data: {
        slug: dto.slug,
        nameAr: dto.nameAr,
        nameEn: optionalText(dto.nameEn) ?? null,
        sortOrder,
        active: dto.active ?? true,
        groupKey: dto.groupKey ?? null,
        imageUrl: dto.imageUrl ?? null,
      },
    });
    return this.toAdminDto(created);
  }

  async update(id: string, dto: UpdateServiceCategoryDto): Promise<ServiceCategoryAdminDto> {
    rejectNullFields(dto, ['slug', 'nameAr', 'sortOrder', 'active']);
    const existing = await this.prisma.serviceCategory.findUnique({ where: { id } });
    if (!existing) throw new AppException(ErrorCode.CATEGORY_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (dto.slug && dto.slug !== existing.slug) await this.assertSlugFree(dto.slug);
    if (dto.active === false && existing.active) {
      const activeServices = await this.prisma.service.findMany({
        where: { categoryId: id, active: true },
        select: { id: true },
        orderBy: { sortOrder: 'asc' },
      });
      if (activeServices.length > 0) {
        throw new AppException(ErrorCode.CATEGORY_HAS_ACTIVE_SERVICES, HttpStatus.CONFLICT, {
          activeServiceCount: activeServices.length,
          activeServiceIds: activeServices.map((s) => s.id),
        });
      }
    }
    const updated = await this.prisma.serviceCategory.update({
      where: { id },
      data: {
        slug: dto.slug,
        nameAr: dto.nameAr,
        nameEn: optionalText(dto.nameEn),
        sortOrder: dto.sortOrder,
        active: dto.active,
        groupKey: dto.groupKey,
        imageUrl: dto.imageUrl,
      },
    });
    return this.toAdminDto(updated);
  }

  /** Sets sortOrder 1..n for all categories in the given order (atomic). */
  async reorder(dto: ReorderServiceCategoriesDto): Promise<ServiceCategoryAdminDto[]> {
    const existing = await this.prisma.serviceCategory.findMany({ select: { id: true } });
    const existingIds = new Set(existing.map((c) => c.id));
    const sameSet = dto.ids.length === existingIds.size && dto.ids.every((id) => existingIds.has(id));
    if (!sameSet) {
      throw new AppException(ErrorCode.CATEGORY_ORDER_MISMATCH, HttpStatus.BAD_REQUEST, { expectedCount: existingIds.size });
    }
    const updated = await this.prisma.$transaction(
      dto.ids.map((id, i) => this.prisma.serviceCategory.update({ where: { id }, data: { sortOrder: i + 1 } })),
    );
    return Promise.all(updated.map((c) => this.toAdminDto(c)));
  }

  private async assertSlugFree(slug: string): Promise<void> {
    const taken = await this.prisma.serviceCategory.count({ where: { slug } });
    if (taken) throw new AppException(ErrorCode.CATEGORY_SLUG_TAKEN, HttpStatus.CONFLICT);
  }

  private async toAdminDto(c: ServiceCategory): Promise<ServiceCategoryAdminDto> {
    const [servicesCount, activeServicesCount] = await Promise.all([
      this.prisma.service.count({ where: { categoryId: c.id } }),
      this.prisma.service.count({ where: { categoryId: c.id, active: true } }),
    ]);
    return { ...toPublicDto(c), servicesCount, activeServicesCount };
  }
}

function toPublicDto(c: ServiceCategory): ServiceCategoryDto {
  return { id: c.id, slug: c.slug, nameAr: c.nameAr, nameEn: c.nameEn, sortOrder: c.sortOrder, active: c.active, groupKey: c.groupKey, imageUrl: c.imageUrl };
}
