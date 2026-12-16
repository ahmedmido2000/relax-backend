import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { map, type Observable } from 'rxjs';

/**
 * English for read-only screens. When a request carries `X-Relax-Lang: en`, every `xxxAr` field in the response that
 * has a non-empty `xxxEn` sibling is replaced by the English value (nameAr ← nameEn, bodyAr ← bodyEn, …). A missing or
 * empty English value leaves the Arabic in place. Without the header nothing changes, so editors in the dashboard,
 * which do not send it, still read and write both fields as stored.
 */
export const LANG_HEADER = 'x-relax-lang';

/** Plain fields whose English sibling is not simply `<field>En`. */
const PLAIN_PAIRS: Record<string, string> = { badgeText: 'badgeEn' };

function hasValue(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (typeof v === 'object') return Object.keys(v as object).length > 0;
  return true;
}

export function localizeToEnglish(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = localizeToEnglish(value[i], seen);
    return value;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    obj[key] = localizeToEnglish(obj[key], seen);
  }
  for (const key of Object.keys(obj)) {
    if (key.endsWith('En')) continue;
    // nameAr ← nameEn, and plain catalog fields: description ← descriptionEn, category ← categoryEn, …
    const enKey = key.endsWith('Ar') ? `${key.slice(0, -2)}En` : (PLAIN_PAIRS[key] ?? `${key}En`);
    if (enKey in obj && hasValue(obj[enKey])) obj[key] = obj[enKey];
  }
  return obj;
}

@Injectable()
export class LocaleInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<{ method?: string; headers?: Record<string, string | string[] | undefined> }>();
    const raw = req.headers?.[LANG_HEADER];
    const lang = (Array.isArray(raw) ? raw[0] : raw)?.toLowerCase();
    if (req.method !== 'GET' || lang !== 'en') return next.handle();
    return next.handle().pipe(map((body: unknown) => localizeToEnglish(body)));
  }
}
