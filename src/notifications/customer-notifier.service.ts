import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Db } from '../audit/audit.service.js';
import { asLocale } from '../common/locale.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from './notifications.service.js';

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
  | 'PAYMENT_REJECTED';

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
  reason?: string | null;
}

const fmtAmount = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(2)} ر.س`;

/** Arabic title/body (in-app) and subject/lines (email) for each event. */
export function customerMessage(e: CustomerEvent): { titleAr: string; bodyAr: string } {
  const when = `${e.serviceNameAr} يوم ${e.date} الساعة ${e.startTime}`;
  switch (e.kind) {
    case 'BOOKING_CREATED':
      return { titleAr: 'تم استلام حجزك', bodyAr: `استلمنا حجزك: ${when}. طلبك بانتظار تأكيد الفريق، وسنتواصل معك لو احتجنا نعدّل الموعد.` };
    case 'BOOKING_CONFIRMED':
      return { titleAr: 'تم تأكيد حجزك', bodyAr: `تم تأكيد حجزك: ${when}.` };
    case 'BOOKING_CANCELLED':
      return {
        titleAr: 'تم إلغاء الحجز',
        bodyAr: `تم إلغاء حجزك: ${when}.${e.feePercent ? ` رسوم الإلغاء ${e.feePercent}% حسب السياسة.` : ''}`,
      };
    case 'BOOKING_COMPLETED':
      return { titleAr: 'شكراً لزيارتك', bodyAr: `اكتملت جلستك: ${when}. نتمنى أن تكون تجربة مريحة.` };
    case 'BOOKING_REMINDER':
      return { titleAr: 'تذكير بموعدك', bodyAr: `نذكّرك بموعدك: ${when}. الأخصائية هتوصلك في الميعاد.` };
    case 'BOOKING_EXPIRED':
      return { titleAr: 'تم إلغاء الحجز تلقائياً', bodyAr: `تم إلغاء حجزك لأنه لم يُؤكَّد في الوقت المحدد: ${when}. تقدرين تحجزين موعداً جديداً في أي وقت.` };
    case 'BOOKING_ON_THE_WAY':
      return { titleAr: 'الأخصائية في الطريق إليكِ', bodyAr: `الأخصائية في طريقها لموعدك: ${when}.` };
    case 'BOOKING_RESCHEDULED':
      return { titleAr: 'تم تعديل موعد حجزك', bodyAr: `موعدك الجديد: ${when}.` };
    case 'BOOKING_STAFF_CHANGED':
      return { titleAr: 'تم تغيير الأخصائية', bodyAr: `تم إسناد أخصائية أخرى لحجزك: ${when}.` };
    case 'PAYMENT_CONFIRMED':
      return { titleAr: 'تم تأكيد الدفعة', bodyAr: `تم تأكيد استلام ${fmtAmount(e.amount ?? 0)} لحجز ${when}.` };
    case 'PAYMENT_REJECTED':
      return {
        titleAr: 'تعذر تأكيد الدفعة',
        bodyAr: `لم نتمكن من تأكيد دفعة ${fmtAmount(e.amount ?? 0)} لحجز ${when}.${e.reason ? ` السبب: ${e.reason}` : ''}`,
      };
  }
}

const fmtAmountEn = (n: number) => `SAR ${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** English title/body for each event; `serviceName` is the English service or package name (Arabic if none). */
export function customerMessageEn(e: CustomerEvent, serviceName: string): { title: string; body: string } {
  const when = `${serviceName} on ${e.date} at ${e.startTime}`;
  switch (e.kind) {
    case 'BOOKING_CREATED':
      return { title: 'We received your booking', body: `We received your booking: ${when}. It's awaiting confirmation from our team, and we'll contact you if the time needs to change.` };
    case 'BOOKING_CONFIRMED':
      return { title: 'Your booking is confirmed', body: `Your booking is confirmed: ${when}.` };
    case 'BOOKING_CANCELLED':
      return { title: 'Booking cancelled', body: `Your booking was cancelled: ${when}.${e.feePercent ? ` A ${e.feePercent}% cancellation fee applies under the policy.` : ''}` };
    case 'BOOKING_COMPLETED':
      return { title: 'Thank you for your visit', body: `Your session is complete: ${when}. We hope you enjoyed it.` };
    case 'BOOKING_REMINDER':
      return { title: 'Appointment reminder', body: `A reminder of your appointment: ${when}. Your specialist will arrive on time.` };
    case 'BOOKING_EXPIRED':
      return { title: 'Booking cancelled automatically', body: `Your booking was cancelled because it wasn't confirmed in time: ${when}. You can book a new time whenever you like.` };
    case 'BOOKING_ON_THE_WAY':
      return { title: 'Your specialist is on the way', body: `Your specialist is on her way to your appointment: ${when}.` };
    case 'BOOKING_RESCHEDULED':
      return { title: 'Your booking time changed', body: `Your new appointment: ${when}.` };
    case 'BOOKING_STAFF_CHANGED':
      return { title: 'Your specialist changed', body: `Another specialist has been assigned to your booking: ${when}.` };
    case 'PAYMENT_CONFIRMED':
      return { title: 'Payment confirmed', body: `We confirmed receipt of ${fmtAmountEn(e.amount ?? 0)} for your booking: ${when}.` };
    case 'PAYMENT_REJECTED':
      return {
        title: "We couldn't confirm your payment",
        body: `We couldn't confirm the payment of ${fmtAmountEn(e.amount ?? 0)} for your booking: ${when}.${e.reason ? ` Reason: ${e.reason}` : ''}`,
      };
  }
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
  ) {}

  async record(tx: Db, event: CustomerEvent): Promise<void> {
    const { titleAr, bodyAr } = customerMessage(event);
    const en = customerMessageEn(event, await englishServiceName(tx, event));
    await this.notifications.notify(tx, event.customerId, {
      type: `CUSTOMER_${event.kind}`,
      titleAr,
      bodyAr,
      titleEn: en.title,
      bodyEn: en.body,
      data: { bookingId: event.bookingId, ...(event.paymentId ? { paymentId: event.paymentId } : {}) },
    });
  }

  async email(event: CustomerEvent): Promise<void> {
    try {
      if (!this.mail.sendNotification) return;
      const user = await this.prisma.user.findUnique({ where: { id: event.customerId } });
      if (!user || !user.active || user.role !== 'CLIENT' || !user.email || !user.emailVerifiedAt) return;
      const locale = asLocale(user.locale);
      if (locale === 'en') {
        const { title, body } = customerMessageEn(event, await englishServiceName(this.prisma, event));
        await this.mail.sendNotification({ kind: event.kind, to: user.email, recipientName: user.name, subject: `${title} - Let's Relax`, lines: [body], locale });
        return;
      }
      const { titleAr, bodyAr } = customerMessage(event);
      await this.mail.sendNotification({ kind: event.kind, to: user.email, recipientName: user.name, subject: `${titleAr} - ليتس ريلاكس`, lines: [bodyAr], locale });
    } catch {
      this.logger.error(`Customer ${event.kind} email could not be sent.`);
    }
  }
}
