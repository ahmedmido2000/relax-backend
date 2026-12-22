# AGENTS.md: Let's Relax backend

> **Current work in progress:** read `../HANDOFF.md` (in the parent folder `relax-project/`) before anything else. It has the exact state, the rules and the next task.

Arabic-first (Arabic + English) booking platform for a single luxury home-spa business in Saudi Arabia.
There is one business and no `tenantId`. SaaS screens (billing, marketplace add-ons) stay behind feature flags for later.
Frontend: `F:\relax\frontend` (React 19 + Vite). Backend: this repo. Each is its own git repo.
Full analysis: `docs/RECON_REPORT.md`. Status and backlog: `PROGRESS.md`.

## Stack
NestJS 12 (ESM, `"type": "module"`) · TypeScript 6 (strict, nodenext) · Prisma 7 (`prisma-client` generator + `@prisma/adapter-pg`) · PostgreSQL 17 · argon2 · JWT (`@nestjs/jwt`) · class-validator · Swagger.

## Fresh clone setup (Windows, PowerShell)
```
npm install
copy .env.example .env      # set DATABASE_URL password, JWT_SECRET (48+ random bytes), SEED_ADMIN_PASSWORD
npm run prisma:generate     # generate the Prisma client into src/generated (gitignored)
npm run db:start            # terminal 1: embedded PostgreSQL 17 on :5433, data in .pgdata/ (Ctrl+C stops it)
npm run db:migrate          # terminal 2: apply migrations
npm run db:seed             # cities/branches from the frontend mock + first admin from SEED_ADMIN_*
npm run dev                 # build + start API on :4000
```

## Day-to-day
```
npm run db:start            # start PostgreSQL (terminal 1)
npm run dev                 # build + start API (terminal 2)
npm run typecheck           # tsc --noEmit (src, prisma, scripts)
npm run test:smoke          # end-to-end checks against the running API (login limiter: max ~2 runs/minute)
npm run seed:parity         # exact seed values vs API (only on a freshly seeded DB, before admin edits)
npm run test:packages       # unit checks for package mapping/visibility (no DB needed)
npm run admin:set-password  # change an admin password: hidden prompt, or NEW_ADMIN_PASSWORD env; never printed
npm run db:stop             # stop PostgreSQL from another terminal
```
- **Rate limits:** 120 requests per minute per IP on every route. Login is limited to 5 attempts per minute per IP + email. Both return 429 `RATE_LIMITED`. Config is in `src/common/rate-limit.ts`, using in-memory storage (one instance).
- `DATABASE_URL` is the single database switch. To use Docker or a managed PostgreSQL, point it there and skip `db:start`/`db:stop`. No code changes are needed. `embedded-postgres` is a dev-only dependency.
- Swagger: http://localhost:4000/api/docs (disabled when `NODE_ENV=production`).
- Frontend: set `VITE_USE_REAL_API=true` and `VITE_API_URL=http://localhost:4000/api/v1` in `frontend/.env.local`.

## Conventions
- **Layout:** one folder per domain under `src/<domain>/` containing `*.module.ts`, `*.controller.ts`, `*.service.ts` and `dto/`. Relative imports use the `.js` extension (ESM).
- **Routes:** prefixed with `/api/v1`. Plural resources. `PATCH` for partial updates. No hard deletes for reference data (use `active`).
- **Auth:** a global guard means **every route needs a JWT unless marked `@Public()`**. Restrict roles with `@Roles('ADMIN')`. The token goes in `Authorization: Bearer <jwt>`.
- **Errors:** always `{ "error": { "code": "SOME_CODE", "details"?: ... } }`. Codes live in `src/common/error-codes.ts`. Throw `AppException(code, status)`. **Never return translated sentences.** The frontend maps codes to text (`frontend/src/lib/http.ts`).
- **Validation:** global pipe (`src/common/validation.ts`) with `whitelist` and `forbidNonWhitelisted`. Failures return 400 `VALIDATION_FAILED` with `details.fields = [{ field: "phone" | "neighborhoods.0.nameAr", errors: ["matches", ...] }]`, where the errors are class-validator constraint names. The UI maps field + constraint to its own text. Use `@Trim()` on required text fields.
- **Success bodies:** plain JSON matching the frontend types in `frontend/src/types/domain.ts`, with extra fields allowed. Paginated lists return `{ items, total, page, pageSize, totalPages }`. Small reference tables (cities, branches) return plain arrays.
- **Bilingual data:** `<field>Ar` is required and `<field>En` is nullable. Responses expose both, and clients fall back to Arabic. Enum values are English codes, never Arabic strings.
- **Database naming:** snake_case tables and columns via `@@map`/`@map`. Timestamps are `timestamptz`, stored in UTC. Business timezone is `Asia/Riyadh`. Appointments are a local date plus `HH:mm`.
- **Catalog lifecycle:** services, add-ons, highlights, categories and packages are archived by setting `active = false`. They are **never hard-deleted through the API**, and deletion is forbidden once orders reference them. Anonymous callers see active rows only; admins see all.
- **Category rule:** an active service must belong to an active category. A category with active services cannot be deactivated (409 `CATEGORY_HAS_ACTIVE_SERVICES`), an active service cannot be placed in an inactive category (400 `CATEGORY_INACTIVE`), and public service reads also hide services whose category is inactive. Services are never reassigned implicitly.
- **Package visibility:** visitors only see active packages whose services are all available (service active AND its category active). Package service names are always read from the current services, never stored. `savings` is derived, never stored.
- **Package writes:**
  - At least 2 unique, existing services. `originalPrice` is null or greater than `price`; there is no rule tying `price` to the services' total.
  - Activating, or changing services on a package that ends up active, requires every service to be available. Inactive drafts may contain unavailable services.
  - A package whose service becomes unavailable later stays active but hidden, and remains editable.
  - Replacing services happens in one transaction (link rows only). No DELETE route.
