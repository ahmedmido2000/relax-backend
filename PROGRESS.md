# PROGRESS

## Current state
_Updated 2026-11-22. Read this first; the history below is unchanged._

**Repositories**
- Backend: `main` @ `8ae825f` (fix(S6): validate service original pricing). Uncommitted Staff Batch 1 work: 13 modified, 24 untracked files (staff, holidays, notifications, audit, auth token versioning and password change, W2 migration, staff tests). Not committed yet; preserve it.
- Frontend: `main` @ `8b583c7` (feat(S7): make homepage catalog-driven). Working tree clean. Catalog stabilization slices S1–S7 are committed.
- Neither repo has a remote.

**Implementation status**
- W1 Slice 3A (benefits & includes): manually tested and accepted (reported by the user).
- W1 Slice 3B (add-ons): implemented and committed (backend `5c975e8`, frontend `fdb998a`); no rebuild needed.
- Staff Batch 1 backend (W2): implemented, including session revocation (`tokenVersion`) and exact-key audit redaction. Migration `20261121160000_w2_staff` applied to the local dev database; backend verified running with the new routes.
- Staff frontend: still mock; not connected to the real staff, schedule or holiday APIs.
- Customer bookings and orders: no real end-to-end booking flow yet. Real API mode blocks booking creation (`ORDER_CREATION_AVAILABLE`).
- Real API mode connects only cities/branches, services (categories, highlights, add-ons) and packages, plus admin login. Most other admin modules still use mock data.
- Pricing/discount audit: pending (no report yet).
- Decision D29 (W2 notifications): admin audit log only; staff in-app only; no SMS/WhatsApp/email notifications.

**Database and runtime (local development only; no production database exists)**
- `prisma migrate status`: 4 migrations, schema up to date (checked 2026-11-22).
- Local ports: API 4000, frontend 3000, embedded PostgreSQL 5433.

**Approved beta decisions**
- Users: internal team and invited real customers. Payment: manual only. Customer verification: email.
- Discounts: percentage or fixed amount; one discount per order; no stacking (automatic discounts never combine with coupons).

**Next step:** Complete pricing/discount audit and define the first implementation slice for end-to-end beta.

## Done
### Arabic + English (2026-12-16)
- **URLs:** Arabic at `/path`, English at `/en/path` (site, customer account, dashboard, staff portal). The switch keeps the current page.
- **Reads:** `X-Relax-Lang: en` on a GET makes `LocaleInterceptor` swap each `xxxAr` for a non-empty `xxxEn` (missing English falls back to Arabic). Dashboard screens never send it, so editors get both fields.
- **Editing:** English fields for services, packages, add-ons, categories, cities/districts, branches, holidays, specialists (specialty, bio), automatic offers, and an Arabic/English switch in site content (`bodyEn`, same shape as `bodyAr`).
- **Customer language:** `users.locale` (`ar`/`en`) is set at sign-up and every customer sign-in from the site language. Verification, password-reset and booking/payment emails go in that language (English = LTR, `/en` links); in-app notifications store `titleEn`/`bodyEn` too.
- **English copy is a draft** written for the client to review. Changing language while signed in takes effect for emails at the next sign-in.
- Still Arabic on the English site: district names in the booking steps (bookings validate by Arabic name).

### W0: scaffold + admin auth + cities/branches (2026-11-18)
- **Backend:** NestJS 12, Prisma 7, embedded PostgreSQL 17 (`db:start`/`db:stop`), global JWT guard, `@Roles`, error-code filter, Swagger.
- **Tables:** `users`, `cities`, `neighborhoods`, `branches` (bilingual columns, Decimal money).
- **Endpoints:** `POST /auth/login`, `GET /auth/me`, `GET|POST /cities`, `GET|PATCH /cities/:id`, `GET|POST /branches` (`?cityId`), `GET|PATCH /branches/:id`.
- **Frontend** (behind `VITE_USE_REAL_API`): `src/lib/http.ts` (new); `api.getCitiesAndBranches` and `api.toggleBranchActive` use the API; admin login uses the API. In real mode there is no default admin and no demo shortcut for admin.
- **Verified:** `npm run typecheck`, `npm run build`, `db:seed`, and `npm run test:smoke` (11 checks). Frontend: `tsc --noEmit` and `npm run build`. CORS and env injection checked with curl.
- **Not verified:** clicking through the admin UI. The in-app browser refused to open localhost.

