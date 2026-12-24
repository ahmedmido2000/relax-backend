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

export interface RefundInput {
  chargeId: string;
  /** SAR; may be a part of the charge (one visit of an order). */
  amount: number;
  /** Idempotency key: the same key never moves money twice. */
  key: string;
  webhookUrl: string;
}
/**
 * SUCCEEDED = the provider confirmed it, PENDING = it is processing it, FAILED = it refused it and no money moved.
 * An unknown outcome (network, provider down) is thrown as GatewayError and retried with the same key.
 */
export interface GatewayRefundResult {
  status: 'SUCCEEDED' | 'PENDING' | 'FAILED';
  refundId: string | null;
  reason?: string;
}

export interface PaymentGateway {
  readonly name: 'tap' | 'dev' | 'tabby';
  createCharge(input: CreateChargeInput): Promise<{ chargeId: string; redirectUrl: string }>;
  getCharge(chargeId: string): Promise<GatewayCharge | null>;
  /** Only for gateways that authorize first: take the money, or give the authorization up. */
  capture?(charge: GatewayCharge): Promise<GatewayCharge | null>;
  release?(chargeId: string): Promise<void>;
  refund(input: RefundInput): Promise<GatewayRefundResult>;
  /** Reads a refund that was left PENDING; absent when the provider answers at once. */
  getRefund?(refundId: string): Promise<GatewayRefundResult>;
}

/** The card gateway (Tap, or the local dev one). */
export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');
/** Tabby, offered next to the card gateway when its keys are set. */
export const TABBY_GATEWAY = Symbol('TABBY_GATEWAY');

export class GatewayError extends Error {
  /** `status` is the provider's HTTP status, when it answered. */
  constructor(message: string, readonly status?: number) { super(message); }
}
/** The provider read the request and refused it (sending it again changes nothing), unlike keys, limits or an outage. */
export const isRefusal = (status: number | undefined): boolean => status !== undefined && status >= 400 && status < 500 && ![401, 403, 408, 425, 429].includes(status);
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
      signal: AbortSignal.timeout(20_000),
    }).catch((e: unknown) => { throw new GatewayError(`Tap ${method} ${path}: ${(e as Error).name}`); });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const why = (json.errors as { description?: string }[] | undefined)?.[0]?.description;
      throw new GatewayError(`Tap ${method} ${path} -> ${res.status}${why ? ` ${why}` : ''}`, res.status);
    }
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

  private refundResult(json: Record<string, unknown>): GatewayRefundResult {
    const status = String(json.status ?? '').toUpperCase();
    const refundId = typeof json.id === 'string' ? json.id : null;
    if (status === 'REFUNDED') return { status: 'SUCCEEDED', refundId };
    if (['DECLINED', 'FAILED', 'RESTRICTED', 'REJECTED', 'CANCELLED'].includes(status)) {
      const message = (json.response as { message?: string } | undefined)?.message;
      return { status: 'FAILED', refundId, reason: `Tap ${status}${message ? `: ${message}` : ''}` };
    }
    if (!refundId) throw new GatewayError('Tap refund without id');
    return { status: 'PENDING', refundId };
  }

  /** reference.idempotent: a repeated key returns the first refund instead of making another. */
  async refund(i: RefundInput): Promise<GatewayRefundResult> {
    try {
      return this.refundResult(await this.call('POST', '/refunds', {
        charge_id: i.chargeId, amount: i.amount, currency: 'SAR', reason: 'requested_by_customer',
        reference: { merchant: i.key, idempotent: i.key }, post: { url: i.webhookUrl },
      }));
    } catch (e) {
      if (e instanceof GatewayError && isRefusal(e.status)) return { status: 'FAILED', refundId: null, reason: e.message };
      throw e;
    }
  }

  async getRefund(refundId: string): Promise<GatewayRefundResult> {
    return this.refundResult(await this.call('GET', `/refunds/${encodeURIComponent(refundId)}`));
  }
}

/**
 * LOCAL DEVELOPMENT ONLY (NODE_ENV=development): an in-memory gateway. The "payment page" is the site's
 * /pay/<token>/dev-gateway page, where the developer picks paid or declined. No money moves.
 */
export class DevGateway implements PaymentGateway {
  readonly name = 'dev' as const;
  private readonly charges = new Map<string, GatewayCharge & { returnUrl: string }>();
  private readonly refunds = new Map<string, { chargeId: string; amount: number }>();
  async createCharge(i: CreateChargeInput): Promise<{ chargeId: string; redirectUrl: string }> {
    const id = `dev_${randomBytes(9).toString('base64url')}`;
    this.charges.set(id, { id, status: 'INITIATED', amount: i.amount, currency: 'SAR', reference: i.linkId, returnUrl: i.returnUrl });
    return { chargeId: id, redirectUrl: `${i.returnUrl.replace(/\/return$/, '')}/dev-gateway?charge=${id}` };
  }

  async getCharge(chargeId: string): Promise<GatewayCharge | null> {
    const c = this.charges.get(chargeId);
    return c ? { id: c.id, status: c.status, amount: c.amount, currency: c.currency, reference: c.reference } : null;
  }

  async refund(i: RefundInput): Promise<GatewayRefundResult> {
    const refundId = `dev_re_${i.key}`;
    if (this.refunds.has(refundId)) return { status: 'SUCCEEDED', refundId };
    const c = this.charges.get(i.chargeId);
    const before = [...this.refunds.values()].filter((r) => r.chargeId === i.chargeId).reduce((s, r) => s + r.amount, 0);
    if (c?.status !== 'CAPTURED' || Math.round((before + i.amount) * 100) > Math.round(c.amount * 100)) {
      return { status: 'FAILED', refundId: null, reason: c ? 'dev: more than the charge' : 'dev: unknown charge (the API was restarted)' };
    }
    this.refunds.set(refundId, { chargeId: i.chargeId, amount: i.amount });
    return { status: 'SUCCEEDED', refundId };
  }

  /** The dev page's buttons. Returns where to send the browser next. */
  finish(chargeId: string, result: 'CAPTURED' | 'DECLINED'): string | null {
    const c = this.charges.get(chargeId);
    if (!c || c.status !== 'INITIATED') return null;
    c.status = result;
    return `${c.returnUrl}?tap_id=${encodeURIComponent(chargeId)}`;
  }
}