- **Rating cache:** `rating` and `reviewsCount` on services stay a seeded, non-writable cache until the reviews module recomputes them.
- **Seeds:** idempotent (upserts). Reuse frontend mock ids (e.g. `city-riyadh`) while the frontend is migrating.

## Money (the server is the source of truth)
- **Database:** `Decimal(12,2)` in SAR. Arithmetic uses `Prisma.Decimal` (`src/common/money.ts`), never floats.
- **API:** a **JSON number in SAR rounded to 2 decimals** (e.g. `25`, `172.5`). Inputs accept at most 2 decimals.
- **Totals:** never trust client-sent totals. The server recomputes everything (`POST /orders/quote` in W4).
- **VAT:** prices are **VAT-inclusive**, so `vat = gross × rate / (1 + rate)`. With the 15% rate that is `gross × 15/115`. The rate is read from settings (`vatRate`, default 0.15).
- **Discount order:** line discounts → one coupon → admin manual discount → add delivery fee → derive VAT. Vouchers and gift cards come later.

## Business defaults (configurable in settings/tables; no code change needed to adjust)
| Rule | Default | Where it will live |
|---|---|---|
| Staff commission | **30%** of the service net price excluding VAT (add-ons included), earned when a booking is COMPLETED. Per-staff override. Tips go 100% to staff. Common Saudi home-spa range is 30–40%. | `settings.defaultCommissionRate` + `staff.commissionRate` (W2/W4) |
| Cancellation | ≥12h before: free · 3–12h: **50%** fee · <3h or no-show: **100%** fee · admin-initiated: no fee | `cancellation_policies` table (`minHoursBefore`, `feePercent`) (W4) |
| Loyalty | Earned only when a booking is COMPLETED **and** its order is PAID: `loyaltyPointsPerSar` × net excluding VAT. Ledger rows only, never a bare counter. | `settings` + `loyalty_transactions` (W4) |
| Guest booking | Phone OTP required; the client record is created on verify | W3 |
| Booking confirmation | Online payment → CONFIRMED; cash/bank transfer → PENDING until an admin confirms the payment | W4 |

## Payments (design, W4+)
- **Abstraction:** a `PaymentProvider` interface (`createPayment`, `verifyWebhook`, `refund`) with adapters.
- **Enabled from the start:** `CASH` and `BANK_TRANSFER`, both confirmed manually by an admin.
- **One sandbox gateway** to prove the full flow end to end. Choose it after verifying that it supports SAR.
- **Disabled slots** for Moyasar, Tap, HyperPay, Tabby, Tamara and STC Pay. Enabling one = setting its env vars + a settings toggle.
- **Card data:** never stored. Keep only the gateway reference and last4 if the gateway returns it.
- **Webhooks:** verify the signature and stay idempotent (unique `(provider, eventId)`).

## Hard rules
- Never commit `.env` or secrets. `.env.example` holds names only.
- Hash passwords with argon2. Never log passwords or tokens.
- Availability and booking creation must check conflicts **inside a DB transaction** (row lock or exclusion constraint) to prevent double booking.
- Keep Arabic intact: the database is UTF-8 and the smoke test checks the Arabic round trip.
- Arabic texts sent to users (notifications, emails, SMS, seed content) are Modern Standard Arabic, never Egyptian dialect, and address the reader in the masculine form (لديك، اختر), never the feminine.
- One vertical slice at a time: schema → migration → seed → DTOs → service → controller + guard → Swagger → frontend switch behind `VITE_USE_REAL_API` → verify → commit → update PROGRESS.md.
- Run the cheapest check that proves the slice: `npm run typecheck` + `npm run test:smoke`.
