import { HttpStatus, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { branchScope, type BranchScope } from '../rbac/access.js';
import { sniffImage } from '../site/uploads.js';
import { assertAnyVisitInScope, visitsInScope } from './orders.service.js';

/** Max size of an order document. */
export const MAX_ORDER_DOCUMENT_BYTES = 10 * 1024 * 1024;
/** Private folder for order documents (never served statically). */
export const privateUploadsDir = (): string => path.resolve(process.env.PRIVATE_UPLOADS_DIR ?? 'private-uploads');

/** Audit fields safe to show in the order log (no contact details, tokens or free-form payloads). */
const SAFE_KEYS = ['amount', 'method', 'status', 'points', 'reason', 'invoiceNumber', 'total', 'amountSar', 'needsReview', 'from', 'to', 'fromStatus', 'toStatus', 'stage'] as const;

export interface OrderLogEntry { id: string; at: string; action: string; entityType: string; actorName: string | null; details: Record<string, unknown> }
export interface OrderLogDto {
  activity: OrderLogEntry[];
  notifications: { id: string; at: string; type: string; titleAr: string; bodyAr: string; read: boolean; emailed: boolean }[];
  notes: { id: string; at: string; body: string; authorName: string | null }[];
  documents: { id: string; at: string; fileName: string; contentType: string; bytes: number; uploadedByName: string | null }[];
}

/** PDF, JPEG, PNG or WebP by content (the client's type and file name are never trusted). */
export function sniffDocument(buf: Buffer): { ext: string; contentType: string } | null {
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '%PDF-') return { ext: 'pdf', contentType: 'application/pdf' };
  return sniffImage(buf);
}

/** Multer reads multipart file names as Latin-1; browsers send UTF-8. Undo that when the bytes form valid UTF-8. */
export function decodeUploadName(name: string | undefined): string | undefined {
  if (!name || /[^\u0000-\u00ff]/.test(name)) return name;
  const utf8 = Buffer.from(name, 'latin1').toString('utf8');
  return utf8.includes('\uFFFD') ? name : utf8;
}

/** Display name only: no path parts or control characters, at most 150 characters. */
export function cleanFileName(name: string | undefined, ext: string): string {
  const base = (name ?? '').split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '').trim().slice(0, 150);
  return base || `document.${ext}`;
}

