import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Db } from '../audit/audit.service.js';
import { asLocale } from '../common/locale.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from './notifications.service.js';
import { DEFAULT_TEMPLATES, fillTemplate, type TemplateText } from './notification-templates.js';
import { NotificationTemplatesService } from './notification-templates.service.js';
import { MessagingService } from '../messaging/messaging.service.js';
import { WhatsAppService } from '../whatsapp/whatsapp.service.js';

/** Customer-facing lifecycle events (P7). Staff notifications (W2) are separate and unchanged. */
export type CustomerEventKind =
  | 'BOOKING_CREATED'
  | 'BOOKING_CONFIRMED'
  | 'BOOKING_CANCELLED'
  | 'BOOKING_COMPLETED'
  | 'BOOKING_ON_THE_WAY'
  | 'BOOKING_RESCHEDULED'
  | 'BOOKING_STAFF_CHANGED'
  | 'BOOKING_REMINDER'
  | 'BOOKING_EXPIRED'
  | 'PAYMENT_CONFIRMED'
  | 'PAYMENT_REJECTED'
  | 'PAYMENT_REFUNDED';

/** Where refunded money goes: the card or Tabby account that paid, or the wallet. */
export type RefundDestination = 'CARD' | 'TABBY' | 'WALLET';

export interface CustomerEvent {
  kind: CustomerEventKind;
  customerId: string;
  bookingId: string;
  serviceNameAr: string;
  date: string;
  startTime: string;
  paymentId?: string;
  /** SAR amount for payment events. */
  amount?: number;
  /** Cancellation fee percent (cancellation by the customer) or rejection reason. */
  feePercent?: number | null;
  /** SAR returned to the wallet on cancellation (paid minus the fee). */
  refunded?: number | null;
  /** SAR on its way back to the card or Tabby account that paid online. */
  refundedOnline?: number | null;
  /** Destination of refundedOnline, or of a PAYMENT_REFUNDED amount. */
  refundTo?: RefundDestination;
  reason?: string | null;
}

