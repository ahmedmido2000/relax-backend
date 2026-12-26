import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { normalizeSaudiMobile } from '../account/dto/account.dto.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import type { ContactMessage, ContactMessageReply, GiftCardOrder, Prisma, SiteContent } from '../generated/prisma/client.js';
import { GiftCardsService } from '../gift-cards/gift-cards.service.js';
import { GiftNotifier, type GiftNoticeResult } from '../notifications/gift-notifier.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { contentShapeErrors, emptyContent, liveBanners } from './content-shape.js';
import { bookingNumbers } from '../bookings/booking-number.js';
import {
  CONTENT_KEYS,
  type ContactMessageDto,
  type ContactMessageQueryDto,
  type ContentKey,
  type CreateContactMessageDto,
  type MyContactMessageDto,
  type ContactThreadEntryDto,
  type CreateGiftCardOrderDto,
  type GiftCardOrderDto,
  type GiftCardOrderQueryDto,
  type PutSiteContentDto,
  type SiteContentDto,
  type UpdateContactMessageDto,
  type UpdateGiftCardOrderDto,
} from './dto/site.dto.js';

/** Admin in-app notices (Arabic text stored, like the existing admin notifications). */
const ADMIN_NOTICES = {
  CONTACT_MESSAGE_RECEIVED: { titleAr: 'رسالة تواصل جديدة', bodyAr: 'وصلت رسالة جديدة من نموذج تواصل معنا في الموقع.' },
  COMPLAINT_RECEIVED: { titleAr: 'شكوى جديدة', bodyAr: 'وصلت شكوى جديدة من عميل تحتاج إلى متابعة.' },
  CONTACT_FOLLOWUP_RECEIVED: { titleAr: 'رد جديد من عميل', bodyAr: 'ردّ عميل على محادثة في صندوق الوارد.' },
  GIFT_CARD_ORDER_RECEIVED: { titleAr: 'طلب بطاقة إهداء جديد', bodyAr: 'وصل طلب بطاقة إهداء جديد من الموقع، ولم يُدفع بعد.' },
} as const;

/** Answer for honeypot submissions: looks like a success, nothing is stored. */
const DISCARDED = 'discarded';

/**
 * Site: contact form messages, gift card requests (paid online through payment-links, or collected by the admin, who then issues
 * the card through the gift-cards module and it is linked here) and editable storefront content.
 */
@Injectable()
export class SiteService {
  private readonly logger = new Logger(SiteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly giftCards: GiftCardsService,
    /** Gift notices to the buyer and the recipient (optional for unit tests). */
    @Optional() private readonly giftNotifier?: GiftNotifier,
    @Optional() @Inject(MAIL_PROVIDER) private readonly mail?: MailProvider,
  ) {}

  // ---------- Contact messages ----------

  async createContactMessage(dto: CreateContactMessageDto, user?: AuthUser): Promise<{ id: string }> {
    if (dto.website) return { id: DISCARDED };
    const customerId = user?.role === 'CLIENT' ? user.id : null;
    if (dto.bookingId) {
      const b = customerId ? await this.prisma.booking.findUnique({ where: { id: dto.bookingId }, select: { customerId: true } }) : null;
      if (!b || b.customerId !== customerId) throw new AppException(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    const row = await this.prisma.contactMessage.create({
      data: {
        customerId,
        kind: dto.kind ?? 'INQUIRY',
        bookingId: dto.bookingId ?? null,
        name: dto.name, phone: normalizeSaudiMobile(dto.phone), email: dto.email?.trim().toLowerCase() || null,
        subject: dto.subject?.trim() || null, message: dto.message,
      },
    });
    await this.notifyAdmins(row.kind === 'COMPLAINT' ? 'COMPLAINT_RECEIVED' : 'CONTACT_MESSAGE_RECEIVED', row.id);
    return { id: row.id };
  }

  async listContactMessages(query: ContactMessageQueryDto): Promise<ContactMessageDto[]> {
    const rows = await this.prisma.contactMessage.findMany({
      where: { status: query.status, kind: query.kind }, orderBy: { createdAt: 'desc' }, take: 500, include: WITH_THREAD,
    });
    const numbers = await bookingNumbers(this.prisma, rows.map((r) => r.bookingId));
    return rows.map((r) => toContactDto(r, numbers));
  }

  async listMyContactMessages(customerId: string): Promise<MyContactMessageDto[]> {
    const rows = await this.prisma.contactMessage.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 100, include: WITH_THREAD });
    return rows.map((r) => ({
      id: r.id, kind: r.kind, subject: r.subject, message: r.message, bookingId: r.bookingId, status: r.status, createdAt: r.createdAt.toISOString(),
      reply: r.reply, repliedAt: r.repliedAt?.toISOString() ?? null, thread: r.replies.map(toThreadEntry),
    }));
  }

