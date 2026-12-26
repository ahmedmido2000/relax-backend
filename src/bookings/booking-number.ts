import type { PrismaService } from '../prisma/prisma.service.js';

type Db = Pick<PrismaService, 'booking' | 'order'>;

/** Shown order number = stored sequence + this, on every screen, message and payment page. */
export const ORDER_NUMBER_OFFSET = 1000;

/** Order number per order id: the one number shown for a visit to customers, staff and the dashboard. */
export async function orderNumbers(db: Pick<Db, 'order'>, orderIds: (string | null | undefined)[]): Promise<Map<string, number>> {
  const ids = [...new Set(orderIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  return new Map((await db.order.findMany({ where: { id: { in: ids } }, select: { id: true, number: true } })).map((o) => [o.id, o.number + ORDER_NUMBER_OFFSET]));
}

/** The same number per booking id (bookings made before orders have none and are absent). */
export async function bookingNumbers(db: Db, bookingIds: (string | null | undefined)[]): Promise<Map<string, number>> {
  const ids = [...new Set(bookingIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  const rows = await db.booking.findMany({ where: { id: { in: ids } }, select: { id: true, orderId: true } });
  const numbers = await orderNumbers(db, rows.map((r) => r.orderId));
  return new Map(rows.flatMap((r) => (r.orderId && numbers.has(r.orderId) ? [[r.id, numbers.get(r.orderId)!] as const] : [])));
}

/** Text reference in back-office lists: the order number, or the last 6 characters of the id for bookings without an order. */
export const bookingReference = (id: string, numbers: Map<string, number>): string => (numbers.has(id) ? String(numbers.get(id)) : id.slice(-6).toUpperCase());
