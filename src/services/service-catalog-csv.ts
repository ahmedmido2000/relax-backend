import { Body, Controller, Get, Header, HttpCode, Injectable, Post } from '@nestjs/common';
import { ApiProperty, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsObject } from 'class-validator';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};
const HEAD = ['slug', 'name_ar', 'name_en', 'category', 'price', 'original_price', 'duration_minutes', 'commission_rate', 'active'];

export interface ServicesImportResult { updated: number; unchanged: number; skipped: { row: number; slug: string; reason: string }[] }

/** Services as a spreadsheet: export everything; import updates price, duration, commission and active by slug. */
@Injectable()
export class ServiceCatalogCsvService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async exportCsv(): Promise<string> {
    const rows = await this.prisma.service.findMany({ orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }], include: { category: { select: { nameAr: true } } } });
    const lines = rows.map((s) => [s.slug, s.nameAr, s.nameEn, s.category.nameAr, moneyToApi(s.price), s.originalPrice === null ? '' : moneyToApi(s.originalPrice),
      s.durationMinutes, s.commissionRate === null ? '' : Number(s.commissionRate), s.active ? 'yes' : 'no'].map(cell).join(','));
    return '\uFEFF' + [HEAD.join(','), ...lines].join('\r\n') + '\r\n';
  }

  /** Columns by header name; empty cell = keep. Unknown slugs are skipped (new services are added in the form). */
  async import(actor: AuthUser, rows: Record<string, string | undefined>[]): Promise<ServicesImportResult> {
    const result: ServicesImportResult = { updated: 0, unchanged: 0, skipped: [] };
    const services = await this.prisma.service.findMany({ where: { slug: { in: rows.map((r) => (r.slug ?? '').trim()).filter(Boolean) } } });
    const bySlug = new Map(services.map((s) => [s.slug, s]));
    const num = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : Number(v.trim()));
    for (const [i, r] of rows.entries()) {
      const row = i + 2; // header is row 1
      const slug = (r.slug ?? '').trim();
      const s = bySlug.get(slug);
      if (!s) { result.skipped.push({ row, slug, reason: 'UNKNOWN_SLUG' }); continue; }
      const price = num(r.price), original = num(r.original_price), duration = num(r.duration_minutes), rate = num(r.commission_rate);
      const activeCell = (r.active ?? '').trim().toLowerCase();
      const active = activeCell === '' ? undefined : ['yes', 'true', '1', 'نعم'].includes(activeCell) ? true : ['no', 'false', '0', 'لا'].includes(activeCell) ? false : null;
      const bad = (price !== undefined && !(price > 0 && price <= 100000 && Math.round(price * 100) === price * 100)) ? 'INVALID_PRICE'
        : (original !== undefined && !(original > (price ?? Number(s.price)))) ? 'INVALID_ORIGINAL_PRICE'
        : (duration !== undefined && !(Number.isInteger(duration) && duration >= 5 && duration <= 600)) ? 'INVALID_DURATION'
        : (rate !== undefined && !(rate >= 0 && rate <= 100)) ? 'INVALID_COMMISSION_RATE'
        : active === null ? 'INVALID_ACTIVE' : null;
      if (bad) { result.skipped.push({ row, slug, reason: bad }); continue; }
      const data = {
        ...(price !== undefined && price !== Number(s.price) ? { price: moneyFromApi(price) } : {}),
        ...(original !== undefined && original !== Number(s.originalPrice) ? { originalPrice: moneyFromApi(original) } : {}),
        ...(duration !== undefined && duration !== s.durationMinutes ? { durationMinutes: duration } : {}),
        ...(rate !== undefined && rate !== Number(s.commissionRate ?? NaN) ? { commissionRate: rate } : {}),
        ...(active !== undefined && active !== null && active !== s.active ? { active } : {}),
      };
      if (Object.keys(data).length === 0) { result.unchanged++; continue; }
      await this.prisma.$transaction(async (tx) => {
        await tx.service.update({ where: { id: s.id }, data });
        await this.audit.record(tx, { actorUserId: actor.id, action: 'SERVICE_IMPORTED', entityType: 'SETTINGS', entityId: s.id, after: { slug, ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === 'object' ? String(v) : v])) } });
      });
      result.updated++;
    }
    return result;
  }
}

export class ImportServicesDto {
  @ApiProperty({ description: 'Rows keyed by the export header names' }) @IsArray() @ArrayMaxSize(1000) @IsObject({ each: true }) rows!: Record<string, string>[];
}

@ApiTags('services')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('service-catalog')
export class ServiceCatalogCsvController {
  constructor(private readonly csv: ServiceCatalogCsvService) {}

  @Permissions('services:update')
  @Get('export.csv')
  @Header('content-type', 'text/csv; charset=utf-8')
  @Header('content-disposition', 'attachment; filename="services.csv"')
  exportCsv(): Promise<string> {
    return this.csv.exportCsv();
  }

  @Permissions('services:update')
  @Post('import')
  @HttpCode(200)
  @ApiValidationError()
  import(@CurrentUser() user: AuthUser, @Body() dto: ImportServicesDto): Promise<ServicesImportResult> {
    return this.csv.import(user, dto.rows);
  }
}
