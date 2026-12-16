# Deployment checklist — relax-backend

Short, practical list for putting the API on a real server. Hosting is not chosen yet (see PENDING-DECISIONS.md);
`vercel.json` assumes Vercel.

## 1. Environment variables (server)

| Name | Required | Notes |
|---|---|---|
| `NODE_ENV` | yes | `production` (secure cookies, HSTS, no Swagger, startup checks below). |
| `DATABASE_URL` | yes | Managed PostgreSQL. Sessions run in UTC whatever the server's TimeZone. |
| `JWT_SECRET` | yes | 32+ random characters. Changing it signs everyone out. |
| `CORS_ORIGINS` | yes in production | The site origin(s), comma separated, e.g. `https://letsrelax.sa`. The API refuses to start without it. |
| `CRON_SECRET` | recommended | 16+ random characters. Without it booking expiry and reminders never run. |
| `MAIL_PROVIDER`, `RESEND_API_KEY`, `MAIL_FROM` | recommended | Without a real provider, emails (verification, password reset, booking updates) are not delivered. |
| `PENDING_TTL_HOURS` | optional | Cancel unconfirmed bookings after this many hours (business decision, see PENDING-DECISIONS.md). |
| `PENDING_CANCEL_AFTER_START` | optional | `true` cancels unconfirmed bookings once their time has passed. Off by default (decision 2026-12-16) |
| `ADMIN_NOTIFY_EMAILS` | optional | Comma-separated addresses emailed on each new website booking. Unset: every active admin with an email |
| `UPLOADS_DIR` | optional | Local folder for uploaded images. On serverless hosting use object storage instead. |
| `TRUST_PROXY_HOPS` | depends | Number of reverse proxies in front of the API (for rate limiting by real IP). |
| `SEED_ADMIN_*` | first deploy only | Remove `SEED_ADMIN_PASSWORD` after the first seed (the API warns while it is set). |

The API logs a warning at startup for each recommended value that is missing.

## 2. Database

1. `npx prisma migrate deploy` (never `migrate dev` on the server).
2. First deploy only: `npm run db:seed` with `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`, then remove the password.
3. The seed contains catalog and content (cities, branches, services, packages, FAQ, pages). No customers, bookings or
   reviews. Its 6 demo specialists are skipped when `NODE_ENV=production` (unless `SEED_DEMO_STAFF=true`); add the
   real team from the dashboard. `SEED_ADMIN_NAME` sets the first admin's display name.

## 3. Backups

- Managed databases (Neon, Supabase, RDS…) have automatic daily backups and point-in-time restore: turn them on and
  check the retention period (7 days minimum).
- Extra manual copy: `npm run db:backup` (needs `pg_dump` on PATH) writes `backups/relax-<time>.dump`.
  Restore: `pg_restore --clean --if-exists --no-owner -d "<DATABASE_URL>" backups/<file>.dump`.
- Test a restore into a scratch database once before launch.

## 4. Scheduled jobs

- `vercel.json` calls `GET /api/v1/internal/jobs/run` every hour (Vercel sends `Authorization: Bearer $CRON_SECRET`).
  Vercel's free plan allows one run per day only; hourly needs a paid plan (or any external cron service hitting the
  same URL with the same header).
- Manual run: `npm run jobs`.
- What it does: by default it cancels nothing (unconfirmed bookings wait for the team); with
  `PENDING_CANCEL_AFTER_START=true` it cancels PENDING bookings whose start time has passed, and with `PENDING_TTL_HOURS`
  older ones;
  sends one reminder per confirmed booking in the next 24 hours.

## 5. Security already in place

- Session in an httpOnly cookie (`secure` in production), CSRF header on writes, rate limits on auth and public forms.
- Security headers on every response (nosniff, frame deny, no referrer, HSTS in production), `x-powered-by` off.
- Errors never leak details: `{ error: { code } }`; 500s are logged with their stack on the server.
- Health check: `GET /api/v1/health`.

## 6. Monitoring

- Use the host's log viewer for errors (`[AllExceptionsFilter]` lines) and the `[JobsService]` summary after each cron run.
- Point an uptime monitor at `/api/v1/health`.

## 7. Local test data

The e2e scripts (`npm run test:site`, `npm run test:dashboard`) create customers, bookings and messages in the local
database (emails ending in `@example.test`). They never reach a real server: production starts from `migrate deploy`
+ seed. To start the local database from scratch: `npx prisma migrate reset` (drops every local row, re-applies the
migrations and re-runs the seed; local only, never on the server).
