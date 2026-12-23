import type { AccountEmail, MailProvider, NotificationEmail } from './mail.provider.js';

export const RESEND_API_URL = 'https://api.resend.com/emails';
const TIMEOUT_MS = 10_000;

export interface ResendConfig {
  apiKey: string;
  /** Verified sender, e.g. `Let's Relax <no-reply@your-domain>`. Required; never defaulted. */
  from: string;
  /** Optional https base URL of the storefront for clickable links; without it the email carries the code only. */
  linkBaseUrl?: string | null;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Pick<Response, 'ok' | 'status'>>;

/** `name@domain` or `Display Name <name@domain>`. */
export function isValidMailFrom(value: string): boolean {
  return /^(?:[^<>\r\n]{1,100} <[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/.test(value.trim());
}

/** https only, no query or fragment (the token query is appended here). */
export function normalizeLinkBaseUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const COPY = {
  EMAIL_VERIFICATION: {
    subject: 'تأكيد بريدك الإلكتروني - ليتس ريلاكس',
    intro: 'شكراً لتسجيلك في ليتس ريلاكس. لتفعيل حسابك يرجى تأكيد بريدك الإلكتروني.',
    action: 'تأكيد البريد الإلكتروني',
    path: '/verify-email',
    validity: 'صالح لمدة 24 ساعة.',
  },
  PASSWORD_RESET: {
    subject: 'إعادة تعيين كلمة المرور - ليتس ريلاكس',
    intro: 'وصلنا طلب لإعادة تعيين كلمة المرور لحسابك. إذا لم تطلب ذلك يمكنك تجاهل هذه الرسالة.',
    action: 'إعادة تعيين كلمة المرور',
    path: '/reset-password',
    validity: 'صالح لمدة 30 دقيقة.',
  },
} as const;

const COPY_EN = {
  EMAIL_VERIFICATION: {
    subject: "Confirm your email - Let's Relax",
    intro: "Thank you for signing up to Let's Relax. Please confirm your email to activate your account.",
    action: 'Confirm email',
    path: '/en/verify-email',
    validity: 'Valid for 24 hours.',
  },
  PASSWORD_RESET: {
    subject: "Reset your password - Let's Relax",
    intro: "We received a request to reset your account password. If you didn't ask for this, you can ignore this email.",
    action: 'Reset password',
    path: '/en/reset-password',
    validity: 'Valid for 30 minutes.',
  },
} as const;

/** Greeting per language; without a name it is just "Hello,". */
const greet = (en: boolean, name: string) => `${en ? 'Hello' : 'مرحباً'}${name.trim() ? ` ${name.trim()}` : ''}${en ? ',' : '،'}`;

const FONT = "font-family:'Segoe UI',Tahoma,Arial,sans-serif";
const para = (html: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.8;color:#2b2416;white-space:pre-line">${html}</p>`;
const buttonHtml = (url: string, label: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="background:#d8b43a;border-radius:10px"><a href="${url}" style="display:inline-block;padding:14px 32px;font-size:16px;font-weight:bold;color:#1a1408;text-decoration:none;${FONT}">${label}</a></td></tr></table>`;
const codeHtml = (code: string) =>
  `<p dir="ltr" style="margin:0 0 20px;padding:16px;background:#faf5e4;border:1px solid #d8b43a;border-radius:10px;text-align:center;font-family:monospace;font-size:28px;font-weight:bold;color:#1a1408;word-break:break-all">${escapeHtml(code)}</p>`;

/** The brand layout: logo on black, content on white. Tables and inline styles, as mail apps need. `body` is safe HTML. */
function layout(en: boolean, siteUrl: string | null, body: string): string {
  const brand = en ? "Let's Relax" : 'ليتس ريلاكس';
  const logo = siteUrl
    ? `<img src="${escapeHtml(siteUrl)}/images/logo-full.png" alt="${escapeHtml(brand)}" height="96" style="height:96px;width:auto;border:0;color:#d8b43a;font-size:22px">`
    : `<span style="font-size:22px;font-weight:bold;color:#d8b43a">${brand}</span>`;
  const dir = en ? 'ltr' : 'rtl';
  return `<div dir="${dir}" lang="${en ? 'en' : 'ar'}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f1ea"><tr><td align="center" style="padding:24px 12px">`
    + `<table role="presentation" dir="${dir}" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;${FONT}">`
    + `<tr><td align="center" style="background:#000000;padding:24px">${logo}</td></tr>`
    + `<tr><td align="${en ? 'left' : 'right'}" style="padding:32px 28px 16px">${body}</td></tr>`
    + `<tr><td align="center" style="padding:16px 28px 24px;border-top:1px solid #eee6cf;font-size:13px;color:#6b6250">${brand}</td></tr>`
    + '</table></td></tr></table></div>';
}

/**
 * P2: Resend (https://resend.com) over native fetch. Errors never include the API key, recipient, name, token or the
 * provider's response body; this class logs nothing. The caller (CustomerAuthService) catches failures.
 */
export class ResendMailProvider implements MailProvider {
  readonly configured = true;
  private readonly linkBaseUrl: string | null;

  constructor(
    private readonly config: ResendConfig,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
  ) {
    if (!config.apiKey || !isValidMailFrom(config.from)) throw new Error('Resend provider requires RESEND_API_KEY and a valid MAIL_FROM.');
    this.linkBaseUrl = normalizeLinkBaseUrl(config.linkBaseUrl);
  }

  async send(message: AccountEmail): Promise<void> {
    await this.post(message.kind, JSON.stringify({ from: this.config.from.trim(), to: [message.to], ...this.render(message) }));
  }

  /** P7: lifecycle notification in the customer's language; the customer name and lines are HTML-escaped. */
  async sendNotification(message: NotificationEmail): Promise<void> {
    const en = message.locale === 'en';
    const greeting = greet(en, message.recipientName);
    // The code goes under the first line, in the email and in its plain-text copy.
    const [first = '', ...rest] = message.lines;
    const html = layout(en, this.linkBaseUrl, para(escapeHtml(greeting)) + this.line(first, en) + (message.code ? codeHtml(message.code) : '') + rest.map((l) => this.line(l, en)).join(''));
    const text = [greeting, first, ...(message.code ? [message.code] : []), ...rest].join('\n\n');
    await this.post(message.kind, JSON.stringify({ from: this.config.from.trim(), to: [message.to], subject: message.subject, html, text }));
  }

  /** One line of text. A link to our own site at its end becomes a button; any other address stays plain text. */
  private line(text: string, en: boolean): string {
    const at = this.linkBaseUrl ? text.indexOf(`${this.linkBaseUrl}/`) : -1;
    const url = at < 0 ? '' : text.slice(at).trim();
    if (!url || /[\s"'<>]/.test(url)) return para(escapeHtml(text));
    return para(escapeHtml(text.slice(0, at).trim())) + buttonHtml(escapeHtml(url), en ? 'Open' : 'افتح الرابط');
  }

  private async post(kind: string, body: string): Promise<void> {
    let status: number;
    try {
      const res = await this.fetchImpl(RESEND_API_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.config.apiKey}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return;
      status = res.status;
    } catch {
      throw new Error(`Resend request failed for ${kind} email (network error or timeout).`);
    }
    throw new Error(`Resend rejected ${kind} email (HTTP ${status}).`);
  }

  /** Message in the customer's language; the token is URL-safe base64 and is only URI-encoded into the link. */
  render(message: AccountEmail): { subject: string; html: string; text: string } {
    const en = message.locale === 'en';
    const copy = en ? COPY_EN[message.kind] : COPY[message.kind];
    const link = this.linkBaseUrl ? `${this.linkBaseUrl}${copy.path}?token=${encodeURIComponent(message.token)}` : null;
    const action = link ? buttonHtml(escapeHtml(link), copy.action) : para(en ? 'Confirmation code:' : 'رمز التأكيد:') + codeHtml(message.token);
    const html = layout(en, this.linkBaseUrl, para(escapeHtml(greet(en, message.recipientName))) + para(copy.intro) + action + para(copy.validity));
    const text = [greet(en, message.recipientName), copy.intro, link ?? `${en ? 'Confirmation code:' : 'رمز التأكيد:'} ${message.token}`, copy.validity].join('\n\n');
    return { subject: copy.subject, html, text };
  }
}
