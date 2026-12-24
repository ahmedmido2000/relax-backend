/**
 * Minimal in-memory stand-in for the Prisma calls used by the W2 staff, schedule, holiday, audit and notification
 * services, so they can be unit-tested without a database. Supports the where/include shapes those services use
 * (equality, null, gte/lte/not/in, OR, one level of relation filters). Not a general Prisma replacement.
 */
import { Prisma } from '../../src/generated/prisma/client.js';

type Row = Record<string, any>;
type Tables = Record<string, Row[]>;

let seq = 0;
const newId = (p: string) => `${p}-${++seq}`;

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}
function cmp(a: any, b: any): number {
  const av = a instanceof Date ? a.getTime() : a;
  const bv = b instanceof Date ? b.getTime() : b;
  return av < bv ? -1 : av > bv ? 1 : 0;
}

export class FakePrisma {
  tables: Tables = {
    user: [], staff: [], staffService: [], staffWeeklyShift: [], staffScheduleException: [], staffTimeOff: [],
    holiday: [], notification: [], auditLog: [], branch: [], service: [], booking: [], coupon: [], couponRedemption: [], automaticDiscount: [], loyaltyTransaction: [], loyaltySettings: [], walletTransaction: [], commission: [], blockedPeriod: [], serviceBranchPrice: [], orderStage: [], bookingStageChange: [], paymentLink: [], payment: [], gatewayRefund: [],
  };

  /** Relation resolvers used by where-filters and includes. */
  private relation(table: string, key: string, row: Row): Row | Row[] | null | undefined {
    const t = this.tables as Record<'user' | 'staff' | 'staffService' | 'service' | 'branch', Row[]>;
    if (table === 'staff' && key === 'user') return row.userId ? t.user.find((u) => u.id === row.userId) ?? null : null;
    if (table === 'staff' && key === 'branch') return row.branchId ? t.branch.find((b) => b.id === row.branchId) ?? null : null;
    if (table === 'staff' && key === 'services') return t.staffService.filter((s) => s.staffId === row.id);
    if (table === 'staffService' && key === 'service') return t.service.find((s) => s.id === row.serviceId) ?? null;
    if (table === 'user' && key === 'staff') return t.staff.find((s) => s.userId === row.id) ?? null;
    if (table === 'holiday' && key === 'branch') return row.branchId ? t.branch.find((b) => b.id === row.branchId) ?? null : null;
    if ((table === 'gatewayRefund' || table === 'walletTransaction') && key === 'booking') return this.tables.booking!.find((b) => b.id === row.bookingId) ?? null;
    if (table === 'auditLog' && key === 'actor') return row.actorUserId ? t.user.find((u) => u.id === row.actorUserId) ?? null : null;
    return undefined;
  }

  match(table: string, row: Row, where: Row | undefined): boolean {
    if (!where) return true;
    return Object.entries(where).every(([key, cond]) => {
      if (cond === undefined) return true;
      if (key === 'OR') return (cond as Row[]).some((w) => this.match(table, row, w));
      if (key === 'AND') return (cond as Row[]).every((w) => this.match(table, row, w));
      const value = row[key];
      if (cond === null) return value === null || value === undefined;
      if (cond instanceof Date || typeof cond !== 'object') return sameValue(value, cond);
      if ('contains' in cond) {
        // Prisma string contains; mode: 'insensitive' compares lower-cased (W2-F4 admin search).
        if (typeof value !== 'string') return false;
        const ci = cond.mode === 'insensitive';
        return (ci ? value.toLowerCase() : value).includes(ci ? String(cond.contains).toLowerCase() : String(cond.contains));
      }
      if ('gte' in cond || 'lte' in cond || 'lt' in cond || 'gt' in cond || 'not' in cond || 'in' in cond) {
        if ('gte' in cond && !(value != null && cmp(value, cond.gte) >= 0)) return false;
        if ('gt' in cond && !(value != null && cmp(value, cond.gt) > 0)) return false;
        if ('lt' in cond && !(value != null && cmp(value, cond.lt) < 0)) return false;
        if ('lte' in cond && !(value != null && cmp(value, cond.lte) <= 0)) return false;
        if ('not' in cond && (cond.not === null ? value == null : sameValue(value, cond.not))) return false;
        if ('in' in cond && !(cond.in as unknown[]).some((v) => sameValue(value, v))) return false;
        return true;
      }
      // Compound unique keys (e.g. customerId_requestKey: { customerId, requestKey }) match their fields.
      if (key.includes('_')) return this.match(table, row, cond as Row);
      // A relation resolver, else an object embedded in the row (e.g. service.category in the tests' seed data).
      const rel = this.relation(table, key, row) ?? (value && typeof value === 'object' ? (value as Row) : undefined);
      return rel != null && !Array.isArray(rel) && this.match(key === 'actor' ? 'user' : key, rel, cond);
    });
  }

