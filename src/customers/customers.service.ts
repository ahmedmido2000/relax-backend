import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AccountService } from '../account/account.service.js';
import { normalizeSaudiMobile, phoneSearchTerm } from '../account/dto/account.dto.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import { pointsBalance, walletBalance } from '../wallet/ledgers.js';
import { CustomerInsightsService } from './customer-insights.service.js';
import type { Segment } from './customer-segments.js';

export const CUSTOMERS_DEFAULT_PAGE_SIZE = 20;
export const CUSTOMERS_MAX_PAGE_SIZE = 100;

/** Batch E: what an admin sees about a customer. No password hash, tokens, token version or internal flags. */
export interface CustomerDto {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  emailVerified: boolean;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  /** All bookings of the customer, any status. */
  bookingsCount: number;
  /** Set when the customer deleted her account (personal data already cleared). */
  deletedAt: string | null;
  /** Dashboard segment (VIP, NEW, ACTIVE, AT_RISK, LOST, NEVER); null for deleted accounts. */
  segment?: Segment | null;
}

export interface CustomerNoteDto {
  id: string;
  body: string;
  authorName: string;
  createdAt: string;
}

/** Dashboard: one customer with everything an admin needs on her page. */
export interface CustomerDetailDto extends CustomerDto {
  walletBalance: number;
  loyaltyPoints: number;
  totalPaid: number;
  bookingsByStatus: Record<string, number>;
  lastBookingAt: string | null;
  addresses: unknown[];
  favorites: unknown[];
  notes: CustomerNoteDto[];
}

export type CustomerStatusFilter = 'active' | 'inactive' | 'deleted';

export interface CustomerPageDto {
  items: CustomerDto[];
  total: number;
  page: number;
  pageSize: number;
}

/** Only these columns are ever read from `users` for this API. */
const customerSelect = {
  id: true,
  name: true,
  email: true,
  phone: true,
  emailVerifiedAt: true,
  active: true,
  createdAt: true,
  lastLoginAt: true,
  deletedAt: true,
  _count: { select: { customerBookings: true } },
} satisfies Prisma.UserSelect;

type CustomerRow = Prisma.UserGetPayload<{ select: typeof customerSelect }>;

export function toCustomerDto(r: CustomerRow): CustomerDto {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    phone: r.phone,
    emailVerified: r.emailVerifiedAt !== null,
    active: r.active,
    createdAt: r.createdAt.toISOString(),
    lastLoginAt: r.lastLoginAt?.toISOString() ?? null,
    bookingsCount: r._count.customerBookings,
    deletedAt: r.deletedAt?.toISOString() ?? null,
  };
}

/** CLIENT accounts only; optional case-insensitive search over name, email and phone. */
export function customerWhere(q?: string, status?: CustomerStatusFilter): Prisma.UserWhereInput {
  const term = q?.trim();
  return {
    role: 'CLIENT',
    ...(status === 'deleted' ? { deletedAt: { not: null } } : status === 'active' ? { active: true } : status === 'inactive' ? { active: false, deletedAt: null } : {}),
    ...(term
      ? {
          OR: [
            { name: { contains: term, mode: 'insensitive' } },
            { email: { contains: term, mode: 'insensitive' } },
            { phone: { contains: phoneSearchTerm(term) ?? term } },
          ],
        }
      : {}),
  };
}

