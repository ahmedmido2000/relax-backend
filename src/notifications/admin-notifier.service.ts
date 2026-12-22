import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Db } from '../audit/audit.service.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from './notifications.service.js';

/** A booking the customer made herself (website), awaiting the team's decision. */
export interface NewBookingAlert {
  bookingId: string;
  serviceNameAr: string;
  date: string;
  startTime: string;
}

export const NEW_BOOKING_TYPE = 'ADMIN_NEW_BOOKING';
export const PAYMENT_SUBMITTED_TYPE = 'ADMIN_PAYMENT_SUBMITTED';

/** A manual payment (bank transfer / cash) the customer submitted, waiting for the team's review. */
export interface PaymentSubmittedAlert {
  paymentId: string;
  bookingId: string;
  method: 'BANK_TRANSFER' | 'CASH';
  amount: number;
  reference: string | null;
}

const METHOD_AR = { BANK_TRANSFER: 'تحويل بنكي', CASH: 'كاش' } as const;

/**
 * New booking alerts for the team (decision 2026-12-16): every booking a customer makes on the website starts as
 * "awaiting confirmation", and the admin is told even when the dashboard is closed.
 * - `record(tx, alert)`: in-app notification to every active admin, in the booking's own transaction.
 * - `email(alert)`: after the commit, to ADMIN_NOTIFY_EMAILS (comma-separated) or, when unset, every active admin
 *   with an email. Never throws (a delivery failure never affects the booking) and logs no address or content.
 * Bookings the team creates from the dashboard raise no alert.
 */
@Injectable()
export class AdminNotifier {
  private readonly logger = new Logger(AdminNotifier.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
  ) {}

  private message(a: NewBookingAlert): { titleAr: string; bodyAr: string } {
    return { titleAr: 'حجز جديد بانتظار التأكيد', bodyAr: `${a.serviceNameAr} يوم ${a.date} الساعة ${a.startTime}.` };
  }