const fmtAmount = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(2)} ر.س`;
const fmtAmountEn = (n: number) => `SAR ${Number.isInteger(n) ? n : n.toFixed(2)}`;

const DEST_AR: Record<RefundDestination, string> = { CARD: 'إلى البطاقة التي دفعت بها', TABBY: 'إلى حسابك في تابي', WALLET: 'إلى محفظتك' };
const DEST_EN: Record<RefundDestination, string> = { CARD: 'to the card you paid with', TABBY: 'to your Tabby account', WALLET: 'to your wallet' };
const NOTE_AR: Record<RefundDestination, string> = {
  CARD: ' قد يستغرق ظهور المبلغ في حسابك عدة أيام عمل حسب البنك.', TABBY: ' ستجد تحديث الأقساط في تطبيق تابي.', WALLET: '',
};
const NOTE_EN: Record<RefundDestination, string> = {
  CARD: ' It may take a few business days to appear, depending on your bank.', TABBY: ' Your updated instalments are in the Tabby app.', WALLET: '',
};

/** Why the system cancelled a booking nobody confirmed; stored on the booking and told to the customer. */
export const EXPIRED_START_REASON = 'انتهى وقت الموعد قبل تأكيد الحجز';
export const EXPIRED_TTL_REASON = 'لم يتم تأكيد الحجز خلال المدة المحددة';
const SYSTEM_REASON_EN: Record<string, string> = {
  [EXPIRED_START_REASON]: 'the appointment time passed before the booking was confirmed',
  [EXPIRED_TTL_REASON]: 'the booking was not confirmed in time',
};

/** Dashboard overrides for one event (null part = built-in text). */
export type TemplateOverride = Partial<Record<keyof TemplateText, string | null>> | null | undefined;

/** The customer's booking page (rating lives there). Absolute with MAIL_LINK_BASE_URL, site-relative otherwise. */
export function reviewLink(bookingId: string): string {
  const base = (process.env.MAIL_LINK_BASE_URL ?? '').trim().replace(/\/+$/, '');
  return `${base}/client/bookings?review=${encodeURIComponent(bookingId)}`;
}

function varsAr(e: CustomerEvent): Record<string, string> {
  return {
    review_link: reviewLink(e.bookingId),
    service: e.serviceNameAr, date: e.date, time: e.startTime,
    fee_note: (e.feePercent ? ` رسوم الإلغاء ${e.feePercent}% حسب السياسة.` : '') + (e.refunded ? ` تمت إعادة ${fmtAmount(e.refunded)} إلى محفظتك.` : '')
      + (e.refundedOnline ? ` سيُعاد ${fmtAmount(e.refundedOnline)} ${DEST_AR[e.refundTo ?? 'CARD']}.` : ''),
    destination: DEST_AR[e.refundTo ?? 'CARD'], refund_note: NOTE_AR[e.refundTo ?? 'CARD'],
    amount: fmtAmount(e.amount ?? 0),
    reason_note: e.reason ? ` السبب: ${e.reason}` : '',
  };
}

/** Arabic title/body (in-app) and subject/lines (email) for each event; `o` = dashboard text, if any. */
export function customerMessage(e: CustomerEvent, o?: TemplateOverride): { titleAr: string; bodyAr: string } {
  const d = DEFAULT_TEMPLATES[e.kind];
  const v = varsAr(e);
  return { titleAr: fillTemplate(o?.titleAr || d.titleAr, v), bodyAr: fillTemplate(o?.bodyAr || d.bodyAr, v) };
}

/** English title/body for each event; `serviceName` is the English service or package name (Arabic if none). */
export function customerMessageEn(e: CustomerEvent, serviceName: string, o?: TemplateOverride): { title: string; body: string } {
  const d = DEFAULT_TEMPLATES[e.kind];
  const v = {
    service: serviceName, date: e.date, time: e.startTime, review_link: reviewLink(e.bookingId),
    fee_note: (e.feePercent ? ` A ${e.feePercent}% cancellation fee applies under the policy.` : '') + (e.refunded ? ` ${fmtAmountEn(e.refunded)} was returned to your wallet.` : '')
      + (e.refundedOnline ? ` ${fmtAmountEn(e.refundedOnline)} will be returned ${DEST_EN[e.refundTo ?? 'CARD']}.` : ''),
    destination: DEST_EN[e.refundTo ?? 'CARD'], refund_note: NOTE_EN[e.refundTo ?? 'CARD'],
    amount: fmtAmountEn(e.amount ?? 0),
    reason_note: e.reason ? ` Reason: ${SYSTEM_REASON_EN[e.reason] ?? e.reason}` : '',
  };
  return { title: fillTemplate(o?.titleEn || d.titleEn, v), body: fillTemplate(o?.bodyEn || d.bodyEn, v) };
}

/** English name of the booked service or package; falls back to the Arabic name stored on the booking. */
async function englishServiceName(db: Db, e: CustomerEvent): Promise<string> {
  const b = await db.booking.findUnique({ where: { id: e.bookingId }, select: { serviceId: true, packageId: true } });
  if (!b) return e.serviceNameAr;
  const row = b.packageId
    ? await db.servicePackage.findUnique({ where: { id: b.packageId }, select: { nameEn: true } })
    : await db.service.findUnique({ where: { id: b.serviceId }, select: { nameEn: true } });
  return row?.nameEn?.trim() || e.serviceNameAr;
}

/**
 * P7: customer notifications for booking and payment events.
 * - `record(tx, event)`: in-app notification written in the SAME transaction as the state change, so it exists exactly
 *   when the change commits (the callers' conditional updates make each transition happen once -> no duplicates).
 * - `email(event)`: call only AFTER the transaction committed. Goes through the existing mail abstraction to active,
 *   email-verified customers; never throws (a delivery failure never affects the booking/payment) and logs only the
 *   event kind (no address, name or content).
 */
@Injectable()
export class CustomerNotifier {
  private readonly logger = new Logger(CustomerNotifier.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
    /** Dashboard on/off and custom text per event; optional for unit tests (built-in text, all on). */
    @Optional() private readonly templates?: NotificationTemplatesService,
    /** WhatsApp Lite (optional; skipped when not linked). */
    @Optional() private readonly whatsapp?: WhatsAppService,
    /** SMS and official WhatsApp (optional; idle until the client's keys are set). */
    @Optional() private readonly messaging?: MessagingService,
  ) {}

  async record(tx: Db, event: CustomerEvent): Promise<void> {
    const t = await this.templates?.effective(event.kind);
    if (t && !t.enabled) return;
    const { titleAr, bodyAr } = customerMessage(event, t);
    const en = customerMessageEn(event, await englishServiceName(tx, event), t);
    await this.notifications.notify(tx, event.customerId, {
      type: `CUSTOMER_${event.kind}`,
      titleAr,
      bodyAr,
      titleEn: en.title,
      bodyEn: en.body,
      data: { bookingId: event.bookingId, ...(event.paymentId ? { paymentId: event.paymentId } : {}) },
    });
  }

  /** After the commit: email and WhatsApp (each when available). Kept under its old name for the callers. */
  async email(event: CustomerEvent): Promise<void> {
    try {
      const t = await this.templates?.effective(event.kind);
      if (t && !t.enabled) return;
      const user = await this.prisma.user.findUnique({ where: { id: event.customerId } });
      if (!user || !user.active || user.role !== 'CLIENT') return;
      const locale = asLocale(user.locale);
      if (this.whatsapp && user.phone && (t?.whatsappEnabled ?? true)) {
        const msg = locale === 'en'
          ? customerMessageEn(event, await englishServiceName(this.prisma, event), t)
          : (({ titleAr, bodyAr }) => ({ title: titleAr, body: bodyAr }))(customerMessage(event, t));
        this.whatsapp.enqueue(user.phone, `*${msg.title}*\n${msg.body}`);
      }
      if (this.messaging && user.phone && (t?.smsEnabled || t?.whatsappCloudEnabled)) {
        const msg = locale === 'en'
          ? customerMessageEn(event, await englishServiceName(this.prisma, event), t)
          : (({ titleAr, bodyAr }) => ({ title: titleAr, body: bodyAr }))(customerMessage(event, t));
        const text = `${msg.title}\n${msg.body}`;
        if (t?.smsEnabled) await this.messaging.send({ channel: 'SMS', to: user.phone, text, kind: event.kind, userId: user.id });
        if (t?.whatsappCloudEnabled) await this.messaging.send({ channel: 'WHATSAPP_CLOUD', to: user.phone, text, kind: event.kind, userId: user.id });
      }
      if (!this.mail.sendNotification || !user.email || !user.emailVerifiedAt) return;
      if (locale === 'en') {
        const { title, body } = customerMessageEn(event, await englishServiceName(this.prisma, event), t);
        await this.mail.sendNotification({ kind: event.kind, to: user.email, recipientName: user.name, subject: `${title} - Let's Relax`, lines: [body], locale });
        return;
      }
      const { titleAr, bodyAr } = customerMessage(event, t);
      await this.mail.sendNotification({ kind: event.kind, to: user.email, recipientName: user.name, subject: `${titleAr} - ليتس ريلاكس`, lines: [bodyAr], locale });
    } catch {
      this.logger.error(`Customer ${event.kind} email could not be sent.`);
    }
  }
}