  private shape(table: string, row: Row, inc?: Row): Row {
    const out: Row = { ...row };
    if (!inc) return out;
    for (const [key, spec] of Object.entries(inc)) {
      if (!spec) continue;
      const rel = this.relation(table, key, row);
      if (rel === undefined) continue;
      const nested = typeof spec === 'object' ? (spec.include ?? spec.select) : undefined;
      const relTable = key === 'services' ? 'staffService' : key === 'actor' ? 'user' : key;
      out[key] = Array.isArray(rel)
        ? rel.map((r) => this.shape(relTable, r, nested))
        : rel && this.shape(relTable, rel, nested);
    }
    return out;
  }

  private model(table: string, idPrefix: string) {
    const rows = () => this.tables[table]!;
    const self = this;
    return {
      async findUnique(a: Row) {
        const r = rows().find((x) => self.match(table, x, a.where));
        return r ? self.shape(table, r, a.include ?? a.select) : null;
      },
      async findUniqueOrThrow(a: Row) {
        const r = rows().find((x) => self.match(table, x, a.where));
        if (!r) throw new Error(`${table} not found`);
        return self.shape(table, r, a.include ?? a.select);
      },
      async findFirst(a: Row) {
        const r = rows().find((x) => self.match(table, x, a.where));
        return r ? self.shape(table, r, a.include ?? a.select) : null;
      },
      async findMany(a: Row = {}) {
        let list = rows().filter((x) => self.match(table, x, a.where));
        const order = ([] as Row[]).concat(a.orderBy ?? []);
        list = [...list].sort((x, y) => {
          for (const o of order) {
            const [k, dir] = Object.entries(o)[0] as [string, string];
            const c = cmp(x[k], y[k]);
            if (c) return dir === 'desc' ? -c : c;
          }
          return 0;
        });
        if (a.skip) list = list.slice(a.skip);
        if (a.take) list = list.slice(0, a.take);
        return list.map((x) => self.shape(table, x, a.include ?? a.select));
      },
      async count(a: Row = {}) {
        return rows().filter((x) => self.match(table, x, a.where)).length;
      },
      async create(a: Row) {
        const data = { ...a.data };
        const nestedServices = data.services?.create as Row[] | undefined;
        delete data.services;
        if (violatesUnique(rows(), table, data)) throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'fake' });
        const row: Row = { id: data.id ?? newId(idPrefix), createdAt: new Date(), updatedAt: new Date(), ...defaults(table), ...data };
        if (table === 'staff') row.commissionRate = new Prisma.Decimal(data.commissionRate ?? 30);
        rows().push(row);
        for (const s of nestedServices ?? []) self.tables.staffService!.push({ staffId: row.id, assignedAt: new Date(), ...s });
        return self.shape(table, row, a.include ?? a.select);
      },
      async createMany(a: Row) {
        let count = 0;
        for (const d of a.data as Row[]) {
          // F5: like INSERT ... ON CONFLICT DO NOTHING on the table's unique key (skipDuplicates).
          if (violatesUnique(rows(), table, d)) {
            if (a.skipDuplicates) continue;
            throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'fake' });
          }
          rows().push({ id: newId(idPrefix), createdAt: new Date(), ...defaults(table), ...(table === 'staffService' ? { assignedAt: new Date() } : {}), ...d });
          count++;
        }
        return { count };
      },
      /** F5: only `_sum` is used (loyalty balance). */
      async aggregate(a: Row) {
        const list = rows().filter((x) => self.match(table, x, a.where));
        const _sum: Row = {};
        for (const f of Object.keys(a._sum ?? {})) _sum[f] = list.length ? list.reduce((s, x) => s + Number(x[f] ?? 0), 0) : null;
        return { _sum };
      },
      /** F5: loyalty settings row. */
      async upsert(a: Row) {
        const r = rows().find((x) => self.match(table, x, a.where));
        if (r) {
          Object.assign(r, a.update, { updatedAt: new Date() });
          return self.shape(table, r, a.include ?? a.select);
        }
        const row: Row = { createdAt: new Date(), updatedAt: new Date(), ...a.create };
        rows().push(row);
        return self.shape(table, row, a.include ?? a.select);
      },
      async update(a: Row) {
        const r = rows().find((x) => self.match(table, x, a.where));
        if (!r) throw new Error(`${table} not found for update`);
        for (const [k, v] of Object.entries(a.data)) {
          if (v === undefined) continue;
          if (v && typeof v === 'object' && 'increment' in v) {
            r[k] = Number(r[k] ?? 0) + Number((v as { increment: number }).increment);
            continue;
          }
          r[k] = table === 'staff' && k === 'commissionRate' ? new Prisma.Decimal(v as number) : v;
        }
        r.updatedAt = new Date();
        return self.shape(table, r, a.include ?? a.select);
      },
      async updateMany(a: Row) {
        const list = rows().filter((x) => self.match(table, x, a.where));
        for (const r of list) {
          for (const [k, v] of Object.entries(a.data as Row)) {
            if (v !== undefined) r[k] = v && typeof v === 'object' && 'increment' in v ? Number(r[k] ?? 0) + Number(v.increment) : v;
          }
        }
        return { count: list.length };
      },
      async delete(a: Row) {
        const r = rows().find((x) => self.match(table, x, a.where));
        if (!r) throw new Error(`${table} not found for delete`);
        this_tables(self)[table] = rows().filter((x) => x !== r);
        return r;
      },
      async deleteMany(a: Row) {
        const keep = rows().filter((x) => !self.match(table, x, a.where));
        const count = rows().length - keep.length;
        this_tables(self)[table] = keep;
        return { count };
      },
    };
  }

  user = this.model('user', 'usr');
  staff = this.model('staff', 'stf');
  /** Staff schedule writes check active future bookings (Batch 3c); booking tests replace this with their own model. */
  booking = this.model('booking', 'bk');
  staffService = this.model('staffService', 'ss');
  staffWeeklyShift = this.model('staffWeeklyShift', 'shift');
  staffScheduleException = this.model('staffScheduleException', 'exc');
  staffTimeOff = this.model('staffTimeOff', 'off');
  holiday = this.model('holiday', 'hol');
  notification = this.model('notification', 'ntf');
  auditLog = this.model('auditLog', 'aud');
  branch = this.model('branch', 'br');
  service = this.model('service', 'srv');
  /** F2: coupons applied at booking time and their redemptions. */
  coupon = this.model('coupon', 'cpn');
  couponRedemption = this.model('couponRedemption', 'red');
  /** F4: automatic discounts read when pricing a booking. */
  automaticDiscount = this.model('automaticDiscount', 'auto');
  /** F5: loyalty ledger and settings. */
  loyaltyTransaction = this.model('loyaltyTransaction', 'loy');
  loyaltySettings = this.model('loyaltySettings', 'lset');
  /** F6: wallet ledger. */
  walletTransaction = this.model('walletTransaction', 'wal');
  /** W2-F3: staff commissions (earned by the booking/payment services). */
  commission = this.model('commission', 'com');
  /** Blocked periods (read by availability). */
  blockedPeriod = this.model('blockedPeriod', 'blk');
  serviceBranchPrice = this.model('serviceBranchPrice', 'sbp');
  orderStage = this.model('orderStage', 'stg');
  paymentLink = this.model('paymentLink', 'pl');
  bookingStageChange = this.model('bookingStageChange', 'stc');
  gatewayRefund = this.model('gatewayRefund', 'grf');

  /** Row lock used by the services: returns the row if it exists. */
  async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    const sql = strings.join('?');
    if (/FROM staff WHERE id = \?/.test(sql)) return this.tables.staff!.some((s) => s.id === values[0]) ? [{ id: values[0] }] : [];
    if (/FROM users WHERE id = \?/.test(sql)) return this.tables.user!.some((u) => u.id === values[0]) ? [{ id: values[0] }] : [];
    if (/FROM branches WHERE id = \?/.test(sql)) return (this.tables.branch ?? []).filter((b) => b.id === values[0]).map((b) => ({ max_daily_bookings: (b.maxDailyBookings as number | null | undefined) ?? null }));
    if (/FROM coupons WHERE code = \?/.test(sql)) return this.tables.coupon!.filter((c) => c.code === values[0]).map((c) => ({ id: c.id }));
    if (/FROM bookings WHERE id = \?/.test(sql)) return this.tables.booking!.filter((b) => b.id === values[0]).map((b) => ({ id: b.id }));
    if (/FROM payment_links WHERE id = \?/.test(sql)) return (this.tables.paymentLink ?? []).filter((l) => l.id === values[0]).map((l) => ({ id: l.id }));
    throw new Error(`unexpected $queryRaw: ${sql}`);
  }
  async $executeRaw() {
    return 1; // advisory lock
  }
  async $transaction<T>(fn: (tx: FakePrisma) => Promise<T>): Promise<T> {
    // Snapshot so a thrown error rolls the "database" back, like a real transaction.
    const snapshot = snapshotTables(this.tables);
    try {
      return await fn(this);
    } catch (e) {
      this.tables = restoreTables(snapshot);
      throw e;
    }
  }
}