  async record(tx: Db, alert: NewBookingAlert): Promise<void> {
    const admins = await tx.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } });
    const { titleAr, bodyAr } = this.message(alert);
    await this.notifications.notifyMany(tx, admins.map((u) => u.id), {
      type: NEW_BOOKING_TYPE,
      titleAr,
      bodyAr,
      data: { bookingId: alert.bookingId },
    });
  }

  /** The assigned specialist declined a booking: every active admin gets an in-app notice to reassign it. */
  async recordStaffDecline(tx: Db, a: { bookingId: string; serviceNameAr: string; date: string; startTime: string; staffNameAr: string; reason?: string | null }): Promise<void> {
    const admins = await tx.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } });
    await this.notifications.notifyMany(tx, admins.map((u) => u.id), {
      type: 'ADMIN_BOOKING_STAFF_DECLINED',
      titleAr: 'أخصائية اعتذرت عن حجز',
      bodyAr: `${a.staffNameAr} اعتذرت عن ${a.serviceNameAr} يوم ${a.date} الساعة ${a.startTime}${a.reason ? ` (السبب: ${a.reason})` : ''}. عاد الحجز إلى حالة بانتظار التأكيد، اختر أخصائية أخرى.`,
      data: { bookingId: a.bookingId },
    });
  }

  private paymentMessage(a: PaymentSubmittedAlert): { titleAr: string; bodyAr: string } {
    return { titleAr: 'دفعة جديدة بانتظار المراجعة', bodyAr: `${a.amount} ر.س ${METHOD_AR[a.method]}${a.reference ? ` (مرجع ${a.reference})` : ''}. راجعها وأكدها أو ارفضها.` };
  }

  /** A customer submitted a manual payment: in-app notice to every active admin, in the payment's transaction. */
  async recordPayment(tx: Db, a: PaymentSubmittedAlert): Promise<void> {
    const admins = await tx.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } });
    const { titleAr, bodyAr } = this.paymentMessage(a);
    await this.notifications.notifyMany(tx, admins.map((u) => u.id), {
      type: PAYMENT_SUBMITTED_TYPE, titleAr, bodyAr, data: { bookingId: a.bookingId, paymentId: a.paymentId },
    });
  }

  /** The same alert by email after the commit. Never throws; logs no address or content. */
  async emailPayment(a: PaymentSubmittedAlert): Promise<void> {
    try {
      if (!this.mail.sendNotification) return;
      const booking = await this.prisma.booking.findUnique({
        where: { id: a.bookingId },
        select: { serviceNameAr: true, date: true, startTime: true, totalPayable: true, customer: { select: { name: true, phone: true } } },
      });
      if (!booking) return;
      const base = this.config.get<string>('MAIL_LINK_BASE_URL');
      const lines = [
        'عميلة سجّلت دفعة وهي بانتظار مراجعتك.',
        `العميلة: ${booking.customer.name}${booking.customer.phone ? ` (${booking.customer.phone})` : ''}`,
        `المبلغ: ${a.amount} ر.س (${METHOD_AR[a.method]})`,
        ...(a.reference ? [`المرجع: ${a.reference}`] : []),
        `الحجز: ${booking.serviceNameAr} يوم ${booking.date.toISOString().slice(0, 10)} الساعة ${booking.startTime}`,
        `إجمالي الحجز: ${Number(booking.totalPayable)} ر.س`,
        ...(base ? [`للمراجعة: ${base.replace(/\/+$/, '')}/admin/bookings?tab=payments`] : []),
      ];
      const { titleAr } = this.paymentMessage(a);
      for (const r of await this.recipients()) {
        await this.mail.sendNotification({ kind: PAYMENT_SUBMITTED_TYPE, to: r.to, recipientName: r.name, subject: `${titleAr} - ليتس ريلاكس`, lines });
      }
    } catch {
      this.logger.error('Payment alert email could not be sent.');
    }
  }

  /** Recipients: ADMIN_NOTIFY_EMAILS when set, otherwise every active admin with an email. */
  async recipients(): Promise<{ to: string; name: string }[]> {
    const configured = (this.config.get<string>('ADMIN_NOTIFY_EMAILS') ?? '')
      .split(',')
      .map((e) => e.trim())
      .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
    if (configured.length) return [...new Set(configured)].map((to) => ({ to, name: 'فريق ليتس ريلاكس' }));
    const admins = await this.prisma.user.findMany({
      where: { role: 'ADMIN', active: true, email: { not: null } },
      select: { email: true, name: true },
    });
    return admins.map((u) => ({ to: u.email!, name: u.name }));
  }

  async email(alert: NewBookingAlert): Promise<void> {
    try {
      if (!this.mail.sendNotification) return;
      const booking = await this.prisma.booking.findUnique({
        where: { id: alert.bookingId },
        select: {
          totalPayable: true,
          customerNotes: true,
          customer: { select: { name: true, phone: true } },
          branch: { select: { nameAr: true } },
        },
      });
      if (!booking) return;
      const base = this.config.get<string>('MAIL_LINK_BASE_URL');
      const lines = [
        'وصل حجز جديد من الموقع وهو بانتظار التأكيد.',
        `العميلة: ${booking.customer.name}${booking.customer.phone ? ` (${booking.customer.phone})` : ''}`,
        `الخدمة: ${alert.serviceNameAr}`,
        `الموعد: ${alert.date} الساعة ${alert.startTime}`,
        `الفرع: ${booking.branch.nameAr}`,
        `الإجمالي: ${Number(booking.totalPayable)} ر.س`,
        ...(booking.customerNotes ? [`ملاحظات العميلة: ${booking.customerNotes}`] : []),
        ...(base ? [`للمراجعة: ${base.replace(/\/+$/, '')}/admin/bookings`] : []),
      ];
      const { titleAr } = this.message(alert);
      for (const r of await this.recipients()) {
        await this.mail.sendNotification({ kind: NEW_BOOKING_TYPE, to: r.to, recipientName: r.name, subject: `${titleAr} - ليتس ريلاكس`, lines });
      }
    } catch {
      this.logger.error('New booking alert email could not be sent.');
    }
  }
}