@Injectable()
export class OrderLogService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  private async order(id: string, scope: BranchScope | undefined) {
    const o = await this.prisma.order.findUnique({ where: { id }, select: { id: true, bookings: { select: { id: true, branchId: true } }, payments: { select: { id: true, bookingId: true } } } });
    if (!o) throw new AppException(ErrorCode.ORDER_NOT_FOUND, HttpStatus.NOT_FOUND);
    assertAnyVisitInScope(o.bookings, scope);
    const bookings = visitsInScope(o.bookings, scope);
    const visible = new Set(bookings.map((b) => b.id));
    return { id: o.id, bookings, payments: o.payments.filter((p) => visible.has(p.bookingId)), partial: bookings.length < o.bookings.length };
  }

  /**
   * Everything that happened to the order and its visits, newest first. A branch-scoped caller gets the visits of her
   * branches only; when the order also has visits elsewhere, order-level entries (which carry whole-order amounts) are left out.
   */
  async log(id: string, scope?: BranchScope): Promise<OrderLogDto> {
    const o = await this.order(id, scope);
    const bookingIds = o.bookings.map((b) => b.id);
    const links = await this.prisma.paymentLink.findMany({ where: { OR: [...(o.partial ? [] : [{ orderId: id }]), { bookingId: { in: bookingIds } }] }, select: { id: true } });
    const paymentIds = [...new Set([...o.payments.map((p) => p.id), ...(await this.prisma.payment.findMany({ where: { bookingId: { in: bookingIds } }, select: { id: true } })).map((p) => p.id)])];
    const [audits, notifications, notes, documents] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: { OR: [
          ...(o.partial ? [] : [{ entityType: 'ORDER' as const, entityId: id }]),
          { entityType: 'BOOKING', entityId: { in: bookingIds } },
          { entityType: 'PAYMENT', entityId: { in: paymentIds } },
          { entityType: 'PAYMENT_LINK', entityId: { in: links.map((l) => l.id) } },
        ] },
        orderBy: { createdAt: 'desc' }, take: 300, include: { actor: { select: { name: true } } },
      }),
      bookingIds.length === 0 ? [] : this.prisma.notification.findMany({
        where: { OR: bookingIds.map((b) => ({ data: { path: ['bookingId'], equals: b } })) }, orderBy: { createdAt: 'desc' }, take: 200,
      }),
      this.prisma.orderNote.findMany({ where: { orderId: id }, orderBy: { createdAt: 'desc' } }),
      this.prisma.orderDocument.findMany({ where: { orderId: id }, orderBy: { createdAt: 'desc' } }),
    ]);
    const people = await this.prisma.user.findMany({ where: { id: { in: [...notes.map((n) => n.authorUserId), ...documents.map((d) => d.uploadedByUserId)] } }, select: { id: true, name: true } });
    const nameOf = (uid: string) => people.find((p) => p.id === uid)?.name ?? null;
    return {
      activity: audits.map((a) => {
        const after = (a.after && typeof a.after === 'object' && !Array.isArray(a.after) ? a.after : {}) as Record<string, unknown>;
        const details: Record<string, unknown> = {};
        for (const k of SAFE_KEYS) if (after[k] !== undefined && (typeof after[k] !== 'object' || after[k] === null)) details[k] = after[k];
        return { id: a.id, at: a.createdAt.toISOString(), action: a.action, entityType: a.entityType, actorName: a.actor?.name ?? null, details };
      }),
      notifications: notifications.map((n) => ({ id: n.id, at: n.createdAt.toISOString(), type: n.type, titleAr: n.titleAr, bodyAr: n.bodyAr, read: !!n.readAt, emailed: !!n.emailSentAt })),
      notes: notes.map((n) => ({ id: n.id, at: n.createdAt.toISOString(), body: n.body, authorName: nameOf(n.authorUserId) })),
      documents: documents.map((d) => ({ id: d.id, at: d.createdAt.toISOString(), fileName: d.fileName, contentType: d.contentType, bytes: d.bytes, uploadedByName: nameOf(d.uploadedByUserId) })),
    };
  }

  async addNote(actor: AuthUser, id: string, body: string): Promise<OrderLogDto> {
    const scope = branchScope(actor.access, 'bookings:update');
    await this.order(id, scope);
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.orderNote.create({ data: { orderId: id, authorUserId: actor.id, body: body.trim() } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_NOTE_ADDED', entityType: 'ORDER', entityId: id, after: { noteId: n.id } });
    });
    return this.log(id, scope);
  }

  async addDocument(actor: AuthUser, id: string, file: { buffer: Buffer; originalname?: string } | undefined): Promise<OrderLogDto> {
    const scope = branchScope(actor.access, 'bookings:update');
    await this.order(id, scope);
    const buf = file?.buffer;
    if (!buf?.length || buf.length > MAX_ORDER_DOCUMENT_BYTES) throw new AppException(ErrorCode.UPLOAD_INVALID_FILE, HttpStatus.BAD_REQUEST, { maxBytes: MAX_ORDER_DOCUMENT_BYTES });
    const kind = sniffDocument(buf);
    if (!kind) throw new AppException(ErrorCode.UPLOAD_INVALID_FILE, HttpStatus.BAD_REQUEST, { allowed: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'] });
    const storedName = `${randomBytes(16).toString('hex')}.${kind.ext}`;
    const dir = path.join(privateUploadsDir(), 'orders');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, storedName), buf, { flag: 'wx' });
    await this.prisma.$transaction(async (tx) => {
      const d = await tx.orderDocument.create({
        data: { orderId: id, fileName: cleanFileName(decodeUploadName(file?.originalname), kind.ext), storedName, contentType: kind.contentType, bytes: buf.length, uploadedByUserId: actor.id },
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_DOCUMENT_ADDED', entityType: 'ORDER', entityId: id, after: { documentId: d.id } });
    });
    return this.log(id, scope);
  }

  async readDocument(id: string, documentId: string, scope?: BranchScope): Promise<{ fileName: string; contentType: string; data: Buffer }> {
    await this.order(id, scope);
    const d = await this.prisma.orderDocument.findFirst({ where: { id: documentId, orderId: id } });
    if (!d) throw new AppException(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    return { fileName: d.fileName, contentType: d.contentType, data: await readFile(path.join(privateUploadsDir(), 'orders', d.storedName)) };
  }
}