  /**
   * The customer answers in the conversation of her own message: stored, the message goes back to NEW (unread in the
   * admin inbox) and admins are notified. Errors: CONTACT_MESSAGE_NOT_FOUND (404, also for someone else's message).
   */
  async customerFollowUp(customerId: string, id: string, body: string): Promise<MyContactMessageDto> {
    const existing = await this.prisma.contactMessage.findFirst({ where: { id, customerId } });
    if (!existing) throw new AppException(ErrorCode.CONTACT_MESSAGE_NOT_FOUND, HttpStatus.NOT_FOUND);
    await this.prisma.$transaction(async (tx) => {
      await tx.contactMessageReply.create({ data: { messageId: id, authorRole: 'CUSTOMER', authorUserId: customerId, body: body.trim() } });
      await tx.contactMessage.update({ where: { id }, data: { status: 'NEW' } });
    });
    await this.notifyAdmins('CONTACT_FOLLOWUP_RECEIVED', id, { kind: existing.kind });
    const mine = await this.listMyContactMessages(customerId);
    return mine.find((m) => m.id === id)!;
  }

  async updateContactMessage(actor: AuthUser, id: string, dto: UpdateContactMessageDto): Promise<ContactMessageDto> {
    const existing = await this.prisma.contactMessage.findUnique({ where: { id } });
    if (!existing) throw new AppException(ErrorCode.CONTACT_MESSAGE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const row = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.contactMessage.update({ where: { id }, data: { status: dto.status, adminNote: dto.adminNote }, include: WITH_THREAD });
      await this.audit.record(tx, {
        actorUserId: actor.id, action: 'CONTACT_MESSAGE_UPDATED', entityType: 'CONTACT_MESSAGE', entityId: id,
        before: { status: existing.status }, after: { status: updated.status },
      });
      return updated;
    });
    return toContactDto(row, await bookingNumbers(this.prisma, [row.bookingId]));
  }

  /**
   * Admin reply to a message or complaint: stored (the sender sees it in her account), status REPLIED, an in-app
   * notice when she has an account and an email when she left one. Errors: CONTACT_MESSAGE_NOT_FOUND (404).
   */
  async replyContactMessage(actor: AuthUser, id: string, reply: string): Promise<ContactMessageDto> {
    const existing = await this.prisma.contactMessage.findUnique({ where: { id } });
    if (!existing) throw new AppException(ErrorCode.CONTACT_MESSAGE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const text = reply.trim();
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.contactMessageReply.create({ data: { messageId: id, authorRole: 'ADMIN', authorUserId: actor.id, body: text } });
      const updated = await tx.contactMessage.update({ where: { id }, data: { reply: text, repliedAt: new Date(), status: 'REPLIED' }, include: WITH_THREAD });
      await this.audit.record(tx, {
        actorUserId: actor.id, action: 'CONTACT_MESSAGE_REPLIED', entityType: 'CONTACT_MESSAGE', entityId: id,
        before: { status: existing.status }, after: { status: 'REPLIED' },
      });
      if (existing.customerId) {
        await tx.notification.create({ data: {
          userId: existing.customerId, type: 'CUSTOMER_CONTACT_REPLY',
          titleAr: existing.kind === 'COMPLAINT' ? 'رد على شكواك' : 'رد على رسالتك',
          bodyAr: text.length > 180 ? `${text.slice(0, 180)}…` : text,
          data: { messageId: id },
        } });
      }
      return updated;
    });
    if (existing.email && this.mail?.sendNotification) {
      try {
        await this.mail.sendNotification({
          kind: 'CONTACT_REPLY', to: existing.email, recipientName: existing.name,
          subject: existing.kind === 'COMPLAINT' ? 'رد ليتس ريلاكس على شكواك' : 'رد ليتس ريلاكس على رسالتك',
          lines: [text, existing.subject ? `بخصوص: ${existing.subject}` : ''].filter(Boolean),
        });
      } catch (err) {
        this.logger.warn(`contact reply email failed: ${(err as Error).message}`);
      }
    }
    return toContactDto(row, await bookingNumbers(this.prisma, [row.bookingId]));
  }

  // ---------- Gift card orders ----------

  async createGiftCardOrder(dto: CreateGiftCardOrderDto, user?: AuthUser): Promise<{ id: string }> {
    if (dto.website) return { id: DISCARDED };
    const row = await this.prisma.giftCardOrder.create({
      data: {
        customerId: user?.role === 'CLIENT' ? user.id : null,
        amount: moneyFromApi(dto.amount),
        senderName: dto.senderName, senderPhone: normalizeSaudiMobile(dto.senderPhone),
        senderEmail: dto.senderEmail?.trim().toLowerCase() || null,
        recipientName: dto.recipientName,
        recipientPhone: dto.recipientPhone ? normalizeSaudiMobile(dto.recipientPhone) : null,
        message: dto.message?.trim() || null,
      },
    });
    await this.notifyAdmins('GIFT_CARD_ORDER_RECEIVED', row.id);
    return { id: row.id };
  }

  /** The signed-in customer's own requests (admin fields hidden). */
  async listMyGiftCardOrders(userId: string): Promise<GiftCardOrderDto[]> {
    const rows = await this.prisma.giftCardOrder.findMany({ where: { customerId: userId }, orderBy: { createdAt: 'desc' } });
    return rows.map((r) => ({ ...toGiftOrderDto(r), giftCardId: null, adminNote: null }));
  }

  async listGiftCardOrders(query: GiftCardOrderQueryDto): Promise<GiftCardOrderDto[]> {
    const rows = await this.prisma.giftCardOrder.findMany({ where: { status: query.status }, orderBy: { createdAt: 'desc' }, take: 500 });
    return rows.map(toGiftOrderDto);
  }

  async updateGiftCardOrder(actor: AuthUser, id: string, dto: UpdateGiftCardOrderDto): Promise<GiftCardOrderDto> {
    const existing = await this.ownGiftOrder(id);
    if (dto.status === 'CANCELLED' && existing.status !== 'REQUESTED') {
      throw new AppException(ErrorCode.GIFT_CARD_ORDER_INVALID_TRANSITION, HttpStatus.CONFLICT, { from: existing.status, to: dto.status });
    }
    const row = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.giftCardOrder.update({ where: { id }, data: { status: dto.status, adminNote: dto.adminNote } });
      await this.audit.record(tx, {
        actorUserId: actor.id, action: 'GIFT_CARD_ORDER_UPDATED', entityType: 'GIFT_CARD_ORDER', entityId: id,
        before: { status: existing.status }, after: { status: updated.status },
      });
      return updated;
    });
    return toGiftOrderDto(row);
  }

  /**
   * After the admin has collected payment: issues a gift card for the order's amount (gift-cards module: code,
   * 12-month expiry, audit) and links it. Returns the order plus the new card's code, shown to the admin once.
   */
  async issueGiftCard(actor: AuthUser, id: string): Promise<GiftCardOrderDto & { code: string } & Partial<GiftNoticeResult>> {
    const order = await this.ownGiftOrder(id);
    if (order.status !== 'REQUESTED') {
      throw new AppException(ErrorCode.GIFT_CARD_ORDER_INVALID_TRANSITION, HttpStatus.CONFLICT, { from: order.status, to: 'ISSUED' });
    }
    const card = await this.giftCards.create(actor, { amount: moneyToApi(order.amount), note: `طلب من الموقع ${order.id}` });
    // Conditional update: a concurrent second issue loses here (the extra card stays unlinked and is visible to the admin).
    const { count } = await this.prisma.giftCardOrder.updateMany({ where: { id, status: 'REQUESTED' }, data: { status: 'ISSUED', giftCardId: card.id } });
    if (!count) throw new AppException(ErrorCode.GIFT_CARD_ORDER_INVALID_TRANSITION, HttpStatus.CONFLICT, { to: 'ISSUED' });
    await this.audit.record(this.prisma, {
      actorUserId: actor.id, action: 'GIFT_CARD_ORDER_ISSUED', entityType: 'GIFT_CARD_ORDER', entityId: id, after: { giftCardId: card.id },
    });
    const notices = await this.giftNotifier?.issued({
      orderId: order.id, customerId: order.customerId, senderName: order.senderName, senderEmail: order.senderEmail, senderPhone: order.senderPhone,
      recipientName: order.recipientName, recipientPhone: order.recipientPhone, message: order.message,
      amount: moneyToApi(order.amount), code: card.code, codeLast4: card.codeLast4, expiresOn: card.expiresOn,
    });
    return { ...toGiftOrderDto(await this.ownGiftOrder(id)), code: card.code, ...notices };
  }

  private async ownGiftOrder(id: string): Promise<GiftCardOrder> {
    const row = await this.prisma.giftCardOrder.findUnique({ where: { id } });
    if (!row) throw new AppException(ErrorCode.GIFT_CARD_ORDER_NOT_FOUND, HttpStatus.NOT_FOUND);
    return row;
  }

  // ---------- Content ----------

  /** `publicView`: banners are reduced to the live ones (active, inside their dates). Admins see everything. */
  async listContent(publicView = true, now: Date = new Date()): Promise<SiteContentDto[]> {
    const rows = await this.prisma.siteContent.findMany({ where: { key: { in: [...CONTENT_KEYS] } }, orderBy: { key: 'asc' } });
    return rows.map((r) => publicContent(toContentDto(r), publicView, now));
  }

  async getContent(key: string, publicView = true, now: Date = new Date()): Promise<SiteContentDto> {
    if (!(CONTENT_KEYS as readonly string[]).includes(key)) throw new AppException(ErrorCode.CONTENT_NOT_FOUND, HttpStatus.NOT_FOUND);
    const row = await this.prisma.siteContent.findUnique({ where: { key } });
    // A page nobody has saved yet is not an error: 404 is for unknown keys only.
    if (!row) return { key: key as ContentKey, bodyAr: emptyContent(key as ContentKey), bodyEn: null, updatedAt: null };
    return publicContent(toContentDto(row), publicView, now);
  }

  async putContent(actor: AuthUser, key: string, dto: PutSiteContentDto): Promise<SiteContentDto> {
    if (!(CONTENT_KEYS as readonly string[]).includes(key)) throw new AppException(ErrorCode.CONTENT_NOT_FOUND, HttpStatus.NOT_FOUND);
    const k = key as ContentKey;
    const fields = [
      ...contentShapeErrors(k, dto.bodyAr).map((f) => `bodyAr.${f}`),
      ...(dto.bodyEn ? contentShapeErrors(k, dto.bodyEn).map((f) => `bodyEn.${f}`) : []),
    ];
    if (fields.length) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: fields.map((field) => ({ field, errors: ['shape'] })) });
    }
    const row = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.siteContent.upsert({
        where: { key },
        create: { key, bodyAr: dto.bodyAr as Prisma.InputJsonValue, bodyEn: (dto.bodyEn ?? undefined) as Prisma.InputJsonValue | undefined },
        update: { bodyAr: dto.bodyAr as Prisma.InputJsonValue, bodyEn: dto.bodyEn === undefined ? undefined : ((dto.bodyEn ?? null) as Prisma.InputJsonValue) },
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'SITE_CONTENT_UPDATED', entityType: 'SITE_CONTENT', entityId: key });
      return saved;
    });
    return toContentDto(row);
  }

  /** In-app notification to every active admin (no personal data in the notification itself). */
  private async notifyAdmins(type: keyof typeof ADMIN_NOTICES, entityId: string, extra: Record<string, string> = {}): Promise<void> {
    try {
      const admins = await this.prisma.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } });
      if (!admins.length) return;
      const n = ADMIN_NOTICES[type];
      await this.prisma.notification.createMany({ data: admins.map((a) => ({ userId: a.id, type, titleAr: n.titleAr, bodyAr: n.bodyAr, data: { id: entityId, ...extra } })) });
    } catch (err) {
      // A notification failure must never lose the customer's submission.
      this.logger.warn(`admin notification failed: ${(err as Error).message}`);
    }
  }
}

