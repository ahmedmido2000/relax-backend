import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingsService } from '../bookings/bookings.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { CampaignsService } from '../campaigns/campaigns.service.js';
import { CustomerNotifier } from '../notifications/customer-notifier.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { NotificationTemplatesService } from '../notifications/notification-templates.service.js';
import { GatewayRefundsService } from '../payment-links/gateway-refunds.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { fromDbDate } from '../staff/staff-rules.js';

/** Fallback reminder lead time when the dashboard setting is unavailable (unit tests). Live: BOOKING_REMINDER, default 60 min. */
export const REMINDER_WINDOW_HOURS = 24;
/** A booking made this recently gets no reminder yet (the confirmation was just sent). */
export const REMINDER_MIN_AGE_MINUTES = 30;
/** Most rows one run handles per job, so a run stays short on serverless hosting. */
export const JOB_BATCH = 200;
/** Day-before reminder: bookings starting within this many hours (and beyond the near reminder) get one. */
export const DAY_REMINDER_HOURS = 24;
/** Admins are alerted about a booking still PENDING this many hours before its start (once). */
export const PENDING_ALERT_HOURS = 6;

export const EXPIRED_START_REASON = 'انتهى وقت الموعد قبل تأكيد الحجز';
export const EXPIRED_TTL_REASON = 'لم يتم تأكيد الحجز خلال المدة المحددة';

export interface JobsResult {
  ranAt: string;
  expired: { pastStart: number; ttl: number };
  reminders: { customers: number; staff: number };
  /** Day-before customer reminders sent by this run. */
  dayReminders: number;
  /** Bookings admins were told are still unconfirmed close to their start. */
  pendingAlerts: number;
  /** Specialist notices emailed by this run (normally already sent right after they were written). */
  staffEmails: number;
  /** Scheduled campaigns sent by this run. */
  campaigns: number;
  /** Customers whose unused points expired in this run. */
  expiredPoints: number;
  /** Refunds to a card or Tabby that finished in this run. */
  refunds: number;
}

/**
 * Scheduled maintenance (called by the cron route, see JobsController and `npm run jobs`). Idempotent: running it twice
 * changes nothing the second time.
 * - PENDING bookings are never cancelled by default: the client confirms, reschedules or cancels each one herself
 *   (decision 2026-12-16, an unconfirmed request simply stays unconfirmed). Two opt-in rules remain:
 *   PENDING_CANCEL_AFTER_START=true cancels those whose start time has passed, and PENDING_TTL_HOURS=<n> those older
 *   than n hours.
 * - CONFIRMED bookings starting within 24 h get one reminder (customer in-app + email, staff in-app).
 */
