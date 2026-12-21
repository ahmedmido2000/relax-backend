import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Anything that can run Prisma writes: the client or a transaction client. */
export type Db = Prisma.TransactionClient;

export type AuditEntityType = 'STAFF' | 'USER' | 'HOLIDAY' | 'BOOKING' | 'PAYMENT' | 'COUPON' | 'AUTOMATIC_DISCOUNT' | 'LOYALTY_SETTINGS' | 'WALLET' | 'GIFT_CARD' | 'REVIEW' | 'COMMISSION' | 'ROLE_ASSIGNMENT' | 'BLOCKED_PERIOD' | 'CONTACT_MESSAGE' | 'GIFT_CARD_ORDER' | 'SITE_CONTENT' | 'NOTIFICATION_TEMPLATE' | 'BOOKING_SETTINGS' | 'ORDER_STAGE' | 'PAYMENT_LINK' | 'SETTINGS' | 'SESSION_PACK' | 'CART' | 'CAMPAIGN' | 'DELIVERY_ZONE' | 'ORDER';

export interface AuditEntry {
  actorUserId: string | null;
  action: string;
  entityType: AuditEntityType;
  entityId: string;
  before?: unknown;
  after?: unknown;
}

export interface AuditLogDto {
  id: string;
  actorUserId: string | null;
  actorName: string | null;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  createdAt: string;
}

/**
 * Field names that hold secrets, compared exactly after lower-casing and removing `_`/`-` (so `newPassword`,
 * `new_password` and `NEW-PASSWORD` all match). Exact matching on purpose: business flags such as
 * `mustChangePassword`, `tokenVersion`, `accountActive` or `commissionRate` must stay visible in the audit log.
 */
const SECRET_KEYS = new Set([
  'password',
  'passwordhash',
  'hash',
  'temporarypassword',
  'currentpassword',
  'newpassword',
  'oldpassword',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'jwt',
  'authorization',
  'secret',
  'clientsecret',
  'apikey',
  'privatekey',
]);

export function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''));
}

/** Removes secret fields (at any depth) so passwords, hashes and tokens can never reach the audit log. */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => !isSecretKey(k))
        .map(([k, v]) => [k, redactSecrets(v)]),
    );
  }
  return value;
}

/** W2: admin-only audit trail. Callers record inside the same transaction as the change they describe. */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(db: Db, entry: AuditEntry): Promise<void> {
    await db.auditLog.create({
      data: {
        actorUserId: entry.actorUserId,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        before: entry.before === undefined ? undefined : (redactSecrets(entry.before) as Prisma.InputJsonValue),
        after: entry.after === undefined ? undefined : (redactSecrets(entry.after) as Prisma.InputJsonValue),
      },
    });
  }

  /** Newest first. `before` = id of the last item of the previous page (cursor). */
  async list(query: {
    entityType?: string;
    entityId?: string;
    actorUserId?: string;
    action?: string;
    from?: string;
    to?: string;
    take?: number;
    before?: string;
  }): Promise<AuditLogDto[]> {
    // Riyadh local dates (UTC+3, no DST) -> instants.
    const createdAt = query.from || query.to
      ? {
          ...(query.from ? { gte: new Date(`${query.from}T00:00:00+03:00`) } : {}),
          ...(query.to ? { lt: new Date(new Date(`${query.to}T00:00:00+03:00`).getTime() + 86_400_000) } : {}),
        }
      : undefined;
    const rows = await this.prisma.auditLog.findMany({
      where: { entityType: query.entityType, entityId: query.entityId, actorUserId: query.actorUserId, action: query.action, createdAt },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.take ?? 50,
      ...(query.before ? { cursor: { id: query.before }, skip: 1 } : {}),
      include: { actor: { select: { name: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      actorUserId: r.actorUserId,
      actorName: r.actor?.name ?? null,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      before: r.before,
      after: r.after,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