### W0 follow-ups, Part A (2026-11-18)
- `@nestjs/throttler`: global limit of 120/min per IP; login limit of 5/min per IP + email; returns 429 `RATE_LIMITED`.
- Swagger: create routes documented as 201; 401/403/400/404/429 documented with the `{ error: { code } }` schema.
- `npm run admin:set-password`.
- The fresh clone setup section is in AGENTS.md.
- Smoke test grew to 14 checks: 403 FORBIDDEN, tampered-token 401, and login 429.
- Seeded delivery fees match the frontend mock (Riyadh 0, Jeddah 0, Dammam 25, Makkah 30).

### W0 follow-ups, Part B: Cities & Branches admin UI (2026-11-18)
- Admin page now has **add/edit city** (Ar/En name, delivery fee, active, Ar/En neighborhoods) and **add/edit branch** (city, Ar/En name, phone, Ar/En address, Ar/En working hours, active). Works in both mock and real-API mode.
- Backend: validation errors are now structured (`details.fields[{ field, errors[] }]`). `GET /cities` adds `neighborhoodItems` (with `nameEn`). Required Arabic text fields are trimmed.
- Smoke test grew to 15 checks.
- **Not verified:** clicking through the UI. The browser pane resolves `.claude/launch.json` from the old Arabic-named folder, which must stay untouched.

### Fix: null on PATCH (2026-11-18)
- Sending `null` for optional text (English names, addresses, branch working hours) on update returned 500 `INTERNAL_ERROR` (`null.trim()`). Now `null`, `""` or whitespace clears the field (stored as NULL).
- `null` for a required field (`nameAr`, `phone`, `cityId`, `addressAr`, `active`, `deliveryFee`, …) now returns 400 `VALIDATION_FAILED` with `errors: ["isNotEmpty"]` instead of a database 500.
- Helpers: `optionalText()` / `rejectNullFields()` in `src/common/validation.ts`. Smoke test grew to 17 checks.

### W1 Slice 1: services catalog (2026-11-18)
- **Migration `w1_services`** creates four new tables (existing tables untouched):
  - `service_categories`: slug unique, `nameAr`/`nameEn?`, `sortOrder`, `active`.
  - `services`: the mock `SpaService` scalars, `categoryId` FK (required), money `Decimal(12,2)` VAT-inclusive, `sortOrder` keeping mock order.
  - `service_addons`: child of a service, ids `add-1..add-9`.
  - `service_highlights`: child of a service, `kind` = BENEFIT | INCLUDE, `textAr`/`textEn?`, same pattern as city → neighborhoods.
- **Seed** (idempotent, upsert-only) from `prisma/seed-data/services.json`, exported verbatim from the frontend mock:
  - 5 categories (ids `cat-<slug>`, exact Arabic names; English names added).
  - 8 services (`srv-1..8`), 9 add-ons, 50 highlights (ids `<service>-benefit-N` / `<service>-include-N`).
- **`rating` / `reviewsCount`:** a seeded marketing cache. Not writable via the API; to be recomputed from real reviews when the reviews module lands (W5).
- **API `/api/v1/services`:**
  - `GET` list and `GET :id` are public and return the mock `SpaService` shape exactly (`category` = Arabic name; `addons[]`, `benefits[]`, `includes[]` as Arabic, in mock order; `originalPrice` omitted when absent), plus additive `categoryId` and `categoryEn`.
  - Admin `POST` and `PATCH` cover service scalars + `categoryId` only.
  - Error codes: `SERVICE_NOT_FOUND` (404), `CATEGORY_NOT_FOUND` (400), `SERVICE_SLUG_TAKEN` (409).
