import { GatewayError, GatewayRejectedError, type CreateChargeInput, type GatewayCharge, type PaymentGateway } from './payment-gateway.js';

interface TabbyPayment {
  id?: string;
  status?: string;
  amount?: string;
  currency?: string;
  order?: { reference_id?: string };
  captures?: { amount?: string }[];
  refunds?: { amount?: string }[];
}
interface TabbySession {
  status?: string;
  payment?: { id?: string };
  configuration?: {
    available_products?: { installments?: { web_url?: string }[] };
    products?: { installments?: { rejection_reason?: string | null } };
  };
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REASONS = ['not_available', 'order_amount_too_high', 'order_amount_too_low'];
const halalas = (rows: { amount?: string }[] | undefined) => (rows ?? []).reduce((s, r) => s + Math.round(Number(r.amount) * 100), 0);

/**
 * Tabby (split in 4), KSA host. Unlike a card charge, a finished checkout is only AUTHORIZED: it must be captured, or
 * the business is not paid. capture() does that in full; a fully captured payment is reported as CAPTURED.
 */
export class TabbyGateway implements PaymentGateway {
  readonly name = 'tabby' as const;
  constructor(
    private readonly secretKey: string,
    private readonly merchantCode: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = 'https://api.tabby.sa',
  ) {}

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/v2${path}`, {
        method,
        headers: { authorization: `Bearer ${this.secretKey}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new GatewayError(`Tabby ${method} ${path}: ${(e as Error).name}`);
    }
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }

  async createCharge(i: CreateChargeInput): Promise<{ chargeId: string; redirectUrl: string }> {
    if (!i.customer.email || !i.customer.phone || !i.buyer) throw new GatewayError('Tabby needs the buyer email, phone and address');
    const amount = i.amount.toFixed(2);
    const { status, json } = await this.call('POST', '/checkout', {
      payment: {
        amount,
        currency: 'SAR',
        description: i.description,
        buyer: { name: i.customer.name || 'Customer', email: i.customer.email, phone: i.customer.phone },
        shipping_address: { city: i.buyer.city, address: i.buyer.address, zip: i.buyer.zip },
        order: { reference_id: i.linkId, items: [{ title: i.description, quantity: 1, unit_price: amount, category: i.category ?? 'Services' }] },
        buyer_history: { registered_since: i.buyer.registeredSince.toISOString(), loyalty_level: i.buyer.paidBookings },
      },
      lang: i.buyer.locale,
      merchant_code: this.merchantCode,
      merchant_urls: { success: i.returnUrl, cancel: `${i.payUrl}?tabby=cancel`, failure: `${i.payUrl}?tabby=failure` },
    });
    if (status !== 200) throw new GatewayError(`Tabby POST /checkout -> ${status}`);
    const s = json as TabbySession;
    const url = s.configuration?.available_products?.installments?.[0]?.web_url;
    if (s.status === 'rejected' || (s.status === 'created' && !url)) {
      const reason = s.configuration?.products?.installments?.rejection_reason ?? '';
      throw new GatewayRejectedError(REASONS.includes(reason) ? reason : 'not_available');
    }
    if (!s.payment?.id || !url?.startsWith('https://')) throw new GatewayError('Tabby session without payment id or url');
    return { chargeId: s.payment.id, redirectUrl: url };
  }

  async getCharge(chargeId: string): Promise<GatewayCharge | null> {
    if (!UUID.test(chargeId)) return null;
    const { status, json } = await this.call('GET', `/payments/${chargeId}`);
    if (status === 404) return null;
    if (status !== 200) throw new GatewayError(`Tabby GET /payments -> ${status}`);
    const p = json as TabbyPayment;
    const state = String(p.status ?? '').toUpperCase();
    // CLOSED alone can also mean cancelled or refunded: paid = the whole amount captured and nothing returned.
    const captured = state === 'CLOSED' && halalas(p.captures) >= halalas([p]) && halalas(p.captures) > 0 && halalas(p.refunds) === 0;
    return {
      id: String(p.id), status: captured ? 'CAPTURED' : state, amount: Number(p.amount), currency: String(p.currency ?? ''),
      reference: p.order?.reference_id ?? null,
    };
  }

  /** Takes the whole authorized amount. reference_id makes a repeat return the first result. */
  async capture(charge: GatewayCharge): Promise<GatewayCharge | null> {
    const { status } = await this.call('POST', `/payments/${charge.id}/captures`, { amount: charge.amount.toFixed(2), reference_id: charge.id });
    // Read back even after an error: the webhook and the customer's return may capture at the same moment.
    const after = await this.getCharge(charge.id);
    if (status !== 200 && after?.status !== 'CAPTURED') throw new GatewayError(`Tabby capture -> ${status}`);
    return after;
  }

  /** Gives up an authorization that is no longer needed; the customer is not charged. */
  async release(chargeId: string): Promise<void> {
    const { status } = await this.call('POST', `/payments/${chargeId}/close`);
    if (status !== 200) throw new GatewayError(`Tabby close -> ${status}`);
  }
}
