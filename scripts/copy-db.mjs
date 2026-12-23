// Copies every row from one PostgreSQL database to another with the same schema (no pg_dump needed).
// Usage: SOURCE_DATABASE_URL=... TARGET_DATABASE_URL=... node scripts/copy-db.mjs
// The target must already be migrated (npx prisma migrate deploy). Its data is replaced: every table except
// _prisma_migrations is emptied first. Tables are copied parents first, following foreign keys. Number counters
// (order, invoice and credit note numbers) continue from the source.
import pg from 'pg';

const source = process.env.SOURCE_DATABASE_URL;
const target = process.env.TARGET_DATABASE_URL;
if (!source || !target) {
  console.error('Set SOURCE_DATABASE_URL and TARGET_DATABASE_URL.');
  process.exit(1);
}
if (source === target) {
  console.error('Source and target are the same database.');
  process.exit(1);
}

const src = new pg.Client({ connectionString: source });
const dst = new pg.Client({ connectionString: target, ssl: /localhost|127\.0\.0\.1/.test(target) ? undefined : { rejectUnauthorized: false } });
await src.connect();
await dst.connect();

const q = (id) => `"${id.replace(/"/g, '""')}"`;
const { rows: tables } = await src.query(
  `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'`,
);
const names = tables.map((t) => t.table_name);
const { rows: fks } = await src.query(`
  SELECT tc.table_name AS child, ccu.table_name AS parent
  FROM information_schema.table_constraints tc
  JOIN information_schema.constraint_column_usage ccu ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
  WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'`);

// Parents before children (self references ignored).
const deps = new Map(names.map((n) => [n, new Set()]));
for (const { child, parent } of fks) if (child !== parent && deps.has(child) && deps.has(parent)) deps.get(child).add(parent);
const order = [];
const seen = new Set();
const visit = (n, stack = new Set()) => {
  if (seen.has(n)) return;
  if (stack.has(n)) throw new Error(`Foreign key cycle at ${n}`);
  stack.add(n);
  for (const p of deps.get(n)) visit(p, stack);
  stack.delete(n);
  seen.add(n);
  order.push(n);
};
names.forEach((n) => visit(n));

await dst.query('BEGIN');
try {
  await dst.query(`TRUNCATE ${order.map(q).join(', ')} CASCADE`);
  for (const table of order) {
    const { rows } = await src.query(`SELECT * FROM ${q(table)}`);
    if (rows.length === 0) continue;
    const cols = Object.keys(rows[0]);
    const { rows: types } = await src.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`, [table],
    );
    const json = new Set(types.filter((t) => t.data_type === 'json' || t.data_type === 'jsonb').map((t) => t.column_name));
    const batch = 200;
    for (let i = 0; i < rows.length; i += batch) {
      const chunk = rows.slice(i, i + batch);
      const values = [];
      const tuples = chunk.map((row) => `(${cols.map((c) => {
        const v = row[c];
        values.push(json.has(c) && v !== null ? JSON.stringify(v) : v);
        return `$${values.length}`;
      }).join(', ')})`);
      await dst.query(`INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES ${tuples.join(', ')}`, values);
    }
    console.log(`${table}: ${rows.length}`);
  }
  const { rows: sequences } = await src.query(`SELECT sequencename AS name FROM pg_sequences WHERE schemaname = 'public'`);
  for (const { name } of sequences) {
    const { rows: [seq] } = await src.query(`SELECT last_value, is_called FROM ${q(name)}`);
    await dst.query('SELECT setval($1::regclass, $2, $3)', [`public.${q(name)}`, seq.last_value, seq.is_called]);
    console.log(`${name}: ${seq.last_value}`);
  }
  await dst.query('COMMIT');
  console.log('Done.');
} catch (err) {
  await dst.query('ROLLBACK');
  console.error(`Copy failed, target unchanged: ${err.message}`);
  process.exitCode = 1;
} finally {
  await src.end();
  await dst.end();
}
