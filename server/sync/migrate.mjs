import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Minimal forward-only migrations for the sync database.
 *
 * `schema.sql` only runs on a FRESH Postgres volume (docker-entrypoint-
 * initdb.d). Without this runner, every later column would need someone to
 * remember a psql command on the shop's PC — so the server applies pending
 * files in `server/sync/migrations/` on startup. Every file is written to be
 * idempotent (`if not exists`), which also makes re-running harmless.
 *
 * A database created by `schema.sql` before this runner existed is adopted as
 * `001_baseline` without re-running the baseline DDL.
 */

export async function runMigrations(pool, dir = path.resolve(process.cwd(), 'server/sync/migrations')) {
  await pool.query(`
    create table if not exists schema_migrations (
      version    text primary key,
      applied_at timestamptz not null default now()
    )
  `);

  const { rows } = await pool.query("select to_regclass('public.devices') as table_name");
  if (!rows[0]?.table_name) {
    // A bare Postgres (no docker-entrypoint-initdb.d) gets the baseline here,
    // so `DATABASE_URL=… node server/sync/sync-server.mjs` works with no
    // manual psql step. Existing databases are adopted, never re-created.
    const baseline = path.resolve(path.dirname(dir), 'schema.sql');
    await pool.query(await fs.readFile(baseline, 'utf8'));
  }
  await pool.query("insert into schema_migrations (version) values ('001_baseline') on conflict do nothing");

  let files;
  try {
    files = (await fs.readdir(dir)).filter(f => f.endsWith('.sql')).sort();
  } catch {
    return { applied: [] }; // no migrations shipped (or a stripped image)
  }

  const { rows: done } = await pool.query('select version from schema_migrations');
  const applied = new Set(done.map(r => r.version));
  const ran = [];

  for (const file of files) {
    const version = file.replace(/\.sql$/, '');
    if (applied.has(version)) continue;
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(sql);
      await client.query('insert into schema_migrations (version) values ($1)', [version]);
      await client.query('commit');
      ran.push(version);
    } catch (err) {
      await client.query('rollback');
      throw new Error(`Migration ${file} failed: ${err.message}`);
    } finally {
      client.release();
    }
  }
  return { applied: ran };
}
