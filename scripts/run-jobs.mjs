// Runs the scheduled jobs once against a running API (local dev, or a server without a cron).
// Usage: npm run jobs   (needs CRON_SECRET in .env; API_URL defaults to http://localhost:4000/api/v1)
const API = process.env.API_URL ?? 'http://localhost:4000/api/v1';
if (!process.env.CRON_SECRET) {
  console.error('CRON_SECRET is not set.');
  process.exit(1);
}
const r = await fetch(`${API}/internal/jobs/run`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
console.log(r.status, JSON.stringify(await r.json().catch(() => null)));
process.exit(r.ok ? 0 : 1);