@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingsService,
    private readonly notifier: CustomerNotifier,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
    @Optional() private readonly templates?: NotificationTemplatesService,
    @Optional() private readonly campaigns?: CampaignsService,
    @Optional() private readonly loyalty?: LoyaltyService,
    @Optional() private readonly gatewayRefunds?: GatewayRefundsService,
  ) {}

  /** PENDING_TTL_HOURS: positive integer, or undefined (feature off). */
  pendingTtlHours(): number | undefined {
    const raw = this.config.get<string>('PENDING_TTL_HOURS');
    const n = raw === undefined || raw === '' ? NaN : Number(raw);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  }

  async runAll(now: Date = new Date()): Promise<JobsResult> {
    const expired = await this.expirePending(now);
    const reminders = await this.sendReminders(now);
    const dayReminders = await this.sendDayReminders(now);
    const pendingAlerts = await this.alertUnconfirmed(now);
    const staffEmails = await this.notifications.emailPendingStaffNotices(now);
    const campaigns = (await this.campaigns?.runDue(now)) ?? 0;
    const expiredPoints = (await this.loyalty?.expirePoints(now)) ?? 0;
    const refunds = (await this.gatewayRefunds?.runDue(now)) ?? 0;
    const result = { ranAt: now.toISOString(), expired, reminders, dayReminders, pendingAlerts, staffEmails, campaigns, expiredPoints, refunds };
    this.logger.log(`Jobs: expired ${expired.pastStart}+${expired.ttl}, reminders ${reminders.customers}/${reminders.staff}`);
    return result;
  }

  /** PENDING_CANCEL_AFTER_START: 'true' turns on cancelling unconfirmed bookings whose time has passed (off by default). */
  cancelAfterStart(): boolean {
    return this.config.get<string>('PENDING_CANCEL_AFTER_START') === 'true';
  }

  async expirePending(now: Date = new Date()): Promise<JobsResult['expired']> {
    const pastStart = !this.cancelAfterStart() ? [] : await this.prisma.booking.findMany({
      where: { status: 'PENDING', startsAt: { lte: now } },
      select: { id: true },
      orderBy: { startsAt: 'asc' },
      take: JOB_BATCH,
    });
    let a = 0;
    for (const { id } of pastStart) if (await this.bookings.systemCancelPending(id, EXPIRED_START_REASON, now)) a++;

    let b = 0;
    const ttl = this.pendingTtlHours();
    if (ttl) {
      const stale = await this.prisma.booking.findMany({
        where: { status: 'PENDING', createdAt: { lte: new Date(now.getTime() - ttl * 3_600_000) } },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: JOB_BATCH,
      });
      for (const { id } of stale) if (await this.bookings.systemCancelPending(id, EXPIRED_TTL_REASON, now)) b++;
    }
    return { pastStart: a, ttl: b };
  }

  async sendReminders(now: Date = new Date()): Promise<JobsResult['reminders']> {
    // Lead time from the dashboard (BOOKING_REMINDER, default 60 minutes); the customer part is skipped when it is off.
    const reminderMinutes = (await this.templates?.effective('BOOKING_REMINDER'))?.reminderMinutes ?? REMINDER_WINDOW_HOURS * 60;
    const rows = await this.prisma.booking.findMany({
      where: {
        status: 'CONFIRMED',
        reminderSentAt: null,
        startsAt: { gt: now, lte: new Date(now.getTime() + reminderMinutes * 60_000) },
        createdAt: { lte: new Date(now.getTime() - REMINDER_MIN_AGE_MINUTES * 60_000) },
      },
      include: { staff: { select: { userId: true } } },
      orderBy: { startsAt: 'asc' },
      take: JOB_BATCH,
    });
    let customers = 0;
    let staff = 0;
    for (const b of rows) {
      const event = {
        kind: 'BOOKING_REMINDER' as const,
        customerId: b.customerId,
        bookingId: b.id,
        serviceNameAr: b.serviceNameAr,
        date: fromDbDate(b.date),
        startTime: b.startTime,
      };
      // Claim the reminder first (conditional), so two overlapping runs never send it twice.
      const sent = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.booking.updateMany({
          where: { id: b.id, status: 'CONFIRMED', reminderSentAt: null, startsAt: b.startsAt },
          data: { reminderSentAt: now },
        });
        if (claimed.count !== 1) return false;
        await this.notifier.record(tx, event);
        if (b.staff.userId) {
          await this.notifications.notify(tx, b.staff.userId, {
            type: 'STAFF_BOOKING_REMINDER',
            titleAr: 'تذكير بجلسة قادمة',
            bodyAr: `لديك جلسة ${b.serviceNameAr} يوم ${event.date} الساعة ${b.startTime}.`,
            data: { bookingId: b.id },
          });
        }
        return true;
      });
      if (!sent) continue;
      customers++;
      if (b.staff.userId) staff++;
      await this.notifier.email(event);
    }
    return { customers, staff };
  }

  /**
   * Day-before reminder (customer in-app + email): CONFIRMED bookings starting within 24 h that are further away than
   * the near reminder's lead time, so a customer gets both a "tomorrow" and a "soon" reminder.
   */
  async sendDayReminders(now: Date = new Date()): Promise<number> {
    const nearMinutes = (await this.templates?.effective('BOOKING_REMINDER'))?.reminderMinutes ?? REMINDER_WINDOW_HOURS * 60;
    if (nearMinutes >= DAY_REMINDER_HOURS * 60) return 0;
    const rows = await this.prisma.booking.findMany({
      where: {
        status: 'CONFIRMED',
        dayReminderSentAt: null,
        reminderSentAt: null,
        startsAt: { gt: new Date(now.getTime() + nearMinutes * 60_000), lte: new Date(now.getTime() + DAY_REMINDER_HOURS * 3_600_000) },
        createdAt: { lte: new Date(now.getTime() - REMINDER_MIN_AGE_MINUTES * 60_000) },
      },
      orderBy: { startsAt: 'asc' },
      take: JOB_BATCH,
    });
    let sent = 0;
    for (const b of rows) {
      const event = {
        kind: 'BOOKING_REMINDER' as const,
        customerId: b.customerId,
        bookingId: b.id,
        serviceNameAr: b.serviceNameAr,
        date: fromDbDate(b.date),
        startTime: b.startTime,
      };
      const ok = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.booking.updateMany({
          where: { id: b.id, status: 'CONFIRMED', dayReminderSentAt: null, startsAt: b.startsAt },
          data: { dayReminderSentAt: now },
        });
        if (claimed.count !== 1) return false;
        await this.notifier.record(tx, event);
        return true;
      });
      if (!ok) continue;
      sent++;
      await this.notifier.email(event);
    }
    return sent;
  }

  /**
   * Unconfirmed bookings are never cancelled by default (decision 2026-12-16), so the team must not forget them:
   * every active admin gets one notice per booking still PENDING within 6 h of its start.
   */
  async alertUnconfirmed(now: Date = new Date()): Promise<number> {
    const rows = await this.prisma.booking.findMany({
      where: { status: 'PENDING', pendingAlertSentAt: null, startsAt: { gt: now, lte: new Date(now.getTime() + PENDING_ALERT_HOURS * 3_600_000) } },
      orderBy: { startsAt: 'asc' },
      take: JOB_BATCH,
    });
    if (!rows.length) return 0;
    const admins = await this.prisma.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } });
    let alerted = 0;
    for (const b of rows) {
      const ok = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.booking.updateMany({ where: { id: b.id, status: 'PENDING', pendingAlertSentAt: null }, data: { pendingAlertSentAt: now } });
        if (claimed.count !== 1) return false;
        await this.notifications.notifyMany(tx, admins.map((a) => a.id), {
          type: 'BOOKING_STILL_PENDING',
          titleAr: 'حجز لم يُؤكَّد بعد',
          bodyAr: `حجز ${b.serviceNameAr} يوم ${fromDbDate(b.date)} الساعة ${b.startTime} لا يزال بانتظار التأكيد والموعد اقترب.`,
          data: { bookingId: b.id },
        });
        return true;
      });
      if (ok) alerted++;
    }
    return alerted;
  }
}