/** Unique keys enforced on create/createMany (mirrors the database constraints the code relies on). NULLs never clash. */
const UNIQUE_KEYS: Record<string, string[][]> = {
  loyaltyTransaction: [['bookingId', 'type'], ['paymentId']],
  walletTransaction: [['paymentId'], ['giftCardId'], ['bookingId']],
  gatewayRefund: [['paymentId']],
  giftCard: [['codeHash']],
  commission: [['bookingId']],
  /** W2-F4: like PostgreSQL, NULL branchId never clashes (the migration adds a partial index; the service also checks). */
  roleAssignment: [['userId', 'roleId', 'branchId']],
};
function violatesUnique(rows: Row[], table: string, d: Row): boolean {
  return (UNIQUE_KEYS[table] ?? []).some((key) => key.every((k) => d[k] != null) && rows.some((x) => key.every((k) => x[k] === d[k])));
}

function this_tables(p: FakePrisma): Tables {
  return p.tables;
}
function defaults(table: string): Row {
  switch (table) {
    case 'user': return { active: true, mustChangePassword: false, tokenVersion: 0, lastLoginAt: null, phone: null, email: null, passwordHash: null };
    case 'staff': return { userId: null, branchId: null, nameEn: null, phone: null, email: null, specialtyAr: null, bioAr: null, active: true, deactivatedAt: null };
    case 'staffScheduleException': return { cancelledAt: null, startTime: null, endTime: null, note: null };
    case 'staffTimeOff': return { cancelledAt: null, startTime: null, endTime: null, reason: null };
    case 'holiday': return { active: true, branchId: null, nameEn: null };
    case 'notification': return { readAt: null, data: null };
    case 'auditLog': return { before: null, after: null };
    case 'commission': return { status: 'EARNED', earnedAt: new Date(), paidAt: null, paidByUserId: null };
    case 'blockedPeriod': return { cancelledAt: null, reason: null };
    case 'gatewayRefund': return { status: 'PENDING', providerRefundId: null, round: 1, attempts: 0, nextAttemptAt: new Date(0), lastError: null, completedAt: null };
    case 'paymentLink': return { status: 'PENDING', lastChargeId: null, paidChargeId: null, paymentId: null, paidAt: null };
    default: return {};
  }
}
/** Deep copy for rollback: Decimal values are carried as strings (structuredClone would drop their prototype). */
function snapshotTables(t: Tables): Tables {
  const plain: Tables = {};
  for (const [k, rows] of Object.entries(t)) {
    // Row copies (Decimal values are immutable, so sharing them is safe); nested plain objects are cloned.
    plain[k] = rows.map((r) => Object.fromEntries(Object.entries(r).map(([f, v]) => [f, v instanceof Prisma.Decimal || v instanceof Date || v === null || typeof v !== 'object' ? v : structuredClone(v)])));
  }
  return plain;
}
function restoreTables(t: Tables): Tables {
  return t;
}
