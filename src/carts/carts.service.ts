import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface CartLine { type: 'SERVICE' | 'PACKAGE'; itemId: string; addonIds: string[]; quantity: number }
export interface AbandonedCartDto {
  userId: string; name: string | null; phone: string | null; email: string | null;
  updatedAt: string; contactedAt: string | null; itemCount: number;
  lines: { type: 'SERVICE' | 'PACKAGE'; itemId: string; nameAr: string | null; quantity: number; price: number | null }[];
  /** At today's prices (add-ons included); unknown or removed items count 0. */
  estimatedTotal: number;
}

/**
 * Abandoned carts: the site sends a signed-in customer's cart (ids only) while she shops; a cart left unchanged for a
 * while with no booking made after it is "abandoned", for the team to follow up.
 */
@Injectable()
export class CartsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async save(userId: string, lines: CartLine[], now = new Date()): Promise<{ saved: boolean }> {
    const items = lines.filter((l) => l.quantity > 0);
    if (items.length === 0) {
      await this.prisma.cartSnapshot.deleteMany({ where: { userId } });
      return { saved: false };
    }
    const count = items.reduce((s, l) => s + l.quantity, 0);
    const json = items as unknown as Prisma.InputJsonValue;
    const existing = await this.prisma.cartSnapshot.findUnique({ where: { userId }, select: { items: true } });
    // Same cart sent again (e.g. a reload): keep its time, so it can still count as abandoned.
    if (existing && JSON.stringify(existing.items) === JSON.stringify(items)) return { saved: true };
    await this.prisma.cartSnapshot.upsert({
      where: { userId },
      create: { userId, items: json, itemCount: count, updatedAt: now },
      update: { items: json, itemCount: count, updatedAt: now, contactedAt: null },
    });
    return { saved: true };
  }

  /** Carts unchanged for `olderThanMinutes` with no booking created by the customer since. */
  async abandoned(olderThanMinutes = 60, now = new Date()): Promise<AbandonedCartDto[]> {
    const cutoff = new Date(now.getTime() - olderThanMinutes * 60_000);
    const carts = await this.prisma.cartSnapshot.findMany({
      where: { updatedAt: { lte: cutoff } }, orderBy: { updatedAt: 'desc' }, take: 300,
      include: { user: { select: { name: true, phone: true, email: true, active: true } } },
    });
    const ids = carts.map((c) => c.userId);
    const recent = ids.length
      ? await this.prisma.booking.groupBy({ by: ['customerId'], where: { customerId: { in: ids } }, _max: { createdAt: true } })
      : [];
    const lastBooking = new Map(recent.map((r) => [r.customerId, r._max.createdAt]));
    const open = carts.filter((c) => c.user.active && !(lastBooking.get(c.userId) && lastBooking.get(c.userId)! >= c.updatedAt));

    const lines = open.flatMap((c) => c.items as unknown as CartLine[]);
    const [services, packages, addons] = await Promise.all([
      this.prisma.service.findMany({ where: { id: { in: lines.filter((l) => l.type === 'SERVICE').map((l) => l.itemId) } }, select: { id: true, nameAr: true, price: true } }),
      this.prisma.servicePackage.findMany({ where: { id: { in: lines.filter((l) => l.type === 'PACKAGE').map((l) => l.itemId) } }, select: { id: true, nameAr: true, price: true } }),
      this.prisma.serviceAddon.findMany({ where: { id: { in: lines.flatMap((l) => l.addonIds ?? []) } }, select: { id: true, price: true } }),
    ]);
    const svc = new Map(services.map((s) => [s.id, s]));
    const pkg = new Map(packages.map((p) => [p.id, p]));
    const addonPrice = new Map(addons.map((a) => [a.id, a.price]));
    return open.map((c) => {
      let total = new Prisma.Decimal(0);
      const out = (c.items as unknown as CartLine[]).map((l) => {
        const item = l.type === 'SERVICE' ? svc.get(l.itemId) : pkg.get(l.itemId);
        let price: Prisma.Decimal | null = null;
        if (item) {
          price = (l.addonIds ?? []).reduce((s, id) => s.add(addonPrice.get(id) ?? 0), new Prisma.Decimal(item.price)).mul(l.quantity);
          total = total.add(price);
        }
        return { type: l.type, itemId: l.itemId, nameAr: item?.nameAr ?? null, quantity: l.quantity, price: price ? moneyToApi(price) : null };
      });
      return {
        userId: c.userId, name: c.user.name, phone: c.user.phone, email: c.user.email,
        updatedAt: c.updatedAt.toISOString(), contactedAt: c.contactedAt?.toISOString() ?? null, itemCount: c.itemCount,
        lines: out, estimatedTotal: moneyToApi(total),
      };
    });
  }

  async markContacted(actor: AuthUser, userId: string, now = new Date()): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.cartSnapshot.updateMany({ where: { userId }, data: { contactedAt: now } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'CART_FOLLOWED_UP', entityType: 'CART', entityId: userId });
    });
  }
}
