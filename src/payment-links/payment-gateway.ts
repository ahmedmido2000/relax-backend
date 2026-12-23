import { randomBytes } from 'node:crypto';

/** A charge as the gateway reports it. Only the gateway's answer is trusted, never the browser's. */
export interface GatewayCharge {
  id: string;
  /** CAPTURED = paid. AUTHORIZED (Tabby) = reserved, still to be captured. Anything else is not paid (INITIATED, DECLINED, CANCELLED, FAILED...). */
  status: string;
  amount: number;
  currency: string;
  /** Our payment link id, sent as the charge reference when it was created. */
  reference: string | null;
}

export interface CreateChargeInput {
  amount: number;
  linkId: string;
  /** The booking or gift card request being paid. */
  bookingId: string;
  description: string;
  /** What is sold, for Tabby (default Services). */
  category?: string;
  customer: { name: string; phone: string | null; email: string | null };
  /** Pay-later only: what the provider needs to assess the buyer. */
  buyer?: { city: string; address: string; zip: string; registeredSince: Date; paidBookings: number; locale: 'ar' | 'en' };
  /** Our pay page, for a customer who gives up or is refused. */
  payUrl: string;
  /** Where the customer comes back after paying. */
  returnUrl: string;
  /** Server-to-server notice (the webhook). */
  webhookUrl: string;
}

export interface PaymentGateway {
  readonly name: 'tap' | 'dev' | 'tabby';
  createCharge(input: CreateChargeInput): Promise<{ chargeId: string; redirectUrl: string }>;
  getCharge(chargeId: string): Promise<GatewayCharge | null>;
  /** Only for gateways that authorize first: take the money, or give the authorization up. */
  capture?(charge: GatewayCharge): Promise<GatewayCharge | null>;
  release?(chargeId: string): Promise<void>;
}

/** The card gateway (Tap, or the local dev one). */
export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');
/** Tabby, offered next to the card gateway when its keys are set. */
export const TABBY_GATEWAY = Symbol('TABBY_GATEWAY');

export class GatewayError extends Error {}
/** The provider refused this buyer or amount before showing its page. */
export class GatewayRejectedError extends Error {
  constructor(readonly reason: string) { super(`rejected: ${reason}`); }
}

/** Tap Payments (api.tap.company v2). The secret key stays on the server; no card data passes through us. */
export class TapGateway implements PaymentGateway {
  readonly name = 'tap' as const;
  constructor(private readonly secretKey: string, private readonly fetchImpl: typeof fetch = fetch) {}

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(`https://api.tap.company/v2${path}`, {
      method,
      headers: { authorization: `Bearer ${this.secretKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new GatewayError(`Tap ${method} ${path} -> ${res.status}`);
    return json;
  }

  async createCharge(i: CreateChargeInput): Promise<{ chargeId: string; redirectUrl: string }> {
    const [first, ...rest] = i.customer.name.trim().split(/\s+/);
    const phone = i.customer.phone?.replace(/^\+?966/, '');
    const json = await this.call('POST', '/charges', {
      amount: i.amount,
      currency: 'SAR',
      customer_initiated: true,
      threeDSecure: true,
      save_card: false,
      description: i.description,
      reference: { transaction: i.linkId, order: i.bookingId },
      receipt: { email: false, sms: false },
      customer: {
        first_name: first || 'Customer',
        last_name: rest.join(' ') || undefined,
        email: i.customer.email ?? undefined,
        phone: phone ? { country_code: '966', number: phone } : undefined,
      },
      source: { id: 'src_all' },
      post: { url: i.webhookUrl },
      redirect: { url: i.returnUrl },
    });
    const url = (json.transaction as { url?: string } | undefined)?.url;
    if (typeof json.id !== 'string' || !url) throw new GatewayError('Tap charge without id or url');
    return { chargeId: json.id, redirectUrl: url };
  }

  async getCharge(chargeId: string): Promise<GatewayCharge | null> {
    if (!/^chg_[A-Za-z0-9_]+$/.test(chargeId)) return null;
    const json = await this.call('GET', `/charges/${encodeURIComponent(chargeId)}`);
    return {
      id: String(json.id),
      status: String(json.status ?? ''),
      amount: Number(json.amount),
      currency: String(json.currency ?? ''),
      reference: (json.reference as { transaction?: string } | undefined)?.transaction ?? null,
    };
  }
}

/**
 * LOCAL DEVELOPMENT ONLY (NODE_ENV=development): an in-memory gateway. The "payment page" is the site's
 * /pay/<token>/dev-gateway page, where the developer picks paid or declined. No money moves.
 */
export class DevGateway implements PaymentGateway {
  readonly name = 'dev' as const;
  private readonly charges = new Map<string, GatewayCharge & { returnUrl: string }>();
  async createCharge(i: CreateChargeInput): Promise<{ chargeId: string; redirectUrl: string }> {
    const id = `dev_${randomBytes(9).toString('base64url')}`;
    this.charges.set(id, { id, status: 'INITIATED', amount: i.amount, currency: 'SAR', reference: i.linkId, returnUrl: i.returnUrl });
    return { chargeId: id, redirectUrl: `${i.returnUrl.replace(/\/return$/, '')}/dev-gateway?charge=${id}` };
  }

  async getCharge(chargeId: string): Promise<GatewayCharge | null> {
    const c = this.charges.get(chargeId);
    return c ? { id: c.id, status: c.status, amount: c.amount, currency: c.currency, reference: c.reference } : null;
  }

  /** The dev page's buttons. Returns where to send the browser next. */
  finish(chargeId: string, result: 'CAPTURED' | 'DECLINED'): string | null {
    const c = this.charges.get(chargeId);
    if (!c || c.status !== 'INITIATED') return null;
    c.status = result;
    return `${c.returnUrl}?tap_id=${encodeURIComponent(chargeId)}`;
  }
}
