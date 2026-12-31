import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import { applyCors, handlePreflight } from '../cors.mjs';
import { handleAuth } from './auth-routes.mjs';
import { runMigrations } from './migrate.mjs';

/**
 * Wakulima sync API (ADR-002, Phase 2.2b). The dumb, boring convergence
 * point for a fleet of tills (§1 golden invariant: the till never waits
 * on this server). Sibling of the 2.1 backup receiver; run by the same box
 * in stage 1 (in-shop LAN, works with zero internet).
 *
 * Endpoints (all JSON, all CORS-enabled for the browser-based till):
 *   GET  /healthz                      { ok, db, version }
 *   POST /devices   x-admin-token      { id, token, receipt_base } — mint ONE token (shown once, stored hashed)
 *   GET  /devices   x-admin-token      fleet inventory (no token hashes)
 *   POST /devices/:id/revoke           stop a lost/retired till immediately
 *   POST /devices/:id/rotate           issue a fresh token, return it once
 *   POST /sync/pair    {code, device_name}  fresh-device recovery: the SAME
 *                                      shop code mints ONE device token
 *   POST /sync/push    x-device-token  { records: { table: rows[] } }
 *                                      → { ok, acked_through, receipt_base }   (idempotent replay; seq-gap → 409)
 *   GET  /sync/pull?since=<seq>        → { events, since_next, drained, receipt_base }
 *
 * Money: bigint integer cents everywhere (Postgres bigint = JS string via pg —
 * serialized to the client as numbers after a Number.isSafeInteger guard).
 */

const TABLES = ['products', 'customers', 'sales', 'sale_items', 'returns', 'payments', 'adjustments', 'audit_events'];

// Columns per table (order matters only for the generic INSERT builder).
const COLUMNS = {
  products:      ['id', 'device_id', 'device_seq', 'created_at', 'updated_at', 'deleted_at', 'opening_stock', 'name', 'category', 'unit', 'selling_price', 'cost_price', 'reorder_level', 'barcode'],
  customers:     ['id', 'device_id', 'device_seq', 'created_at', 'updated_at', 'deleted_at', 'name', 'phone', 'credit_limit', 'store_id'],
  sales:         ['id', 'device_id', 'device_seq', 'created_at', 'updated_at', 'deleted_at', 'customer_id', 'total_amount', 'payment_method', 'mpesa_reference', 'receipt_number', 'status', 'timestamp', 'store_id'],
  // sale_items: device_id is server-stamped ATTRIBUTION ONLY (no device_seq —
  // their identity rides the sale's); it powers the own-writes pull filter.
  sale_items:    ['id', 'sale_id', 'device_id', 'product_id', 'product_name', 'quantity', 'unit_price', 'total_line', 'item_seq'],
  returns:       ['id', 'device_id', 'device_seq', 'created_at', 'updated_at', 'deleted_at', 'sale_id', 'product_id', 'quantity', 'reason', 'return_type', 'refund_amount', 'status', 'notes', 'completed_at'],
  payments:      ['id', 'device_id', 'device_seq', 'created_at', 'updated_at', 'deleted_at', 'customer_id', 'amount', 'method', 'note'],
  adjustments:   ['id', 'device_id', 'device_seq', 'created_at', 'updated_at', 'deleted_at', 'product_id', 'delta', 'reason', 'note'],
  audit_events:  ['id', 'device_id', 'device_seq', 'created_at', 'updated_at', 'deleted_at', 'user_id', 'action', 'table_name', 'record_id', 'old_values', 'new_values'],
};

const TIMESTAMP_COLUMNS = ['created_at', 'updated_at', 'timestamp', 'completed_at'];
const RECEIPT_BLOCK = 1_000_000;
const MAX_CLOCK_SKEW_MS = Number(process.env.MAX_CLOCK_SKEW_MS ?? 24 * 60 * 60 * 1000);

