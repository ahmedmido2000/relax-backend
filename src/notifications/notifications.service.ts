import { HttpStatus, Inject, Injectable, Logger, Optional, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Db } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { asLocale } from '../common/locale.js';

export interface NotificationInput {
  type: string;
  titleAr: string;
  bodyAr: string;
  /** English copy; English pages show it in place of the Arabic (LocaleInterceptor). */
  titleEn?: string | null;
  bodyEn?: string | null;
  data?: Record<string, unknown>;
}

export interface NotificationDto {
  id: string;
  type: string;
  titleAr: string;
  bodyAr: string;
  titleEn: string | null;
  bodyEn: string | null;
  data: unknown;
  read: boolean;
  readAt: string | null;
  createdAt: string;
}

/** Wait after a notice is written before emailing, so the writing transaction has committed. */
const EMAIL_DELAY_MS = 2_000;
/** Notices older than this are never emailed (e.g. the server was down); the portal still shows them. */
const EMAIL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EMAIL_BATCH = 50;

/**
 * W2: in-app notifications, history kept (nothing archived or deleted). Specialist (STAFF) notices are also emailed:
 * shortly after they are written (only committed rows are read, so a rolled-back change never sends mail) and again
 * by the cron job as a safety net. Each row is claimed (email_sent_at) before sending, so it is never sent twice.
 * Customers get their own emails from CustomerNotifier; admin notices are not emailed here.
 */
@Injectable()
export class NotificationsService implements OnModuleDestroy {
  private readonly logger = new Logger('StaffEmail');
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(MAIL_PROVIDER) private readonly mail?: MailProvider,
    @Optional() private readonly config?: ConfigService,
  ) {}

  onModuleDestroy(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  /** Debounced email run after new notices (no-op without a mail provider, e.g. unit tests). */
  private scheduleEmails(): void {
    if (!this.mail?.sendNotification || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.emailPendingStaffNotices().catch(() => this.logger.error('Specialist notification emails could not be sent.'));
    }, EMAIL_DELAY_MS);
    this.timer.unref?.();
  }

  /** Emails specialist notices not sent yet (recent, active account with an email). Returns how many were sent. */
  async emailPendingStaffNotices(now: Date = new Date()): Promise<number> {
    const send = this.mail?.sendNotification?.bind(this.mail);
    if (!send) return 0;
    const rows = await this.prisma.notification.findMany({
      where: {
        emailSentAt: null,
        createdAt: { gte: new Date(now.getTime() - EMAIL_MAX_AGE_MS) },
        user: { role: 'STAFF', active: true, email: { not: null } },
      },
      include: { user: { select: { name: true, email: true, locale: true } } },
      orderBy: { createdAt: 'asc' },
      take: EMAIL_BATCH,
    });
    const portal = portalLink(this.config?.get<string>('MAIL_LINK_BASE_URL'));
    let sent = 0;
    for (const n of rows) {
      const claimed = await this.prisma.notification.updateMany({ where: { id: n.id, emailSentAt: null }, data: { emailSentAt: now } });
      if (claimed.count !== 1 || !n.user.email) continue;
      const en = asLocale(n.user.locale) === 'en' && !!n.titleEn && !!n.bodyEn;
      const title = en ? n.titleEn! : n.titleAr;
      const body = en ? n.bodyEn! : n.bodyAr;
      const lines = [body];
      if (portal) lines.push(en ? `Open your portal: ${portal(true)}` : `افتحي بوابة الأخصائيات: ${portal(false)}`);
      try {
        await send({ kind: n.type, to: n.user.email, recipientName: n.user.name, subject: `${title} - ${en ? "Let's Relax" : 'ليتس ريلاكس'}`, lines, locale: en ? 'en' : 'ar' });
        sent++;
      } catch {
        this.logger.error(`${n.type} email could not be sent.`);
      }
    }
    return sent;
  }

  /** Notify one account; a staff member without a linked account (userId null) simply gets nothing. */
  async notify(db: Db, userId: string | null | undefined, n: NotificationInput): Promise<void> {
    if (!userId) return;
    await this.notifyMany(db, [userId], n);
  }

  async notifyMany(db: Db, userIds: string[], n: NotificationInput): Promise<void> {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (ids.length === 0) return;
    await db.notification.createMany({
      data: ids.map((userId) => ({
        userId,
        type: n.type,
        titleAr: n.titleAr,
        bodyAr: n.bodyAr,
        titleEn: n.titleEn ?? null,
        bodyEn: n.bodyEn ?? null,
        data: n.data as Prisma.InputJsonValue | undefined,
      })),
    });
    this.scheduleEmails();
  }

  /** The caller's own notifications, newest first. `before` = id of the last item already received. */
  async list(userId: string, q: { take?: number; before?: string; unreadOnly?: boolean }): Promise<NotificationDto[]> {
    const rows = await this.prisma.notification.findMany({
      where: { userId, ...(q.unreadOnly ? { readAt: null } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.take ?? 50,
      ...(q.before ? { cursor: { id: q.before }, skip: 1 } : {}),
    });
    return rows.map(toNotificationDto);
  }

  async unreadCount(userId: string): Promise<{ unread: number }> {
    return { unread: await this.prisma.notification.count({ where: { userId, readAt: null } }) };
  }

  /** Marks one of the caller's own notifications as read; another user's id is 404 (never revealed). */
  async markRead(userId: string, id: string): Promise<NotificationDto> {
    const row = await this.prisma.notification.findFirst({ where: { id, userId } });
    if (!row) throw new AppException(ErrorCode.NOTIFICATION_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (row.readAt) return toNotificationDto(row);
    return toNotificationDto(await this.prisma.notification.update({ where: { id }, data: { readAt: new Date() } }));
  }

  async markAllRead(userId: string): Promise<{ updated: number }> {
    const res = await this.prisma.notification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
    return { updated: res.count };
  }
}

function toNotificationDto(n: {
  id: string;
  type: string;
  titleAr: string;
  bodyAr: string;
  titleEn: string | null;
  bodyEn: string | null;
  data: unknown;
  readAt: Date | null;
  createdAt: Date;
}): NotificationDto {
  return {
    id: n.id,
    type: n.type,
    titleAr: n.titleAr,
    bodyAr: n.bodyAr,
    titleEn: n.titleEn ?? null,
    bodyEn: n.bodyEn ?? null,
    data: n.data ?? null,
    read: n.readAt !== null,
    readAt: n.readAt?.toISOString() ?? null,
    createdAt: n.createdAt.toISOString(),
  };
}

/** https base from MAIL_LINK_BASE_URL → /staff (Arabic) or /en/staff; null when unset or not https. */
function portalLink(base: string | undefined): ((en: boolean) => string) | null {
  const b = base?.trim().replace(/\/+$/, '');
  if (!b || !/^https:\/\//.test(b)) return null;
  return (en) => `${b}${en ? '/en' : ''}/staff`;
}