- **Visibility rule:** anonymous callers only see `active` services (an inactive id returns 404). Callers with an admin token also see inactive ones. To support this, the auth guard now reads a valid token on `@Public()` routes without ever failing. All 8 mock services are active, so the storefront output is unchanged.
- **Read-only this slice:** add-ons, highlights and categories. Their forms are later slices.
- **Smoke test** grew to 21 checks. The public list deep-equals the frontend mock. The admin create check uses one fixed inactive service, `zz-smoke-service`, which is never shown publicly; re-runs accept 409 instead of creating more rows.

## Catalog roadmap (W1 definition-of-done ladder)
| Slice | Scope | Status |
|---|---|---|
| S1 | Services schema + seed + read API + admin POST/PATCH (scalars + categoryId); frontend read path | Done |
| S2 | Service add/edit forms (admin) + `GET /service-categories` (read) | Done |
| S3 | Add-on management (per-service add-ons: create/edit/deactivate, order) | Done (built as S3B) |
| S4 | Benefits/includes management (service highlights, Ar/En, order) | Done (built as S3A) |
| S5 | Category management (create/edit/deactivate, order) | Done (built as S4) |
| S6 | Packages: bundle of services, fixed price, optional `originalPrice`, total duration, active/popular, `sortOrder` | Done (built as S5A + S5B) |
| S7 | Package pricing inside orders/quote | Not a new slice: part of W4 (`/orders/quote`) |

**Deferred explicitly:** a package validity period and usage-count/redemption credits belong to a later **purchases** slice, after payments. No such columns exist in W1.

### W1 Slice 2: service forms + categories read (2026-11-18)
- **Smoke regression fix:** the exact-value mock-parity check broke as soon as an admin edited a seeded service. Smoke now runs a **contract** check instead:
  - seeded ids in seed order;
  - every mock field present with the right type;
  - Arabic text non-empty;
  - add-on ids and shape match `prisma/seed-data/services.json`;
  - category names non-empty.
- **Seed parity:** the exact-value comparison moved to `npm run seed:parity` (`scripts/seed-parity.mjs`). Run it **on a freshly seeded database only**.
- **`GET /api/v1/service-categories`:** public. Anonymous callers see active categories only; an admin token sees all. Returns `id, slug, nameAr, nameEn, sortOrder, active`. No write endpoints for categories, add-ons or highlights.
- **`/services` response:** gains additive `shortDescriptionEn`, `descriptionEn` and `sortOrder`, so the admin edit form can prefill them. The mock shape is unchanged.
- **Verified:** `npm run typecheck` and `npm run build` (exit 0). After a restart from a fresh `dist`, `npm run test:smoke` passed 22 checks. `npm run seed:parity` reported all 8 seeded services matching.

### W1 Slice 3A: service benefits & includes management (2026-11-18)
- **Admin endpoints** (role ADMIN; uses the existing `service_highlights` table, no schema change):
  - `POST /api/v1/services/:serviceId/highlights` with `{ kind: BENEFIT|INCLUDE, textAr, textEn?, sortOrder?, active? }` → 201. Default `sortOrder` places the item after the last one of the same kind.
  - `PATCH /api/v1/services/:serviceId/highlights/:id` with `{ textAr?, textEn?, sortOrder?, active? }`. **Deactivate = `{ active: false }`.** `kind` cannot change (400).
  - `PUT /api/v1/services/:serviceId/highlights/order` with `{ kind, ids[] }`. `ids` must be exactly that kind's highlights; they get `sortOrder` 1..n atomically. Otherwise 400 `HIGHLIGHT_ORDER_MISMATCH`.
  - **No DELETE:** highlights are never hard-deleted.