const uuidOk = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const sha256 = v => crypto.createHash('sha256').update(v).digest('hex');

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function isoOk(v) {
  if (v === null || v === undefined) return true;
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

// Envelope column checks; types per table's money/count columns are enforced
// by Postgres CHECKs — the API's job is routing, authn, continuity, idempotency.
function rowLooksSane(table, row, deviceId) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false;
  if (!uuidOk(row.id)) return false;
  // sale_items inheriting their sale's identity carry only a uuid pk; every
  // other table must carry its own device_seq (the (device_id, device_seq)
  // idempotency key).
  if (COLUMNS[table].includes('device_seq')) {
    const seq = Number(row.device_seq);
    if (!Number.isSafeInteger(seq) || seq <= 0) return false;
  }
  if (COLUMNS[table].includes('device_id') && row.device_id && row.device_id !== deviceId) return false;
  // A timestamp Postgres cannot parse would surface as a 500 with a raw
  // driver message; rejecting it here keeps the failure attributable and 4xx.
  for (const col of TIMESTAMP_COLUMNS) {
    if (col in row && !isoOk(row[col])) return false;
  }
  return COLUMNS[table].every(col => col in row || col === 'device_id');
}

function normalizeRow(table, row, deviceId) {
  const out = {};
  for (const col of COLUMNS[table]) {
    let v = row[col];
    if (col === 'deleted_at' && (v === null || v === undefined || v === '')) v = null;
    if (v === undefined) v = null;
    out[col] = v;
  }
  if (COLUMNS[table].includes('device_id')) out.device_id = deviceId;
  return out;
}

function getPoolConfig() {
  const url = process.env.DATABASE_URL;
  const extra = {
    max: Number(process.env.PG_POOL_MAX ?? 10),
    statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS ?? 15_000),
    application_name: 'wakulima-sync',
  };
  if (url) return { connectionString: url, ...extra };
  return {
    host: process.env.PGHOST ?? '127.0.0.1',
    port: Number(process.env.PGPORT ?? 5432),
    user: process.env.PGUSER ?? 'wakulima',
    password: process.env.PGPASSWORD ?? 'wakulima',
    database: process.env.PGDATABASE ?? 'wakulima',
    ...extra,
  };
}

export function createPool(config = getPoolConfig()) {
  const pool = new pg.Pool(config);
  // Without this handler an idle-client error is an unhandled 'error' event
  // and takes the whole process (and the shop's sync) down.
  pool.on('error', err => console.error('postgres idle client error:', err.message));
  return pool;
}

const PULL_PAGE = Number(process.env.SYNC_PULL_PAGE ?? 500);

/** Postgres constraint/format errors are the CLIENT's fault — map them to 4xx. */
function mapPgError(err) {
  const map = {
    '23502': { status: 400, message: 'A required field is missing or null' },
    '23503': { status: 400, message: 'A referenced record does not exist on the server' },
    '23514': { status: 400, message: 'A value violates a server constraint' },
    '23505': { status: 409, message: 'Duplicate record' },
    '22P02': { status: 400, message: 'A value has the wrong type' },
    '22003': { status: 400, message: 'A number is out of range' },
    '22007': { status: 400, message: 'A timestamp is invalid' },
    '22008': { status: 400, message: 'A timestamp is out of range' },
  };
  const mapped = map[err?.code];
  if (!mapped) return null;
  const detail = err.detail || err.constraint || err.column || '';
  return {
    status: mapped.status,
    body: {
      ok: false,
      error: detail ? `${mapped.message} (${detail})` : mapped.message,
      code: err.code,
      table: err.pgTable ?? null,
      record_id: err.recordId ?? null,
      device_seq: err.deviceSeq ?? null,
    },
  };
}

