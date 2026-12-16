// Database backup: pg_dump (custom format, compressed) into backups/relax-<UTC time>.dump.
// Usage: npm run db:backup   (needs pg_dump on PATH, version >= the server's; DATABASE_URL from .env)
// Restore: pg_restore --clean --if-exists --no-owner -d "<DATABASE_URL>" backups/<file>.dump
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
mkdirSync('backups', { recursive: true });
const file = `backups/relax-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`;
const r = spawnSync('pg_dump', ['--format=custom', '--no-owner', `--file=${file}`, `--dbname=${url}`], { stdio: 'inherit' });
if (r.error) {
  console.error('pg_dump was not found. Install the PostgreSQL client tools and try again.');
  process.exit(1);
}
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`Backup written: ${file}`);
