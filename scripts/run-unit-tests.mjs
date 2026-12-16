// Runs every scripts/*.test.ts file (unit tests, no server or database needed) and fails if any fails.
// Usage: npm test
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const files = readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.test.ts')).sort();
const failed = [];
for (const f of files) {
  const r = spawnSync('npx', ['tsx', `scripts/${f}`], { stdio: ['ignore', 'pipe', 'pipe'], shell: true, encoding: 'utf8' });
  if (r.status !== 0) {
    failed.push(f);
    console.log(`FAIL ${f}\n${(r.stdout + r.stderr).split('\n').slice(-12).join('\n')}`);
  } else console.log(`ok   ${f}`);
}
console.log(`\n${files.length - failed.length}/${files.length} test files passed`);
process.exit(failed.length ? 1 : 0);