export function makeSyncServer(pool, config = {}) {
  const cfg = {
    secureCookies: config.secureCookies ?? (process.env.COOKIE_SECURE === 'true'),
    bootstrapToken: config.bootstrapToken ?? (process.env.OWNER_BOOTSTRAP_TOKEN || process.env.ADMIN_TOKEN || ''),
    appOrigin: config.appOrigin ?? (process.env.APP_ORIGIN || process.env.ALLOWED_ORIGINS?.split(',')[0]?.trim() || ''),
  };
  const q = (text, params) => pool.query(text, params);

  function httpError(status, message) {
    const e = new Error(message);
    e.status = status;
    return e;
  }

  async function deviceFromToken(token) {
    if (!token) throw httpError(401, 'Unknown device token');
    const { rows } = await q(
      'select id, name, device_no, revoked_at, pushed_seq from devices where token_hash = $1',
      [sha256(String(token))]
    );
    const dev = rows[0];
    if (!dev || dev.revoked_at) throw httpError(401, 'Unknown device token');
    // pg hands bigint back as a string — a string pushed_seq would make
    // `acked + 1` string-concatenate; the counter must be a number.
    dev.pushed_seq = Number(dev.pushed_seq);
    dev.device_no = Number(dev.device_no);
    return dev;
  }

  const receiptBase = dev => dev.device_no * RECEIPT_BLOCK;

  async function requireAdmin(req) {
    const admin = process.env.ADMIN_TOKEN;
    if (!admin || !safeEqual(req.headers['x-admin-token'], admin)) {
      throw httpError(403, 'Forbidden');
    }
  }

  async function handlePush(req, res, sendJson) {
    const dev = await deviceFromToken(req.headers['x-device-token']);
    req.deviceId = dev.id;

    let body;
    try {
      body = JSON.parse(await readBody(req, Number(process.env.SYNC_MAX_BODY_BYTES ?? 64 * 1024 * 1024)));
    } catch (err) {
      if (err?.status === 413) return sendJson(413, { ok: false, error: 'Push body too large' });
      return sendJson(400, { ok: false, error: 'Body is not valid JSON' });
    }

    const records = body?.records ?? {};
    // Validate + flatten BEFORE any transaction so 4xx never touches the db.
    for (const table of Object.keys(records)) {
      if (!COLUMNS[table]) return sendJson(400, { ok: false, error: `Unknown table ${table}`, code: 'unknown_table' });
      if (!Array.isArray(records[table])) return sendJson(400, { ok: false, error: `${table} must be an array`, code: 'bad_shape' });
    }

    // One per-device monotonic counter spans ALL typed tables (§2, §6):
    // rows must interleave by device_seq across tables, then sale_items
    // (identity = their sale's) last so FK targets exist.
    const envelopeRows = [];
    const plainRows = [];
    let skewMs = 0;

    for (const table of Object.keys(records)) {
      for (const raw of records[table]) {
        if (!rowLooksSane(table, raw, dev.id)) {
          return sendJson(400, {
            ok: false,
            error: `Malformed ${table} row`,
            code: 'malformed_row',
            table,
            record_id: raw && typeof raw === 'object' && uuidOk(raw.id) ? raw.id : null,
            device_seq: raw && typeof raw === 'object' && Number.isSafeInteger(Number(raw.device_seq)) ? Number(raw.device_seq) : null,
          });
        }
        if (COLUMNS[table].includes('device_seq')) {
          const seq = Number(raw.device_seq);
          const rowTime = Date.parse(raw.updated_at ?? raw.created_at ?? '');
          if (Number.isFinite(rowTime)) skewMs = Math.max(skewMs, rowTime - Date.now());
          if (skewMs > MAX_CLOCK_SKEW_MS) {
            // A clock this far ahead would win LWW against every other till
            // forever. Refuse it (4xx, attributable) instead of poisoning the
            // fleet; the client quarantines it and shows a clock warning.
            return sendJson(400, {
              ok: false,
              error: 'Device clock is too far in the future; fix the till clock and retry',
              code: 'clock_skew',
              table,
              record_id: raw.id,
              device_seq: seq,
              skew_ms: skewMs,
            });
          }
          envelopeRows.push({ table, raw, seq });
        } else {
          plainRows.push({ table, raw });
        }
      }
    }
    envelopeRows.sort((a, b) => a.seq - b.seq);

    // Dead-letter holes: the client quarantined a row the server refused, so
    // its device_seq will never arrive. It reports the hole explicitly; the
    // server records it (auditable) and moves the ack past it. Without this a
    // single bad row would block every later sale forever.
    const gapRows = [];
    for (const g of Array.isArray(body?.gaps) ? body.gaps : []) {
      const seq = Number(g?.device_seq);
      if (!Number.isSafeInteger(seq) || seq <= 0) {
        return sendJson(400, { ok: false, error: 'Malformed gap entry', code: 'malformed_gap' });
      }
      gapRows.push({
        seq,
        table: typeof g.table === 'string' ? g.table.slice(0, 64) : null,
        recordId: typeof g.record_id === 'string' ? g.record_id.slice(0, 128) : null,
        reason: String(g.reason ?? 'quarantined by client').slice(0, 500),
      });
    }
    const steps = [
      ...envelopeRows.map(r => ({ seq: r.seq, row: r })),
      ...gapRows.filter(g => !envelopeRows.some(r => r.seq === g.seq)).map(g => ({ seq: g.seq, gap: g })),
    ].sort((a, b) => a.seq - b.seq);

    let acked = dev.pushed_seq;
    const client = await pool.connect();
    try {
      await client.query('begin');
      for (const step of steps) {
        const { seq } = step;
        if (seq <= acked) continue; // idempotent replay of an acked row
        if (seq !== acked + 1) {
          const e = httpError(409, `Device sequence gap: got ${seq}, expected ${acked + 1}`);
          e.pgTable = step.row?.table ?? step.gap.table;
          e.recordId = step.row?.raw.id ?? step.gap.recordId;
          e.deviceSeq = seq;
          throw e;
        }
        if (step.gap) {
          await client.query(
            `insert into sync_gaps (device_id, device_seq, table_name, record_id, reason)
             values ($1, $2, $3, $4, $5) on conflict do nothing`,
            [dev.id, seq, step.gap.table, step.gap.recordId, step.gap.reason]
          );
          acked = seq;
          continue;
        }
        const { table, raw } = step.row;
        const cols = COLUMNS[table];
        const values = normalizeRow(table, raw, dev.id);
        const placeholders = cols.map((_, i) => `$${i + 1}`).join(',');
        // Upsert on the row uuid: the final typed state follows LWW
        // (ADR-002 §3) — same-device continuity by seq (an older replay
        // can never regress the row), and a DIFFERENT device that edited
        // the same shared id (pulled-then-edited row) lands when its
        // updated_at is newer, ties broken by device uuid. The sync_log
        // append below records BOTH versions either way, so every till
        // converges and a cross-device uuid collision stays auditable.
        const sets = cols.filter(c => c !== 'id').map(c => `${c} = excluded.${c}`).join(', ');
        try {
          await client.query(
            `insert into ${table} (${cols.join(',')}) values (${placeholders})
             on conflict (id) do update set ${sets}
             where (${table}.device_id = excluded.device_id and excluded.device_seq > ${table}.device_seq)
                or excluded.updated_at > ${table}.updated_at
                or (excluded.updated_at = ${table}.updated_at and excluded.device_id > ${table}.device_id)`,
            cols.map(c => values[c])
          );
          // Append the version to the ingest log — the pull spine. New
          // log seq every accepted version (incl. LWW overwrites and
          // tombstones), so every till converges (§4).
          await client.query(
            'insert into sync_log (device_id, table_name, record) values ($1, $2, $3::jsonb)',
            [dev.id, table, values]
          );
        } catch (err) {
          err.pgTable = table;
          err.recordId = raw.id;
          err.deviceSeq = seq;
          throw err;
        }
        acked = seq;
      }

      for (const { table, raw } of plainRows) {
        const cols = COLUMNS[table];
        const values = normalizeRow(table, raw, dev.id);
        const placeholders = cols.map((_, i) => `$${i + 1}`).join(',');
        try {
          // `returning id` is what makes replays cheap: an already-stored
          // sale_item inserts nothing, so it must not be re-appended to the
          // log either (otherwise every retry grows the log for every till).
          const inserted = await client.query(
            `insert into ${table} (${cols.join(',')}) values (${placeholders}) on conflict (id) do nothing returning id`,
            cols.map(c => values[c])
          );
          if (inserted.rowCount > 0) {
            await client.query(
              'insert into sync_log (device_id, table_name, record) values ($1, $2, $3::jsonb)',
              [dev.id, table, values]
            );
          }
        } catch (err) {
          err.pgTable = table;
          err.recordId = raw.id;
          throw err;
        }
      }

      if (acked > dev.pushed_seq) {
        await client.query('update devices set pushed_seq = $1, last_push_at = now() where id = $2', [acked, dev.id]);
      } else {
        await client.query('update devices set last_push_at = now() where id = $1', [dev.id]);
      }
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    return sendJson(200, {
      ok: true,
      acked_through: acked,
      receipt_base: receiptBase(dev),
      clock_skew_ms: Math.max(0, skewMs),
    });
  }

  async function handlePull(req, res, sendJson, url) {
    const dev = await deviceFromToken(req.headers['x-device-token']);
    req.deviceId = dev.id;
    // One GLOBAL watermark over the append-only ingest log (§4): an LWW
    // overwrite or tombstone is a NEW log entry, so no till can miss it.
    const sinceParam = url.searchParams.get('since');
    const lastSeq = Number.isFinite(Number(sinceParam)) ? Math.max(0, Number(sinceParam)) : 0;

    const { rows } = await q(
      `select seq, table_name, record from sync_log
       where seq > $1 and (record->>'device_id') is distinct from $2
       order by seq limit ${PULL_PAGE}`,
      [lastSeq, dev.id]
    );
    await q('update devices set last_pull_at = now(), last_pull_seq = greatest(last_pull_seq, $1) where id = $2', [
      lastSeq,
      dev.id,
    ]);

    return sendJson(200, {
      ok: true,
      events: rows.map(r => ({ seq: Number(r.seq), table: r.table_name, record: r.record })),
      since_next: rows.length ? Number(rows[rows.length - 1].seq) : lastSeq,
      drained: rows.length < PULL_PAGE,
      receipt_base: receiptBase(dev),
      server_time: new Date().toISOString(),
    });
  }

  async function handleDevices(req, res, sendJson, url) {
    await requireAdmin(req);

    if (req.method === 'GET' && url.pathname === '/devices') {
      const { rows } = await q(
        `select id, device_no, name, first_seen, last_push_at, last_pull_at,
                pushed_seq, last_pull_seq, revoked_at
           from devices order by device_no`
      );
      return sendJson(200, {
        ok: true,
        devices: rows.map(d => ({ ...d, pushed_seq: Number(d.pushed_seq), last_pull_seq: Number(d.last_pull_seq) })),
      });
    }

    if (req.method === 'POST' && url.pathname === '/devices') {
      const raw = await readBody(req, 8192);
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        return sendJson(400, { ok: false, error: 'Body is not valid JSON' });
      }
      const name = String(body?.name ?? '').trim();
      if (!name) return sendJson(400, { ok: false, error: 'Device name required' });
      const token = `wk_${crypto.randomBytes(24).toString('base64url')}`;
      const { rows } = await q(
        'insert into devices (name, token_hash) values ($1, $2) returning id, device_no, name, first_seen',
        [name, sha256(token)]
      );
      const device = rows[0];
      return sendJson(201, {
        ok: true,
        device: { ...device, device_no: Number(device.device_no) },
        token, // shown ONCE
        receipt_base: Number(device.device_no) * RECEIPT_BLOCK,
      });
    }

    const match = /^\/devices\/([0-9a-f-]{36})\/(revoke|rotate)$/i.exec(url.pathname);
    if (req.method === 'POST' && match) {
      const [, id, action] = match;
      if (action === 'revoke') {
        const { rows } = await q(
          'update devices set revoked_at = now() where id = $1 returning id, name, revoked_at',
          [id]
        );
        if (!rows[0]) return sendJson(404, { ok: false, error: 'Unknown device' });
        return sendJson(200, { ok: true, device: rows[0] });
      }
      const token = `wk_${crypto.randomBytes(24).toString('base64url')}`;
      const { rows } = await q(
        `update devices set token_hash = $2, revoked_at = null
           where id = $1 returning id, device_no, name`,
        [id, sha256(token)]
      );
      if (!rows[0]) return sendJson(404, { ok: false, error: 'Unknown device' });
      return sendJson(200, {
        ok: true,
        device: { ...rows[0], device_no: Number(rows[0].device_no) },
        token, // shown ONCE
        receipt_base: Number(rows[0].device_no) * RECEIPT_BLOCK,
      });
    }

    return sendJson(404, { ok: false, error: `No route: ${req.method} ${url.pathname}` });
  }

  /**
   * Fresh-device pairing: the shop owner enters ONE shop code on a new phone
   * and the server mints that device's token. The code is the same value as
   * the backup receiver's BACKUP_TOKEN (that read lets the phone restore the
   * snapshot), or SHOP_PAIRING_CODE when set. Disabled unless configured.
   */
  async function handlePair(req, res, sendJson) {
    const configured = (process.env.SHOP_PAIRING_CODE || process.env.BACKUP_TOKEN || '').trim();
    if (!configured) {
      return sendJson(503, { ok: false, error: 'Recovery pairing is not configured on this server' });
    }
    let raw;
    try {
      raw = await readBody(req, 8192);
    } catch (err) {
      if (err?.status === 413) return sendJson(413, { ok: false, error: 'Body too large' });
      throw err;
    }
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return sendJson(400, { ok: false, error: 'Body is not valid JSON' });
    }
    const name = String(body?.device_name ?? '').trim().slice(0, 80);
    if (!name) return sendJson(400, { ok: false, error: 'Device name required' });
    const provided = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!provided || !safeEqual(provided, configured)) {
      return sendJson(403, { ok: false, error: 'Shop code was rejected' });
    }
    const token = `wk_${crypto.randomBytes(24).toString('base64url')}`;
    const { rows } = await q(
      'insert into devices (name, token_hash) values ($1, $2) returning id, device_no, name, first_seen',
      [name, sha256(token)]
    );
    const device = rows[0];
    return sendJson(201, {
      ok: true,
      device: { ...device, device_no: Number(device.device_no) },
      token, // shown ONCE
      receipt_base: Number(device.device_no) * RECEIPT_BLOCK,
    });
  }

  return http.createServer(async (req, res) => {
    const startedAt = process.hrtime.bigint();
    const url = new URL(req.url ?? '/', 'http://localhost');

    const sendJson = (status, body) => {
      if (!res.writableEnded) {
        applyCors(req, res);
        res.setHeader('content-type', 'application/json');
        res.setHeader('cache-control', 'no-store');
        res.setHeader('x-server-time', new Date().toISOString());
        res.writeHead(status);
        res.end(JSON.stringify(body));
      }
    };

    try {
      if (handlePreflight(req, res)) return;

      if (req.method === 'GET' && url.pathname === '/healthz') {
        await q('select 1');
        return sendJson(200, { ok: true, service: 'wakulima-sync', db: 'ok', server_time: new Date().toISOString() });
      }
      if (url.pathname === '/devices' || /^\/devices\/[0-9a-f-]{36}\/(revoke|rotate)$/i.test(url.pathname)) {
        return await handleDevices(req, res, sendJson, url);
      }
      if (req.method === 'POST' && url.pathname === '/sync/pair') {
        return await handlePair(req, res, sendJson);
      }
      if (req.method === 'POST' && url.pathname === '/sync/push') {
        return await handlePush(req, res, sendJson);
      }
      if (req.method === 'GET' && url.pathname === '/sync/pull') {
        return await handlePull(req, res, sendJson, url);
      }
      if (url.pathname.startsWith('/auth/')) {
        const handled = await handleAuth(req, res, url, sendJson, pool, cfg);
        if (handled !== false) return;
      }
      return sendJson(404, { ok: false, error: `No route: ${req.method} ${url.pathname}` });
    } catch (err) {
      const mapped = mapPgError(err);
      if (mapped) return sendJson(mapped.status, mapped.body);
      const status = err?.status ?? 500;
      if (status >= 500) console.error('sync error:', err);
      return sendJson(status, {
        ok: false,
        error: err?.message ?? String(err),
        ...(err?.pgTable ? { table: err.pgTable, record_id: err.recordId, device_seq: err.deviceSeq } : {}),
      });
    } finally {
      res.on('finish', () => {
        if (process.env.WAKULIMA_SERVER_QUIET !== undefined) return;
        const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
        console.log(
          JSON.stringify({
            ts: new Date().toISOString(),
            event: 'http',
            method: req.method,
            path: url.pathname,
            status: res.statusCode,
            ms: Math.round(ms * 10) / 10,
            device_id: req.deviceId ?? null,
          })
        );
      });
    }
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0; // keep draining so the 413 can actually be sent
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(httpError(413, 'Body too large'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

export async function startSyncServer({ pool, port = 0, migrate = process.env.SYNC_MIGRATE !== 'false' } = {}) {
  const realPool = pool ?? createPool();
  if (migrate) {
    try {
      const { applied } = await runMigrations(realPool);
      if (applied.length > 0) console.log(`sync migrations applied: ${applied.join(', ')}`);
    } catch (err) {
      console.error('sync migrations failed:', err.message);
      throw err;
    }
  }
  const server = makeSyncServer(realPool, {
    secureCookies: process.env.COOKIE_SECURE === 'true',
    bootstrapToken: process.env.OWNER_BOOTSTRAP_TOKEN || process.env.ADMIN_TOKEN || '',
    appOrigin: (process.env.ALLOWED_ORIGINS || '').split(',')[0].trim() || (process.env.DOMAIN ? `https://${process.env.DOMAIN}` : ''),
  });
  await new Promise(resolve => server.listen(port, '0.0.0.0', resolve));
  return { server, pool: realPool, port: server.address().port };
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  const port = Number(process.env.PORT ?? 8788);
  const { server, pool } = await startSyncServer({ port });
  console.log(`Wakulima sync API: http://0.0.0.0:${server.address().port}`);

  const shutdown = signal => {
    console.log(`sync API: ${signal} — closing`);
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
    // Do not hang forever on a wedged connection.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