- **Error codes:** `SERVICE_NOT_FOUND` (404), `HIGHLIGHT_NOT_FOUND` (404, also for a highlight of another service), `HIGHLIGHT_ORDER_MISMATCH` (400), `VALIDATION_FAILED` (`kind` → `isIn`; `textAr` → `minLength` after trim).
- **Public `GET /services`:**
  - `benefits[]` / `includes[]` are unchanged: active-only Arabic strings, in `sortOrder`.
  - New additive `highlights[]` (`id, serviceId, kind, textAr, textEn, sortOrder, active`) lets the storefront pick the language. Anonymous callers get active items only; an admin token gets all (for the management UI).
- **Smoke test: 29 checks, single run, all passed.** The 7 new highlight checks write only to the inactive test service `zz-smoke-service`, never to seeded services. The public-exclusion check activates that service for a moment and always switches it back (`finally`). Each run leaves two smoke highlights on that test service (one inactive).
- **Not covered:** categories, add-ons and packages stay read-only.

### W1 Slice 3B: service add-ons management (2026-11-18)
- **Admin endpoints** (role ADMIN; uses the existing `service_addons` table, no schema change):
  - `GET /api/v1/services/:serviceId/addons`: admin read path, all add-ons including inactive, in display order. Returns the full admin shape (`id, serviceId, nameAr, nameEn, descriptionAr, descriptionEn, price, durationMinutes, sortOrder, active`).
  - `POST /api/v1/services/:serviceId/addons` with `{ nameAr, nameEn?, descriptionAr, descriptionEn?, price, durationMinutes, sortOrder?, active? }` → 201. Default order is after the last add-on.
  - `PATCH /api/v1/services/:serviceId/addons/:id` (partial). **Deactivate/activate = `{ active }`.** `serviceId` cannot change (400, whitelist).
  - `PUT /api/v1/services/:serviceId/addons/order` with `{ ids[] }`. The list must be exactly the service's add-ons; they get `sortOrder` 1..n atomically. Otherwise 400 `ADDON_ORDER_MISMATCH`.
  - **No DELETE.**
