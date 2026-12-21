import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  DEFAULT_REMINDER_MINUTES, DEFAULT_TEMPLATES, TEMPLATE_EVENTS, TEMPLATE_KEYS, type TemplateKey, type TemplateText,
} from './notification-templates.js';

export interface EffectiveTemplate extends Partial<TemplateText> {
  enabled: boolean;
  /** WhatsApp Lite for this event (only when `enabled`). */
  whatsappEnabled: boolean;
  /** SMS / official WhatsApp for this event (sent only when the provider is configured). */
  smsEnabled: boolean;
  whatsappCloudEnabled: boolean;
  reminderMinutes: number;
}

export interface NotificationTemplateDto {
  key: string;
  labelAr: string;
  labelEn: string;
  enabled: boolean;
  whatsappEnabled: boolean;
  smsEnabled: boolean;
  whatsappCloudEnabled: boolean;
  /** Some text was changed from the dashboard. */
  customized: boolean;
  placeholders: string[];
  /** Text in use (custom, else built-in). */
  titleAr: string;
  bodyAr: string;
  titleEn: string;
  bodyEn: string;
  defaults: TemplateText;
  /** BOOKING_REMINDER only. */
  reminderMinutes: number | null;
  updatedAt: string | null;
}

export interface UpdateTemplateInput {
  enabled?: boolean;
  whatsappEnabled?: boolean;
  smsEnabled?: boolean;
  whatsappCloudEnabled?: boolean;
  /** null or empty = back to the built-in text. */
  titleAr?: string | null;
  bodyAr?: string | null;
  titleEn?: string | null;
  bodyEn?: string | null;
  reminderMinutes?: number | null;
}

const CACHE_MS = 15_000;

/** Dashboard settings for customer notifications (on/off, text, reminder lead time). */
@Injectable()
export class NotificationTemplatesService {
  private cache: { at: number; rows: Map<string, Awaited<ReturnType<PrismaService['notificationTemplate']['findMany']>>[number]> } | null = null;

  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  private async rows() {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.rows;
    const rows = await this.prisma.notificationTemplate.findMany();
    this.cache = { at: Date.now(), rows: new Map(rows.map((r) => [r.key, r])) };
    return this.cache.rows;
  }

  /** What the notifier uses: on/off, custom parts (others undefined = built-in), reminder minutes. */
  async effective(kind: TemplateKey): Promise<EffectiveTemplate> {
    const r = (await this.rows()).get(kind);
    return {
      enabled: r?.enabled ?? true,
      whatsappEnabled: r?.whatsappEnabled ?? true,
      smsEnabled: r?.smsEnabled ?? false,
      whatsappCloudEnabled: r?.whatsappCloudEnabled ?? false,
      titleAr: r?.titleAr ?? undefined,
      bodyAr: r?.bodyAr ?? undefined,
      titleEn: r?.titleEn ?? undefined,
      bodyEn: r?.bodyEn ?? undefined,
      reminderMinutes: r?.reminderMinutes ?? DEFAULT_REMINDER_MINUTES,
    };
  }

  async list(): Promise<NotificationTemplateDto[]> {
    const rows = await this.rows();
    return TEMPLATE_EVENTS.map((m) => {
      const r = rows.get(m.key);
      const d = DEFAULT_TEMPLATES[m.key];
      return {
        key: m.key,
        labelAr: m.labelAr,
        labelEn: m.labelEn,
        enabled: r?.enabled ?? true,
        whatsappEnabled: r?.whatsappEnabled ?? true,
        smsEnabled: r?.smsEnabled ?? false,
        whatsappCloudEnabled: r?.whatsappCloudEnabled ?? false,
        customized: !!(r?.titleAr || r?.bodyAr || r?.titleEn || r?.bodyEn),
        placeholders: m.placeholders,
        titleAr: r?.titleAr || d.titleAr,
        bodyAr: r?.bodyAr || d.bodyAr,
        titleEn: r?.titleEn || d.titleEn,
        bodyEn: r?.bodyEn || d.bodyEn,
        defaults: d,
        reminderMinutes: m.key === 'BOOKING_REMINDER' ? r?.reminderMinutes ?? DEFAULT_REMINDER_MINUTES : null,
        updatedAt: r?.updatedAt.toISOString() ?? null,
      };
    });
  }

  async update(actor: AuthUser, key: string, input: UpdateTemplateInput): Promise<NotificationTemplateDto> {
    if (!TEMPLATE_KEYS.includes(key as TemplateKey)) throw new AppException(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    const clean = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
    const data = {
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.whatsappEnabled !== undefined ? { whatsappEnabled: input.whatsappEnabled } : {}),
      ...(input.smsEnabled !== undefined ? { smsEnabled: input.smsEnabled } : {}),
      ...(input.whatsappCloudEnabled !== undefined ? { whatsappCloudEnabled: input.whatsappCloudEnabled } : {}),
      ...(input.titleAr !== undefined ? { titleAr: clean(input.titleAr) } : {}),
      ...(input.bodyAr !== undefined ? { bodyAr: clean(input.bodyAr) } : {}),
      ...(input.titleEn !== undefined ? { titleEn: clean(input.titleEn) } : {}),
      ...(input.bodyEn !== undefined ? { bodyEn: clean(input.bodyEn) } : {}),
      ...(input.reminderMinutes !== undefined && key === 'BOOKING_REMINDER' ? { reminderMinutes: input.reminderMinutes } : {}),
      updatedByUserId: actor.id,
    };
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.notificationTemplate.findUnique({ where: { key } });
      await tx.notificationTemplate.upsert({ where: { key }, create: { key, ...data }, update: data });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'NOTIFICATION_TEMPLATE_UPDATED',
        entityType: 'NOTIFICATION_TEMPLATE',
        entityId: key,
        before: before ? { enabled: before.enabled, customized: !!(before.titleAr || before.bodyAr || before.titleEn || before.bodyEn), reminderMinutes: before.reminderMinutes } : null,
        after: { enabled: data.enabled ?? before?.enabled ?? true, whatsappEnabled: data.whatsappEnabled ?? before?.whatsappEnabled ?? true, changed: Object.keys(data).filter((k) => k !== 'updatedByUserId') },
      });
    });
    this.cache = null;
    return (await this.list()).find((t) => t.key === key)!;
  }
}
