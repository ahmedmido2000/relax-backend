import { HttpStatus, Injectable } from '@nestjs/common';
import type { Db } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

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

/** W2: in-app notifications only (no SMS / e-mail / WhatsApp). History is kept; nothing is archived or deleted. */
@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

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