- **Validation and errors:**
  - Price uses the money rules (max 2 decimals, ≥ 0, VAT-inclusive SAR, stored as `Decimal(12,2)`). `durationMinutes` is 0–600. Arabic name and description are required and trimmed.
  - `null` for a required field returns 400; `null` for an English field clears it.
  - Codes: `SERVICE_NOT_FOUND` (404), `ADDON_NOT_FOUND` (404, also for another service's add-on), `ADDON_ORDER_MISMATCH` (400), `VALIDATION_FAILED`.
- **Public `GET /services` is unchanged:** `addons[]` stays active-only, in the mock shape `{ id, nameAr, price, durationMinutes, descriptionAr }`.
  - Admins read inactive add-ons through the new endpoint, not through `/services`.
  - English add-on names and descriptions are stored but not exposed publicly yet.
- **Smoke test: 35 checks.**
  - The first run failed at check 29 because of a wrong expectation in the new test: class-validator reports a too-many-decimals price under `isNumber`, not `maxDecimalPlaces`. I fixed the assertion and re-ran once: **35/35 passed**.
  - The first run had stopped before any check that toggles the test service, so nothing was left switched on.
  - The add-on checks write only to `zz-smoke-service`. Each run leaves two smoke add-ons there, one inactive.
- **`npm run seed:parity` currently reports `srv-7` as different.** That comes from manual admin edits in the UI (a new benefit "تحسين جودة النوم وتعزيز الاسترخاء" and reordered benefits/includes), plus a manually created service "مساج الورد الدمشقي". That is expected on a non-fresh database and was not caused by smoke. No seeded add-ons changed.

### W1 Slice 4: service category management (2026-11-18)
- **Schema:** none needed. `service_categories` has `slug`, `nameAr`, `nameEn?`, `sortOrder` and `active`. It has **no description columns**, so category descriptions are out of scope (adding them needs a migration and a decision). Category images are a separate media slice.
- **Endpoints:**
  - `GET /api/v1/service-categories`:
    - Public: active categories only, same fields as before.
    - Admin token: all categories (inactive included), adding `servicesCount` and `activeServicesCount`.
  - `POST /api/v1/service-categories` (ADMIN) with `{ slug, nameAr, nameEn?, sortOrder?, active? }` → 201. Default order is after the last category.
  - `PATCH /api/v1/service-categories/:id` (ADMIN), partial: names, slug, `sortOrder`, `active`.
  - `PUT /api/v1/service-categories/order` (ADMIN) with `{ ids[] }`. The list must be exactly all category ids; they get `sortOrder` 1..n atomically.
  - **No DELETE.**
- **Error codes:** `CATEGORY_NOT_FOUND` (404), `CATEGORY_SLUG_TAKEN` (409), `CATEGORY_HAS_ACTIVE_SERVICES` (409, `details.activeServiceIds`), `CATEGORY_ORDER_MISMATCH` (400), `CATEGORY_INACTIVE` (400), `VALIDATION_FAILED`.
- **Deactivation policy (an active service must belong to an active category):**
  1. Deactivating a category that still has active services is **refused**, and the response lists those services. The admin must first deactivate them or move them to another category, explicitly.
  2. Creating or updating a service so that it is active inside an inactive category is **refused** (400 `CATEGORY_INACTIVE`). Inactive services may stay in inactive categories.
  3. As a safety net, public `GET /services` and `GET /services/:id` also hide any service whose category is inactive. Admins still see all services and categories.
  4. Nothing cascades: services are never deleted, moved or changed when a category changes (the foreign key is `ON DELETE RESTRICT`).
- **Smoke test: 40 checks.**
  - **Run 1** failed at check 15 (services contract), before any S4 check ran. That S2 check still required each seeded service's add-on ids to equal the seed, which no longer holds since S3B made add-ons editable: an admin added two add-ons to `srv-7` through the UI.
  - The assertion is now shape-only (exact ids stay in `npm run seed:parity`). **Run 2: 40/40 passed.**
  - Category checks write only to `zz-smoke-category` (left inactive) and `zz-smoke-service` (moved back to `cat-aromatherapy`, inactive). Reorder restores every category's original `sortOrder`.
  - After the run, the seeded categories were checked against the seed values: unchanged.

### W1 Slice 5A: packages schema, seed and read API (2026-11-18)
- **Pre-check:** no backend table or column references packages (no order/booking/payment tables exist yet). In the frontend, `pkg-*` ids appear only in `src/data/packages.ts`; mock orders/bookings contain no package lines. Ids are preserved by seeding explicit ids over the `cuid()` default, the same way as `srv-*`.
- **Migration `w1_packages`** creates two new tables; existing tables are untouched (`prisma format` only re-aligned whitespace in the `Service` block):
  - `service_packages`: `id, slug (unique), nameAr, nameEn?, descriptionAr, descriptionEn?, badgeAr?, badgeEn?, price Decimal(12,2), originalPrice Decimal(12,2)?, durationMinutes, featured, active, sortOrder, timestamps`.
  - `service_package_items`: `id, packageId, serviceId, sortOrder`, one row per package/service pair. Both foreign keys `ON DELETE RESTRICT`; no names copied in.
  - No validity, credits, quantities or images.
- **Seed** (upsert-only) from `prisma/seed-data/packages.json`, exported verbatim from the frontend mock: `pkg-1..3` with the same slugs, Arabic names and descriptions, prices, original prices, durations, featured/active flags, service membership and order (item ids `pkg-N-item-M`). `badgeText` becomes `badgeAr`, including pkg-2's existing "وفر 167 ر.س" (kept as-is; D5 forbids generating prices into badges, but this is the existing text).
- **API (read only; writes are S5B):**
  - `GET /api/v1/packages` and `GET /api/v1/packages/:idOrSlug` (id or slug), both public.
  - **Visitors:** the frontend `SpaPackage` contract: `id, slug, nameAr, nameEn, price, originalPrice?, savings, durationMinutes, serviceIds, serviceNames, description, badgeText, active, featured`, plus additive `descriptionEn, badgeEn, sortOrder`.
  - **Admin token:** every package, plus `services[]` (`id, nameAr, nameEn, price, durationMinutes, active, categoryActive, available`), `servicesTotalPrice`, `servicesTotalDuration` and `hasUnavailableServices`.
  - Unknown or hidden package: 404 `PACKAGE_NOT_FOUND`. No write or DELETE routes.
- **Decisions applied:**
  - **D1:** visitors only see active packages whose services are all available (service active and its category active). Admins see all. The services module was not changed.
  - **D2:** `savings = max(0, originalPrice − price)`, or 0 without an original price. `originalPrice` is omitted when empty.
  - **D4:** `durationMinutes` is the admin value; the services total is information only.
  - **D5:** `badgeText` = `badgeAr` ('' when empty).
  - **D6:** `serviceNames` are always the current service names.
- **Intentional difference from the old mock:** pkg-1's third service name is now "مساج لافندر استرخائي" (the current `srv-8` name) instead of the mock's stale copy "لمسة عطرية باللافندر".
- **Tests:**
  - `npm run test:packages`: 8/8 unit checks on the pure mapper. These cover cases the API can't create yet: inactive package, active service in an inactive category, no original price, savings clamp, ordering, admin totals.
  - Smoke, one run: **44/44**. The 4 new package checks cover the contract, current names, membership and order, detail by id and slug, 404, no write/DELETE routes, admin fields, and an inactive service hiding `pkg-1`. For that last check, seeded `srv-8` is deactivated for a moment and always restored.
  - `npm run seed:parity`: **packages 3/3 exact**. Services still report `srv-7` (manual admin edits, known).

### W1 Slice 5B, Step 1: package write API (backend only) (2026-11-19)
- **No migration:** the S5A schema already had every field.
- **Endpoints** (ADMIN only, Swagger documented, **no DELETE**):
  - `POST /api/v1/packages` → 201 (admin shape). Default `sortOrder` places it after the last package; `active` defaults to true.
  - `PATCH /api/v1/packages/:id`, partial. `serviceIds`, when sent, **replaces the ordered membership in one Prisma transaction**: only the link rows in `service_package_items` are deleted and recreated, never services or packages.
  - `PUT /api/v1/packages/order` with `{ ids[] }`. The list must be exactly every package id; they get `sortOrder` 1..n atomically.
- **Validation** (field checks in `dto/package-write.dto.ts`, business rules in `package-rules.ts` + `PackagesService`):
  - slug in kebab-case and unique (`PACKAGE_SLUG_TAKEN`, 409);
  - `nameAr` and `descriptionAr` required and trimmed; `badgeAr`/`badgeEn` at most 60 characters;
  - price ≥ 0 with at most 2 decimals;
  - **D2:** `originalPrice` either null or greater than `price`, checked on the resulting values, including against the stored value (`PACKAGE_ORIGINAL_PRICE_INVALID`);
  - duration a whole number from 15 to 1440;
  - **D3:** at least 2 services (`PACKAGE_MIN_SERVICES`), unique (`VALIDATION_FAILED`/`arrayUnique`), existing (`PACKAGE_SERVICE_NOT_FOUND` with `missingServiceIds`);
  - `null` on required fields → 400; unknown fields → 400.
- **Activation:**
  - **Q3:** inactive draft packages may contain unavailable services.
  - Activating (creating active, or switching inactive → active), or changing services on a package that ends up active, requires every service to be available. Otherwise 400 `PACKAGE_HAS_INACTIVE_SERVICES` with `unavailableServiceIds`.
  - **Q1:** an active package whose service becomes unavailable later is not auto-deactivated (it's hidden from visitors), and its other fields can still be edited.
  - **Q2:** no rule tying the price to the services' total.
- **Unchanged:** public read behaviour and contracts; the services, categories, cart, booking and checkout modules; seeded packages.
- **Tests:**
  - `npm run test:packages`: **11/11** (8 from S5A + 3 rule checks).
  - Smoke, one run: **50/50**. The S5A "no write routes" check became "no DELETE route". Six new checks cover create (inactive draft with an unavailable service), every validation code, the update round-trip including originalPrice null and the ordered service replacement, activation rules and Q1, reorder (mismatch, plus a same-order PUT that doesn't change seeded values), and 401/403 with seeded `pkg-1..3` compared before and after.
  - `npm run seed:parity`: packages 3/3 exact (services still report the known `srv-7` manual edits).
- **Smoke fixtures:**
  - The fixed test package `zz-smoke-package` stays inactive. For the activation check it, and `zz-smoke-service`, are switched on for a moment and always switched back off.
  - **Real reordering of packages is not exercised by smoke:** a full reorder would rewrite the seeded packages' `sortOrder`. It will be exercised by the frontend mock-mode tests in Step 2.

#### Step 1 pre-commit fixes (after the read-only review)
- **R1, concurrent service-list replacement:** `update()` now runs entirely inside one interactive transaction, starting with `SELECT id FROM service_packages WHERE id = $1 FOR UPDATE`. All reads and checks (existence, slug, D2, services, activation) happen after the lock, so two simultaneous replacements on the same package run one after another and never merge. Field updates and link replacement stay in that one transaction.
- **R2, duplicate slug race:** a Prisma `P2002` on the package slug is mapped to 409 `PACKAGE_SLUG_TAKEN` (`isPackageSlugConflict` in `package-rules.ts`). It matches the real adapter-pg shape (`meta.driverAdapterError.cause.constraint.index = "service_packages_slug_key"`, captured from a rejected INSERT that wrote nothing) and the classic `meta.target` shape. Other unique violations are rethrown unchanged.
- **R4, reorder:** only rows whose `sortOrder` actually changes are updated (atomically). Re-sending the current order performs no writes and leaves `updated_at` untouched.
- **Create order of checks:** services and activation are now checked before the slug, so a refused activation never depends on the slug.
- **Smoke rework:**
  - The S5A check that toggled seeded `srv-8` is replaced by a read-only consistency check (public list = admin packages that are active with no unavailable services; every hidden one returns 404).
  - The S5B checks start by resetting `zz-smoke-package` to a known baseline. Every mutating check uses `try/finally` with cleanup steps that each run even if another fails. `zz-smoke-service` is restored to the state captured before the block.
  - Activation success uses seeded `srv-1`/`srv-2`, which are only read; only the Q1 check toggles the test service.
  - The "create active" refusal reuses the existing fixture slug, so it can never create a record.
  - New R1 concurrency check: 5 rounds of simultaneous replacements, which never merge.
  - The final check compares the seeded package and service API output with a snapshot, and confirms the fixtures are inactive and no stray packages exist.
- **Results:** `test:packages` 12/12. Smoke, one run: **53/53**. A read-only DB snapshot of seeded `service_packages`, `service_package_items` and `services` rows (every column including `updated_at`) is **identical before and after** the smoke run. Packages parity 3/3.
- **Not covered by an HTTP test:** a real duplicate-slug *race* would need two packages and would leave a permanent record. R2 is covered by the unit check on the real error shape instead.

### W1 Slice 5B, Steps 2–4 (frontend, 2026-11-19)
- Package data layer and mock parity (`c76510f`); admin package management UI (`42ac3d4`); integration check and a fix that refreshes package availability after a service or category is saved (`7e899a7`). Details are in `frontend/PROGRESS.md`. **Slice 5B is closed.**

### W1 closure: public visibility of cities and branches (2026-11-19)
- **Decision:** visitors see active rows only; admins see everything. This matches the catalog rule.
  - `GET /cities` and `GET /cities/:id`: anonymous, CLIENT and STAFF callers get active cities only, and `branchesCount` counts active branches only. An inactive city is 404 `CITY_NOT_FOUND`.
  - `GET /branches[?cityId]` and `GET /branches/:id`: those callers get only active branches **in an active city**. A hidden branch is 404 `BRANCH_NOT_FOUND`.
  - An admin token gets every row, as before (same optional-token pattern as services and packages). Admin writes and their permissions are unchanged; PATCH still finds inactive rows.
  - No schema, migration or seed change.
- **Frontend:**
  - `BookingPage` and `HomePage` also filter on `active`, which covers mock mode and an admin browsing the storefront.
  - The booking page no longer falls back to another city's branch. A city without an active branch shows "غير متاح حالياً" and blocks continuing, and confirming re-checks this.
  - Admin screens are unchanged and still get every row.
- **Smoke: 56/56** (3 new checks):
  - anonymous, CLIENT and STAFF views: lists, `?cityId` of an inactive city, single lookups (404), and `branchesCount` equal to the visible branches;
  - the admin view: every row, with the count including the branch of an inactive city;
  - an active city with no active branch: public count 0 vs admin 1, no public branch, and an inactive branch of an active city is 404.
- **Fixtures** (created once, found by name, never deleted; none visible to visitors):
  - cities "zz مدينة اختبار موقوفة" and "zz مدينة اختبار بلا فروع", both inactive (the second is switched on only inside its check and restored in `finally`);
  - branch "zz فرع اختبار موقوف", inactive;
  - branch "zz فرع اختبار في مدينة موقوفة", intentionally **active**, inside the inactive city, so it stays hidden from visitors.
- **Headless Chrome against the real API: 7/7.**
  - Admin: the cities page still lists inactive cities and hidden branches.
  - Visitor: the home page city count and the booking dropdown hold active cities only.
  - An active city with no branch shows the unavailable banner and blocks continuing, with no overflow at 375 px.
- **DB:** apart from the 4 new fixture rows, no values changed. The existing W0 smoke checks still move `updated_at` on `city-dammam` and `branch-makkah` (values are restored).
- **W1 (catalog) is closed.**

## Before production (must do)
- **The JWT is stored in localStorage** (`frontend/src/stores/authStore.ts`). Move it to an httpOnly, Secure, SameSite cookie (with CSRF protection) and add short-lived access tokens with refresh before production.
- Rate limiter storage is in memory. Use a shared store (e.g. Redis) if more than one API instance runs, and enable Express `trust proxy` behind a reverse proxy.

## Known issues / backlog (with target wave)
- **Frontend VAT bug** (do not fix until `/orders/quote` exists, W4): VAT is computed as `total × 0.15` on a VAT-inclusive total, which overstates it (should be ×15/115). Locations: `src/lib/api.ts` `recalculateOrderTotals` + `createOrder` + `checkoutPosOrder`, `AdminPosPage.tsx:114`, `NewOrderModal.tsx:~618`. Fix: show server-computed totals.
- `BookingPage.tsx:77` duplicates coupon logic client-side, including hard-coded codes (W4).
- `branches.staffCount` returns 0 until the staff module exists (W2). The cities page shows 0 in real mode.
- **Auth hardening:** validate the session with `/auth/me` on app load. Cookie auth is listed under "Before production".
- **`admin:set-password`:** the hidden interactive prompt was not tested (no TTY in the agent shell). The `NEW_ADMIN_PASSWORD` path was tested.
- The plaintext mock passwords in `frontend/src/data/users.ts` stay until staff/client auth goes live (W2/W3). The mock admin entry stays for mock mode only.
- `.aistudio/` and the 386 MB of unused videos in `public/assets/aistudio/` were not committed.
- **Payment gateway:** verify SAR support before choosing the sandbox gateway (W4).

## Next
W1 is closed. Next per the wave plan (`docs/RECON_REPORT.md` §10): W2 (staff, schedules, holidays), starting with a read-only discovery and the open decisions (staff identity, schedule model, commission storage, holiday scope, cached counters).