/** Batch E: ADMIN customer directory; dashboard: customer page, edits and internal notes. */
@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly account?: AccountService,
    @Optional() private readonly insights?: CustomerInsightsService,
  ) {}

  async list(query: { q?: string; page?: number; pageSize?: number; status?: CustomerStatusFilter; segment?: Segment }): Promise<CustomerPageDto> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? CUSTOMERS_DEFAULT_PAGE_SIZE;
    const base = customerWhere(query.q, query.status);
    const where = query.segment && this.insights ? { ...base, id: { in: await this.insights.idsIn(query.segment) } } : base;
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        select: customerSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    if (!this.insights) return { items: rows.map(toCustomerDto), total, page, pageSize };
    const segments = await this.insights.segmentsOf(rows.map((r) => r.id));
    return { items: rows.map((r) => ({ ...toCustomerDto(r), segment: segments.get(r.id) ?? null })), total, page, pageSize };
  }

  private async findCustomer(id: string) {
    const row = await this.prisma.user.findUnique({ where: { id }, select: { ...customerSelect, role: true } });
    if (!row || row.role !== 'CLIENT') throw new AppException(ErrorCode.CUSTOMER_NOT_FOUND, HttpStatus.NOT_FOUND);
    return row;
  }

  async get(id: string): Promise<CustomerDetailDto> {
    const row = await this.findCustomer(id);
    const [wallet, points, byStatus, paid, last, notes, addresses, favorites] = await Promise.all([
      walletBalance(this.prisma as unknown as Prisma.TransactionClient, id),
      pointsBalance(this.prisma as unknown as Prisma.TransactionClient, id),
      this.prisma.booking.groupBy({ by: ['status'], where: { customerId: id }, _count: { _all: true } }),
      this.prisma.booking.aggregate({ where: { customerId: id }, _sum: { paidAmount: true } }),
      this.prisma.booking.findFirst({ where: { customerId: id }, orderBy: { startsAt: 'desc' }, select: { startsAt: true } }),
      this.listNotes(id),
      this.account ? this.account.listAddresses(id) : Promise.resolve([]),
      this.account ? this.account.listFavorites(id) : Promise.resolve([]),
    ]);
    return {
      ...toCustomerDto(row),
      walletBalance: moneyToApi(wallet),
      loyaltyPoints: points,
      totalPaid: paid._sum.paidAmount ? moneyToApi(paid._sum.paidAmount) : 0,
      bookingsByStatus: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])),
      lastBookingAt: last?.startsAt.toISOString() ?? null,
      addresses,
      favorites,
      notes,
    };
  }

  /** Name, phone and active flag. Deactivating signs her out everywhere. A deleted account can't be edited. */
  async update(actor: AuthUser, id: string, dto: { name?: string; phone?: string | null; active?: boolean }): Promise<CustomerDetailDto> {
    const row = await this.findCustomer(id);
    if (row.deletedAt) throw new AppException(ErrorCode.CUSTOMER_NOT_FOUND, HttpStatus.NOT_FOUND);
    const phone = dto.phone === undefined ? undefined : dto.phone === null ? null : normalizeSaudiMobile(dto.phone);
    if (phone && (await this.prisma.user.count({ where: { phone, id: { not: id } } }))) {
      throw new AppException(ErrorCode.PHONE_TAKEN, HttpStatus.CONFLICT);
    }
    await this.prisma.$transaction(async (tx) => {
      const deactivating = dto.active === false && row.active;
      await tx.user.update({
        where: { id },
        data: { name: dto.name, phone, active: dto.active, ...(deactivating ? { tokenVersion: { increment: 1 } } : {}) },
      });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'CUSTOMER_UPDATED_BY_ADMIN',
        entityType: 'USER',
        entityId: id,
        before: { active: row.active },
        after: { nameChanged: dto.name !== undefined && dto.name !== row.name, phoneChanged: phone !== undefined && phone !== row.phone, active: dto.active ?? row.active },
      });
    });
    return this.get(id);
  }

  /**
   * Confirms the customer's email by hand (she could not receive the link). Same effect as the link: she can sign in with
   * her password. Links still open are closed. Repeating it changes nothing.
   */
  async verifyEmail(actor: AuthUser, id: string, now: Date = new Date()): Promise<CustomerDetailDto> {
    const row = await this.findCustomer(id);
    if (row.deletedAt) throw new AppException(ErrorCode.CUSTOMER_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (!row.email) throw new AppException(ErrorCode.CUSTOMER_HAS_NO_EMAIL, HttpStatus.CONFLICT);
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.user.updateMany({ where: { id, email: row.email, emailVerifiedAt: null }, data: { emailVerifiedAt: now } });
      if (changed.count === 0) return;
      await tx.authToken.updateMany({ where: { userId: id, purpose: 'EMAIL_VERIFICATION', usedAt: null }, data: { usedAt: now } });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'AUTH_EMAIL_VERIFIED_BY_ADMIN',
        entityType: 'USER',
        entityId: id,
        after: { emailVerified: true },
      });
    });
    return this.get(id);
  }

  async listNotes(id: string): Promise<CustomerNoteDto[]> {
    const rows = await this.prisma.customerNote.findMany({ where: { customerId: id }, orderBy: { createdAt: 'desc' }, include: { author: { select: { name: true } } } });
    return rows.map((n) => ({ id: n.id, body: n.body, authorName: n.author.name, createdAt: n.createdAt.toISOString() }));
  }

  async addNote(actor: AuthUser, id: string, body: string): Promise<CustomerNoteDto> {
    await this.findCustomer(id);
    const n = await this.prisma.customerNote.create({ data: { customerId: id, authorUserId: actor.id, body }, include: { author: { select: { name: true } } } });
    return { id: n.id, body: n.body, authorName: n.author.name, createdAt: n.createdAt.toISOString() };
  }

  async deleteNote(actor: AuthUser, id: string, noteId: string): Promise<void> {
    const gone = await this.prisma.customerNote.deleteMany({ where: { id: noteId, customerId: id } });
    if (gone.count === 0) throw new AppException(ErrorCode.CUSTOMER_NOTE_NOT_FOUND, HttpStatus.NOT_FOUND);
  }
}
