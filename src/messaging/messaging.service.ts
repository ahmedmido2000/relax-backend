import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';

export type MessageChannel = 'SMS' | 'WHATSAPP_CLOUD';
export type SendStatus = 'SENT' | 'FAILED' | 'NOT_CONFIGURED' | 'REDIRECTED';
export interface SendInput { channel: MessageChannel; to: string; text: string; kind: string; userId?: string | null; campaignId?: string | null }
export interface ChannelStatus { channel: MessageChannel; configured: boolean; provider: string | null; redirectTo: boolean }

/** 05xxxxxxxx / 5xxxxxxxx / +9665… -> 9665xxxxxxxx (digits only). Other countries: digits as given. */
export function internationalSaudi(phone: string): string {
  const d = phone.replace(/\D/g, '');
  if (/^05\d{8}$/.test(d)) return `966${d.slice(1)}`;
  if (/^5\d{8}$/.test(d)) return `966${d}`;
  return d.replace(/^00/, '');
}
const mask = (phone: string) => `***${phone.replace(/\D/g, '').slice(-4)}`;

/**
 * SMS (Saudi gateways) and the official WhatsApp Business Cloud API. Both stay idle until the client's keys are in
 * .env; a send without keys is logged as NOT_CONFIGURED. Never throws to callers and never logs text or full numbers.
 *
 * .env:
 *   SMS_PROVIDER=taqnyat|unifonic|msegat  SMS_API_KEY=…  SMS_SENDER=…  (msegat also SMS_USERNAME)
 *   WHATSAPP_CLOUD_TOKEN=…  WHATSAPP_CLOUD_PHONE_ID=…
 *   WHATSAPP_CLOUD_TEMPLATE=… (approved template with one body variable {{1}}; needed outside the 24-hour window)
 *   WHATSAPP_CLOUD_TEMPLATE_LANG=ar
 *   MESSAGING_REDIRECT_TO=+20… (testing: every SMS / Cloud message goes to this one number)
 * Provider request formats must be checked against each provider's current docs when the keys arrive.
 */
@Injectable()
export class MessagingService {
  private readonly logger = new Logger('Messaging');
  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService) {}

  private env(k: string) { return this.config.get<string>(k)?.trim() || null; }
  private get redirect() { const r = this.env('MESSAGING_REDIRECT_TO'); return r ? internationalSaudi(r) : null; }

  status(): ChannelStatus[] {
    const sms = this.env('SMS_PROVIDER');
    return [
      { channel: 'SMS', configured: Boolean(sms && this.env('SMS_API_KEY') && this.env('SMS_SENDER')), provider: sms, redirectTo: Boolean(this.redirect) },
      { channel: 'WHATSAPP_CLOUD', configured: Boolean(this.env('WHATSAPP_CLOUD_TOKEN') && this.env('WHATSAPP_CLOUD_PHONE_ID')), provider: 'meta-cloud', redirectTo: Boolean(this.redirect) },
    ];
  }
  isConfigured(channel: MessageChannel): boolean { return this.status().find((s) => s.channel === channel)!.configured; }

  async send(input: SendInput): Promise<SendStatus> {
    let status: SendStatus;
    let error: string | null = null;
    const real = internationalSaudi(input.to);
    if (!this.isConfigured(input.channel)) status = 'NOT_CONFIGURED';
    else {
      const to = this.redirect ?? real;
      const text = this.redirect ? `[→ ${mask(real)}] ${input.text}` : input.text;
      try {
        if (input.channel === 'SMS') await this.sendSms(to, text);
        else await this.sendWhatsAppCloud(to, text);
        status = this.redirect ? 'REDIRECTED' : 'SENT';
      } catch (e) {
        status = 'FAILED';
        error = (e instanceof Error ? e.message : 'error').slice(0, 200);
        this.logger.error(`${input.channel} ${input.kind} failed: ${error}`);
      }
    }
    await this.prisma.messageLog.create({
      data: { channel: input.channel, kind: input.kind, userId: input.userId ?? null, campaignId: input.campaignId ?? null, toMasked: mask(real), status, error },
    }).catch(() => undefined);
    return status;
  }

  private async post(url: string, body: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }

  private async sendSms(to: string, text: string) {
    const key = this.env('SMS_API_KEY')!;
    const sender = this.env('SMS_SENDER')!;
    switch (this.env('SMS_PROVIDER')) {
      case 'taqnyat':
        await this.post('https://api.taqnyat.sa/v1/messages', { recipients: [to], body: text, sender }, { authorization: `Bearer ${key}` });
        return;
      case 'unifonic':
        await this.post('https://el.cloud.unifonic.com/rest/SMS/messages', { AppSid: key, SenderID: sender, Recipient: to, Body: text });
        return;
      case 'msegat':
        await this.post('https://www.msegat.com/gw/sendsms.php', { userName: this.env('SMS_USERNAME'), apiKey: key, numbers: to, userSender: sender, msg: text, msgEncoding: 'UTF8' });
        return;
      default:
        throw new Error('unknown SMS_PROVIDER');
    }
  }

  private async sendWhatsAppCloud(to: string, text: string) {
    const template = this.env('WHATSAPP_CLOUD_TEMPLATE');
    const body = template
      ? { messaging_product: 'whatsapp', to, type: 'template', template: { name: template, language: { code: this.env('WHATSAPP_CLOUD_TEMPLATE_LANG') ?? 'ar' }, components: [{ type: 'body', parameters: [{ type: 'text', text }] }] } }
      : { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } };
    await this.post(`https://graph.facebook.com/v21.0/${this.env('WHATSAPP_CLOUD_PHONE_ID')}/messages`, body, { authorization: `Bearer ${this.env('WHATSAPP_CLOUD_TOKEN')}` });
  }

  /** Last 30 days per channel and status (dashboard). */
  async stats(now = new Date()) {
    const rows = await this.prisma.messageLog.groupBy({ by: ['channel', 'status'], where: { createdAt: { gte: new Date(now.getTime() - 30 * 86_400_000) } }, _count: { _all: true } });
    return rows.map((r) => ({ channel: r.channel, status: r.status, count: r._count._all }));
  }
}

@Global()
@Module({ providers: [MessagingService], exports: [MessagingService] })
export class MessagingModule {}
