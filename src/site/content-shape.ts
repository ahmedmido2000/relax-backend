import { IMAGE_URL } from '../common/catalog-media.js';
import type { ContentKey } from './dto/site.dto.js';

/** Home sections the dashboard may hide (the storefront keeps its order). */
export const HOME_SECTIONS = ['categories', 'featured', 'packages', 'steps', 'reviews', 'cities', 'gallery', 'why-us', 'payment', 'faq'] as const;
const LINK = /^(\/[^\s]*|https:\/\/[^\s]+)$/;
const ISO = (v: unknown) => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** What a known key answers before anyone saves it: the right shape, empty. The site then shows its built-in texts. */
export function emptyContent(key: ContentKey): Record<string, unknown> {
  switch (key) {
    case 'faq':
    case 'banners':
      return { items: [] };
    case 'home':
      return { hero: { titleAr: '', subtitleAr: '', ctaAr: '' }, featuredServiceIds: [], featuredPackageIds: [], hiddenSections: [] };
    case 'contact':
      return { phone: '', whatsapp: '', email: '', hoursAr: '' };
    case 'business':
      return { legalNameAr: '', legalNameEn: '', crNumber: '', vatNumber: '', nationalAddressAr: '', nationalAddressEn: '' };
    default:
      return { titleAr: '', subtitleAr: '', sections: [] };
  }
}

/** Banners still running at `now` (active and inside their optional window), in sort order. Public view. */
export function liveBanners(body: unknown, now: Date): unknown {
  const b = (body ?? {}) as { items?: Record<string, unknown>[] };
  const items = (b.items ?? [])
    .filter((x) => x.active !== false)
    .filter((x) => !x.startsAt || Date.parse(x.startsAt as string) <= now.getTime())
    .filter((x) => !x.endsAt || Date.parse(x.endsAt as string) > now.getTime())
    .sort((x, y) => Number(x.sortOrder ?? 0) - Number(y.sortOrder ?? 0));
  return { ...b, items };
}

