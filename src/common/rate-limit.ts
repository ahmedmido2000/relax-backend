import { SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';

const LOGIN_THROTTLE_KEY = 'loginThrottle';

/** Marks a route for the strict login limiter (per IP + email). */
export const LoginRateLimit = () => SetMetadata(LOGIN_THROTTLE_KEY, true);

const isLoginRoute = (ctx: ExecutionContext): boolean =>
  Reflect.getMetadata(LOGIN_THROTTLE_KEY, ctx.getHandler()) === true;

const GIFT_CARD_THROTTLE_KEY = 'giftCardRedeemThrottle';
/** F7: marks the gift card redemption route for the strict redemption limiter (per IP). */
export const GiftCardRedeemRateLimit = () => SetMetadata(GIFT_CARD_THROTTLE_KEY, true);
const isGiftCardRoute = (ctx: ExecutionContext): boolean =>
  Reflect.getMetadata(GIFT_CARD_THROTTLE_KEY, ctx.getHandler()) === true;
export const GIFT_CARD_REDEEM_LIMIT = { ttl: 60_000, limit: 5 };

const PUBLIC_FORM_THROTTLE_KEY = 'publicFormThrottle';
/** Site: anonymous forms (contact message, gift card request): 5 submissions / 10 minutes per IP, counted per form. */
export const PublicFormRateLimit = () => SetMetadata(PUBLIC_FORM_THROTTLE_KEY, true);
const isPublicFormRoute = (ctx: ExecutionContext): boolean =>
  Reflect.getMetadata(PUBLIC_FORM_THROTTLE_KEY, ctx.getHandler()) === true;
export const PUBLIC_FORM_LIMIT = { ttl: 10 * 60_000, limit: 5 };

/**
 * - `default`: every route, 120 requests / minute per client IP.
 * - `login`: routes marked with @LoginRateLimit(), 5 attempts / minute per IP + email.
 * - `giftCard` (F7): routes marked with @GiftCardRedeemRateLimit(), 5 redemption attempts / minute per IP.
 * Exceeding either returns 429 `{ error: { code: "RATE_LIMITED" } }`.
 * Storage: `login` and `giftCard` count in Postgres (shared across instances), `default` in memory (rate-limit-storage.ts).
 * Behind a reverse proxy, `req.ip` is the real client IP via Express `trust proxy` (fixed hop count, common/trust-proxy.ts).
 */
export const throttlerOptions: ThrottlerModuleOptions = {
  throttlers: [
    { name: 'default', ttl: 60_000, limit: 120 },
    {
      name: 'login',
      ttl: 60_000,
      limit: 5,
      skipIf: (ctx) => !isLoginRoute(ctx),
      getTracker: (req: Record<string, any>) => {
        const raw = typeof req.body?.email === 'string' ? req.body.email : typeof req.body?.value === 'string' ? req.body.value : '';
        const email = raw.trim().toLowerCase();
        return `${req.ip}|${email}`;
      },
    },
    {
      name: 'giftCard',
      ...GIFT_CARD_REDEEM_LIMIT,
      skipIf: (ctx) => !isGiftCardRoute(ctx),
      getTracker: (req: Record<string, any>) => `gift-card|${req.ip}`,
    },
    {
      name: 'publicForm',
      ...PUBLIC_FORM_LIMIT,
      skipIf: (ctx) => !isPublicFormRoute(ctx),
      getTracker: (req: Record<string, any>) => `public-form|${req.ip}`,
    },
  ],
};