const WITH_THREAD = { replies: { orderBy: { createdAt: 'asc' as const } } };
const toThreadEntry = (e: ContactMessageReply): ContactThreadEntryDto => ({
  id: e.id, authorRole: e.authorRole === 'CUSTOMER' ? 'CUSTOMER' : 'ADMIN', body: e.body, createdAt: e.createdAt.toISOString(),
});

const toContactDto = (r: ContactMessage & { replies: ContactMessageReply[] }, numbers: Map<string, number>): ContactMessageDto => ({
  orderNumber: (r.bookingId ? numbers.get(r.bookingId) : null) ?? null,
  id: r.id, name: r.name, phone: r.phone, email: r.email, subject: r.subject, message: r.message,
  status: r.status, adminNote: r.adminNote, customerId: r.customerId, kind: r.kind, bookingId: r.bookingId, createdAt: r.createdAt.toISOString(),
  reply: r.reply, repliedAt: r.repliedAt?.toISOString() ?? null, thread: r.replies.map(toThreadEntry),
});

function publicContent(c: SiteContentDto, publicView: boolean, now: Date): SiteContentDto {
  if (!publicView || c.key !== 'banners') return c;
  return { ...c, bodyAr: liveBanners(c.bodyAr, now) as Record<string, unknown>, bodyEn: c.bodyEn ? (liveBanners(c.bodyEn, now) as Record<string, unknown>) : null };
}

const toGiftOrderDto = (r: GiftCardOrder): GiftCardOrderDto => ({
  id: r.id, amount: moneyToApi(r.amount), senderName: r.senderName, senderPhone: r.senderPhone, senderEmail: r.senderEmail,
  recipientName: r.recipientName, recipientPhone: r.recipientPhone, message: r.message, status: r.status,
  giftCardId: r.giftCardId, adminNote: r.adminNote, paidAt: r.paidAt?.toISOString() ?? null, paidMethod: r.paidMethod, createdAt: r.createdAt.toISOString(),
});

const toContentDto = (r: SiteContent): SiteContentDto => ({
  key: r.key as ContentKey, bodyAr: r.bodyAr as Record<string, unknown>, bodyEn: (r.bodyEn as Record<string, unknown> | null) ?? null,
  updatedAt: r.updatedAt.toISOString(),
});
