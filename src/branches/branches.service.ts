import { HttpStatus, Injectable } from '@nestjs/common';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { optionalText, rejectNullFields } from '../common/validation.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { BranchDto, CreateBranchDto, UpdateBranchDto } from './dto/branch.dto.js';

// W2: staffCount = active staff assigned to the branch (a count only; no staff data is exposed).
const branchInclude = {
  city: true,
  _count: { select: { staff: { where: { active: true } } } },
} satisfies Prisma.BranchInclude;
type BranchWithCity = Prisma.BranchGetPayload<{ include: typeof branchInclude }>;

/** What visitors may see: an active branch in an active city. */
const PUBLIC_BRANCH = { active: true, city: { active: true } } satisfies Prisma.BranchWhereInput;

const isAdmin = (user?: AuthUser) => user?.role === 'ADMIN';

@Injectable()
export class BranchesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Visitors (anonymous, CLIENT, STAFF): active branches of active cities only. Admin token: every branch. */
  async list(cityId?: string, user?: AuthUser): Promise<BranchDto[]> {
    const branches = await this.prisma.branch.findMany({
      where: {
        ...(cityId ? { cityId } : {}),
        ...(isAdmin(user) ? {} : PUBLIC_BRANCH),
      },
      include: branchInclude,
      orderBy: [{ city: { sortOrder: 'asc' } }, { nameAr: 'asc' }],
    });
    const admin = isAdmin(user);
    return branches.map((b) => toBranchDto(b, admin));
  }

  /** A hidden branch (inactive, or in an inactive city) is 404 for visitors. */
  async get(id: string, user?: AuthUser): Promise<BranchDto> {
    const admin = isAdmin(user);
    return toBranchDto(await this.find(id, admin), admin);
  }

  private async find(id: string, admin: boolean): Promise<BranchWithCity> {
    const branch = await this.prisma.branch.findUnique({ where: { id }, include: branchInclude });
    if (!branch || (!admin && !(branch.active && branch.city.active))) {
      throw new AppException(ErrorCode.BRANCH_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    return branch;
  }

  async create(dto: CreateBranchDto): Promise<BranchDto> {
    await this.assertCity(dto.cityId);
    const branch = await this.prisma.branch.create({
      data: {
        cityId: dto.cityId,
        nameAr: dto.nameAr.trim(),
        nameEn: dto.nameEn?.trim() || null,
        phone: dto.phone,
        addressAr: dto.addressAr.trim(),
        addressEn: dto.addressEn?.trim() || null,
        workingHoursSummaryAr: dto.workingHoursSummaryAr?.trim() || null,
        workingHoursSummaryEn: dto.workingHoursSummaryEn?.trim() || null,
        active: dto.active ?? true,
        maxDailyBookings: dto.maxDailyBookings ?? null,
      },
      include: branchInclude,
    });
    return toBranchDto(branch, true);
  }

  async update(id: string, dto: UpdateBranchDto): Promise<BranchDto> {
    rejectNullFields(dto, ['cityId', 'nameAr', 'phone', 'addressAr', 'active']);
    await this.find(id, true); // admin route: hidden branches are editable
    if (dto.cityId) await this.assertCity(dto.cityId);
    const branch = await this.prisma.branch.update({
      where: { id },
      data: {
        cityId: dto.cityId,
        nameAr: dto.nameAr?.trim(),
        nameEn: optionalText(dto.nameEn),
        phone: dto.phone,
        addressAr: dto.addressAr?.trim(),
        addressEn: optionalText(dto.addressEn),
        workingHoursSummaryAr: optionalText(dto.workingHoursSummaryAr),
        workingHoursSummaryEn: optionalText(dto.workingHoursSummaryEn),
        active: dto.active,
        maxDailyBookings: dto.maxDailyBookings,
      },
      include: branchInclude,
    });
    return toBranchDto(branch, true);
  }

  private async assertCity(cityId: string): Promise<void> {
    const exists = await this.prisma.city.count({ where: { id: cityId } });
    if (!exists) throw new AppException(ErrorCode.CITY_NOT_FOUND, HttpStatus.BAD_REQUEST);
  }
}

function toBranchDto(b: BranchWithCity, admin = false): BranchDto {
  return {
    id: b.id,
    nameAr: b.nameAr,
    nameEn: b.nameEn,
    cityId: b.cityId,
    cityName: b.city.nameAr,
    cityNameEn: b.city.nameEn,
    phone: b.phone,
    address: b.addressAr,
    addressEn: b.addressEn,
    active: b.active,
    workingHoursSummary: b.workingHoursSummaryAr ?? '',
    workingHoursSummaryEn: b.workingHoursSummaryEn,
    staffCount: b._count.staff,
    ...(admin ? { maxDailyBookings: b.maxDailyBookings } : {}),
  };
}