/** Returns field errors for a content body (empty = valid). Kept strict so the storefront can trust the shape. */
export function contentShapeErrors(key: ContentKey, body: unknown): string[] {
  const errors: string[] = [];
  const str = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
  if (typeof body !== 'object' || body === null) return ['body'];
  const b = body as Record<string, unknown>;
  const optStr = (v: unknown, max: number) => v == null || str(v, max);
  if (key === 'banners') {
    if (!Array.isArray(b.items) || b.items.length > 20) return ['items'];
    b.items.forEach((it, i) => {
      const x = (it ?? {}) as Record<string, unknown>;
      if (!str(x.id, 100)) errors.push(`items.${i}.id`);
      if (!str(x.titleAr, 200)) errors.push(`items.${i}.titleAr`);
      if (!optStr(x.subtitleAr, 500)) errors.push(`items.${i}.subtitleAr`);
      if (typeof x.imageUrl !== 'string' || !IMAGE_URL.test(x.imageUrl)) errors.push(`items.${i}.imageUrl`);
      if (x.linkUrl != null && (typeof x.linkUrl !== 'string' || !LINK.test(x.linkUrl) || x.linkUrl.length > 500)) errors.push(`items.${i}.linkUrl`);
      if (!optStr(x.ctaAr, 60)) errors.push(`items.${i}.ctaAr`);
      if (x.active != null && typeof x.active !== 'boolean') errors.push(`items.${i}.active`);
      if (x.sortOrder != null && !Number.isInteger(x.sortOrder)) errors.push(`items.${i}.sortOrder`);
      if (x.startsAt != null && !ISO(x.startsAt)) errors.push(`items.${i}.startsAt`);
      if (x.endsAt != null && !ISO(x.endsAt)) errors.push(`items.${i}.endsAt`);
      if (ISO(x.startsAt) && ISO(x.endsAt) && Date.parse(x.startsAt as string) >= Date.parse(x.endsAt as string)) errors.push(`items.${i}.endsAt`);
    });
    const ids = b.items.map((it) => (it as { id?: unknown })?.id);
    if (new Set(ids).size !== ids.length) errors.push('items.id.unique');
    return errors;
  }
  if (key === 'home') {
    const h = (b.hero ?? {}) as Record<string, unknown>;
    if (typeof b.hero !== 'object' || b.hero === null) errors.push('hero');
    if (!str(h.titleAr, 200)) errors.push('hero.titleAr');
    if (!optStr(h.subtitleAr, 500)) errors.push('hero.subtitleAr');
    if (!optStr(h.ctaAr, 60)) errors.push('hero.ctaAr');
    if (h.imageUrl != null && (typeof h.imageUrl !== 'string' || !IMAGE_URL.test(h.imageUrl))) errors.push('hero.imageUrl');
    const ids = (v: unknown) => v == null || (Array.isArray(v) && v.length <= 20 && v.every((x) => str(x, 100)));
    if (!ids(b.featuredServiceIds)) errors.push('featuredServiceIds');
    if (!ids(b.featuredPackageIds)) errors.push('featuredPackageIds');
    if (b.hiddenSections != null && !(Array.isArray(b.hiddenSections) && b.hiddenSections.every((x) => (HOME_SECTIONS as readonly unknown[]).includes(x)))) {
      errors.push('hiddenSections');
    }
    return errors;
  }
  if (key === 'contact') {
    // Site contact details edited from the dashboard: call number (any Saudi format, unified 9200/800 included),
    // WhatsApp number (digits with country code, for wa.me), email and working hours.
    if (!str(b.phone, 30) || !/^\+?[0-9 ()-]{4,30}$/.test(String(b.phone))) errors.push('phone');
    if (typeof b.whatsapp !== 'string' || !/^[0-9]{8,15}$/.test(b.whatsapp)) errors.push('whatsapp');
    if (!str(b.email, 254) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email))) errors.push('email');
    if (!optStr(b.hoursAr, 120)) errors.push('hoursAr');
    return errors;
  }
  if (key === 'business') {
    // Legal business details (commercial registration, VAT certificate, national address) shown in the site footer
    // and on tax invoices. Each field may stay empty until the owner fills it; a filled one must be well formed.
    const opt = (v: unknown, re: RegExp) => v == null || v === '' || (typeof v === 'string' && re.test(v));
    const text = (v: unknown, max: number) => v == null || v === '' || str(v, max);
    if (!text(b.legalNameAr, 200)) errors.push('legalNameAr');
    if (!text(b.legalNameEn, 200)) errors.push('legalNameEn');
    if (!opt(b.crNumber, /^[0-9]{10}$/)) errors.push('crNumber');
    if (!opt(b.vatNumber, /^3[0-9]{13}3$/)) errors.push('vatNumber');
    if (!text(b.nationalAddressAr, 300)) errors.push('nationalAddressAr');
    if (!text(b.nationalAddressEn, 300)) errors.push('nationalAddressEn');
    return errors;
  }
  if (key === 'faq') {
    if (!Array.isArray(b.items) || b.items.length > 200) return ['items'];
    b.items.forEach((it, i) => {
      const x = (it ?? {}) as Record<string, unknown>;
      if (!str(x.id, 100)) errors.push(`items.${i}.id`);
      if (!str(x.category, 100)) errors.push(`items.${i}.category`);
      if (!str(x.question, 500)) errors.push(`items.${i}.question`);
      if (!str(x.answer, 5000)) errors.push(`items.${i}.answer`);
    });
    const ids = b.items.map((it) => (it as { id?: unknown })?.id);
    if (new Set(ids).size !== ids.length) errors.push('items.id.unique');
  } else {
    if (!str(b.titleAr, 200)) errors.push('titleAr');
    if (b.subtitleAr != null && !str(b.subtitleAr, 500)) errors.push('subtitleAr');
    if (!Array.isArray(b.sections) || b.sections.length === 0 || b.sections.length > 50) return [...errors, 'sections'];
    b.sections.forEach((s, i) => {
      const x = (s ?? {}) as Record<string, unknown>;
      if (!str(x.heading, 200)) errors.push(`sections.${i}.heading`);
      if (!str(x.body, 10000)) errors.push(`sections.${i}.body`);
    });
  }
  return errors;
}
