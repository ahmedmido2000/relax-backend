import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { asLocale } from '../common/locale.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/mail.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_TEMPLATES, fillTemplate, type GiftEventKind } from './notification-templates.js';
import { NotificationTemplatesService } from './notification-templates.service.js';
import { NotificationsService } from './notifications.service.js';
import { WhatsAppService } from '../whatsapp/whatsapp.service.js';

export interface IssuedGift {
  orderId: string;
  /** Signed-in buyer (gets the in-app notice); null for a guest order. */
  customerId: string | null;
  senderName: string;
  senderEmail: string | null;
  senderPhone: string | null;
  recipientName: string;
  recipientPhone: string | null;
  message: string | null;
  amount: number;
  code: string;
  codeLast4: string;
  expiresOn: string;
}

/** Who was reached, so the dashboard can tell the admin to send the code by hand when the recipient was not. */
export interface GiftNoticeResult {
  buyerNotified: boolean;
  recipientNotified: boolean;
}

const amountAr = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(2)} ر.س`;
const amountEn = (n: number) => `SAR ${Number.isInteger(n) ? n : n.toFixed(2)}`;

/**
 * Gift cards (management 2026-12-17): once the admin issues the card, the recipient gets the full code and the buyer a
 * confirmation with the last 4 characters only. Channels today: in-app (registered customers, the recipient matched by
 * mobile) and email (buyer). Each event can be turned off or reworded from the dashboard. Never throws; logs no
 * address, code or content.
 */
@Injectable()
export class GiftNotifier {
  private readonly logger = new Logger(GiftNotifier.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
    @Optional() private readonly templates?: NotificationTemplatesService,
    @Optional() private readonly whatsapp?: WhatsAppService,
  ) {}

  private async text(kind: GiftEventKind, g: IssuedGift) {
    const t = await this.templates?.effective(kind);
    if (t && !t.enabled) return null;
    const whatsapp = t?.whatsappEnabled ?? true;
    const d = DEFAULT_TEMPLATES[kind];
    const common = { recipient: g.recipientName, sender: g.senderName, code: g.code, code_last4: g.codeLast4, expires: g.expiresOn };
    const ar = { ...common, amount: amountAr(g.amount), message_note: g.message ? ` رسالة الإهداء: "${g.message}"` : '' };
    const en = { ...common, amount: amountEn(g.amount), message_note: g.message ? ` Message: "${g.message}"` : '' };
    return {
      whatsapp,
      titleAr: fillTemplate(t?.titleAr || d.titleAr, ar), bodyAr: fillTemplate(t?.bodyAr || d.bodyAr, ar),
      titleEn: fillTemplate(t?.titleEn || d.titleEn, en), bodyEn: fillTemplate(t?.bodyEn || d.bodyEn, en),
    };
  }

  async issued(g: IssuedGift): Promise<GiftNoticeResult> {
    const result: GiftNoticeResult = { buyerNotified: false, recipientNotified: false };
    try {
      const received = await this.text('GIFT_CARD_RECEIVED', g);
      // WhatsApp reaches the recipient even without an account.
      if (received?.whatsapp && this.whatsapp?.enqueue(g.recipientPhone, `*${received.titleAr}*\n${received.bodyAr}`)) result.recipientNotified = true;
      if (received && g.recipientPhone) {
        const recipient = await this.prisma.user.findUnique({ where: { phone: g.recipientPhone }, select: { id: true, role: true, active: true } });
        if (recipient && recipient.role === 'CLIENT' && recipient.active) {
          const { whatsapp: _w, ...n } = received;
          await this.notifications.notify(this.prisma, recipient.id, { type: 'CUSTOMER_GIFT_CARD_RECEIVED', ...n, data: { giftCardOrderId: g.orderId } });
          result.recipientNotified = true;
        }
      }
      const sent = await this.text('GIFT_CARD_SENT', g);
      if (sent) {
        const { whatsapp: sentByWhatsApp, ...sentText } = sent;
        if (sentByWhatsApp && this.whatsapp?.enqueue(g.senderPhone, `*${sent.titleAr}*\n${sent.bodyAr}`)) result.buyerNotified = true;
        const buyer = g.customerId ? await this.prisma.user.findUnique({ where: { id: g.customerId } }) : null;
        if (buyer && buyer.active) {
          await this.notifications.notify(this.prisma, buyer.id, { type: 'CUSTOMER_GIFT_CARD_SENT', ...sentText, data: { giftCardOrderId: g.orderId } });
          result.buyerNotified = true;
        }
        const to = buyer?.email && buyer.emailVerifiedAt ? buyer.email : g.senderEmail;
        if (to && this.mail.sendNotification) {
          const locale = asLocale(buyer?.locale);
          await this.mail.sendNotification(locale === 'en'
            ? { kind: 'GIFT_CARD_SENT', to, recipientName: g.senderName, subject: `${sent.titleEn} - Let's Relax`, lines: [sent.bodyEn], locale }
            : { kind: 'GIFT_CARD_SENT', to, recipientName: g.senderName, subject: `${sent.titleAr} - ليتس ريلاكس`, lines: [sent.bodyAr], locale });
          result.buyerNotified = true;
        }
      }
    } catch {
      this.logger.error('Gift card notices could not be sent.');
    }
    return result;
  }
}
