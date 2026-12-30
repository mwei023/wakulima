import http from 'node:http';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { applyCors, handlePreflight } from './cors.mjs';

/**
 * Wakulima LAN backup receiver (ADR-001, Phase 2.1).
 *
 * A tiny always-on service for a computer in the shop, on the same router as
 * the till. The till POSTs its full JSON snapshot here; this is the off-device
 * copy that makes "device lost or broken" a hardware problem instead of a
 * data-loss event. Works with ZERO internet — LAN only.
 *
 * Endpoints (all require x-backup-token; /health does not):
 *   POST /backup   body = BackupPayload JSON  → stores a snapshot
 *   GET  /latest   newest snapshot (restore source)
 *   GET  /snapshots list of stored snapshots
 *   GET  /health   { ok, token_configured, ... }
 *
 * Safety rules that exist because a backup you cannot trust is worse than none:
 *   * a snapshot that is drastically smaller than the current `latest.json`
 *     is REFUSED (409) unless forced with `?force=1` — installing the app on a
 *     new tablet must not replace a real shop snapshot with demo seed data;
 *   * a snapshot whose `created_at` is older than the stored latest never
 *     replaces it (a restored or clock-behind till cannot rewind the copy);
 *   * files are written temp-then-rename, so a crash mid-write cannot leave a
 *     truncated `latest.json`.
 *
 * Run:  node server/backup-server.mjs
 * Env:  PORT (default 8787), BACKUP_TOKEN (required — no default),
 *       SHOP_PAIRING_CODE (optional: accepted as an alternative token too, so
 *       a replacement device can restore AND keep backing up with the one
 *       shop recovery code; it has the same trust as BACKUP_TOKEN),
 *       BACKUP_DIR (default ./backups), MAX_SNAPSHOTS (default 30),
 *       BACKUP_SHRINK_TOLERANCE (default 0.5), ALLOWED_ORIGINS (default any)
 */

const MAX_BODY_BYTES = Number(process.env.BACKUP_MAX_BODY_BYTES ?? 64 * 1024 * 1024);
const COLLECTIONS = ['products', 'customers', 'sales', 'returns', 'audit'];
const LATEST = 'latest.json';

function configuredToken() {
  const t = (process.env.BACKUP_TOKEN ?? '').trim();
  return t.length > 0 ? t : null;
}

function configuredPairingCode() {
  const t = (process.env.SHOP_PAIRING_CODE ?? '').trim();
  return t.length > 0 ? t : null;
}

function backupDir() {
  return process.env.BACKUP_DIR ?? path.join(process.cwd(), 'backups');
}

function shrinkTolerance() {
  const n = Number(process.env.BACKUP_SHRINK_TOLERANCE ?? 0.5);
  return Number.isFinite(n) && n > 0 && n < 1 ? n : 0.5;
}

/** Constant-time token comparison (length is not secret enough to leak more). */
function tokenMatches(provided, expected) {
  const a = Buffer.from(String(provided ?? ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Minimal shape check before a snapshot is trusted to disk. */
function looksLikeBackupPayload(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const v = raw.schema_version;
  if (v !== 1 && v !== 2 && v !== 3 && v !== 4) return false;
  for (const key of COLLECTIONS) {
    if (!Array.isArray(raw[key])) return false;
  }
  if (typeof raw.created_at !== 'string' || Number.isNaN(Date.parse(raw.created_at))) return false;
  return true;
}

function summarize(payload) {
  const counts = {};
  for (const key of COLLECTIONS) counts[key] = payload[key].length;
  return {
    counts,
    users: Array.isArray(payload.users) ? payload.users.length : 0,
    created_at: payload.created_at,
    schema_version: payload.schema_version,
    // Stable per-device identity if the payload carries it (meta is optional
    // in v1/v2 payloads).
    device_id: Array.isArray(payload.meta)
      ? (payload.meta.find(m => m && m.key === 'device_id')?.value ?? null)
      : null,
  };
}

/**
 * The demo-seed guard. A fresh install seeds a handful of products/customers
 * and zero sales; a real shop snapshot has hundreds of sales. Refusing the
 * steep shrink is what stops "new tablet overwrote the shop's only backup".
 */
function shrinkViolations(previous, incoming) {
  const tolerance = shrinkTolerance();
  const out = [];
  for (const key of ['products', 'customers', 'sales']) {
    const before = previous.counts[key] ?? 0;
    const after = incoming.counts[key] ?? 0;
    if (before >= 3 && after < before * tolerance) {
      out.push(`${key}: ${before} → ${after}`);
    }
  }
  if ((previous.counts.sales ?? 0) > 0 && (incoming.counts.sales ?? 0) === 0 && !out.some(s => s.startsWith('sales:'))) {
    out.push(`sales: ${previous.counts.sales} → 0 (all sales history would be lost)`);
  }
  return out;
}

async function writeAtomic(file, data) {
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  const handle = await fs.open(tmp, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmp, file);
}

async function pruneSnapshots(dir, maxSnapshots) {
  const files = (await fs.readdir(dir)).filter(f => /^snapshot-\d{4}-\d{2}-\d{2}.*\.json$/.test(f)).sort();
  const doomed = files.slice(0, Math.max(0, files.length - maxSnapshots));
  await Promise.all(doomed.map(f => fs.unlink(path.join(dir, f))));
}

async function listSnapshots(dir) {
  const files = (await fs.readdir(dir)).filter(f => /^snapshot-/.test(f) && f.endsWith('.json')).sort();
  return files.map(f => ({ file: f }));
}

async function readPrevious(dir) {
  try {
    const raw = await fs.readFile(path.join(dir, LATEST), 'utf8');
    const parsed = JSON.parse(raw);
    return looksLikeBackupPayload(parsed) ? summarize(parsed) : null;
  } catch {
    return null; // missing or corrupt → no comparison, the next good push wins
  }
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
        chunks.length = 0; // drain without buffering; do NOT kill the socket
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(Object.assign(new Error(`Body exceeds ${limit} bytes`), { status: 413 }));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/** Starts the server; exportable so tests can bind an ephemeral port. */
export function startBackupServer({ port = 0, backupDir: dirOverride } = {}) {
  const dir = dirOverride ?? backupDir();
  const token = configuredToken();
  const pairingCode = configuredPairingCode();
  if (!token) {
    console.error(
      'Wakulima backup receiver: BACKUP_TOKEN is not set — every request will be refused. ' +
        'There is deliberately no built-in default token: a shipped default is a published password.'
    );
  }

  const server = http.createServer(async (req, res) => {
    const sendJson = (status, body) => {
      applyCors(req, res);
      res.setHeader('content-type', 'application/json');
      res.setHeader('cache-control', 'no-store');
      res.writeHead(status);
      res.end(JSON.stringify(body));
    };

    // A replacement device stores the shop recovery code (SHOP_PAIRING_CODE) as
    // its backup token. That code may differ from BACKUP_TOKEN, so accept either
    // for reads and writes — otherwise the recovered till could restore but its
    // automatic backups would fail with 401. Both codes are shop secrets with
    // the same trust level (the pairing code can already mint a device token).
    const authorized = () => {
      if (!token) return false;
      const provided = req.headers['x-backup-token'];
      return tokenMatches(provided, token) || (pairingCode !== null && tokenMatches(provided, pairingCode));
    };

    try {
      if (handlePreflight(req, res)) return;

      if (req.method === 'GET' && req.url === '/health') {
        if (!applyCors(req, res)) return sendJson(403, { ok: false, error: 'Origin not allowed' });
        return sendJson(200, {
          ok: true,
          service: 'wakulima-lan-backup',
          token_configured: Boolean(token),
          latest: await readPrevious(dir),
        });
      }

      // Reads are as sensitive as writes: /latest is the entire customer and
      // sales ledger. Requiring the token here is the whole point.
      if (req.method === 'GET' && (req.url === '/latest' || req.url === '/snapshots')) {
        if (!token) return sendJson(503, { ok: false, error: 'BACKUP_TOKEN is not configured on the receiver' });
        if (!authorized()) return sendJson(401, { ok: false, error: 'Bad or missing x-backup-token' });

        if (req.url === '/snapshots') {
          return sendJson(200, { ok: true, snapshots: await listSnapshots(dir) });
        }
        try {
          const raw = await fs.readFile(path.join(dir, LATEST), 'utf8');
          applyCors(req, res);
          res.setHeader('content-type', 'application/json');
          res.setHeader('cache-control', 'no-store');
          res.writeHead(200);
          return res.end(raw);
        } catch {
          return sendJson(404, { ok: false, error: 'No backup stored yet' });
        }
      }

      if (req.method === 'POST' && req.url.split('?')[0] === '/backup') {
        if (!token) return sendJson(503, { ok: false, error: 'BACKUP_TOKEN is not configured on the receiver' });
        if (!authorized()) return sendJson(401, { ok: false, error: 'Bad or missing x-backup-token' });

        let parsed;
        try {
          parsed = JSON.parse(await readBody(req, MAX_BODY_BYTES));
        } catch (err) {
          if (err?.status === 413) return sendJson(413, { ok: false, error: 'Snapshot too large' });
          return sendJson(400, { ok: false, error: 'Body is not valid JSON' });
        }
        if (!looksLikeBackupPayload(parsed)) {
          return sendJson(400, { ok: false, error: 'Body does not look like a Wakulima backup payload' });
        }

        const incoming = summarize(parsed);
        const previous = await readPrevious(dir);
        const url = new URL(req.url, 'http://localhost');
        const forced = url.searchParams.get('force') === '1' || req.headers['x-backup-force'] === '1';

        // An older snapshot (restored till, clock-behind device) is kept on
        // disk for the record but can never become "latest", so the shrink
        // guard does not apply to it — nothing would be replaced.
        const stale = Boolean(previous && Date.parse(incoming.created_at) < Date.parse(previous.created_at));

        if (previous && !forced && !stale) {
          const violations = shrinkViolations(previous, incoming);
          if (violations.length > 0) {
            return sendJson(409, {
              ok: false,
              error: 'Snapshot refused: it is much smaller than the stored backup',
              detail: violations,
              previous: previous.counts,
              incoming: incoming.counts,
              hint: 'Retry with ?force=1 only if this shrink is intentional.',
            });
          }
        }

        await fs.mkdir(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const snapshotFile = `snapshot-${stamp}.json`;
        const body = JSON.stringify(parsed);
        await writeAtomic(path.join(dir, snapshotFile), body);

        if (!stale) await writeAtomic(path.join(dir, LATEST), body);
        await pruneSnapshots(dir, Number(process.env.MAX_SNAPSHOTS ?? 30));
        const snapshots = await listSnapshots(dir);

        if (typeof process.env.WAKULIMA_SERVER_QUIET === 'undefined') {
          console.log(
            JSON.stringify({
              ts: new Date().toISOString(),
              event: 'backup.stored',
              snapshot: snapshotFile,
              latest: !stale,
              counts: incoming.counts,
            })
          );
        }

        return sendJson(200, {
          ok: true,
          received_at: stamp,
          snapshot: snapshotFile,
          latest: !stale,
          stale,
          snapshots_on_disk: snapshots.length,
          counts: incoming.counts,
        });
      }

      return sendJson(404, { ok: false, error: `No route: ${req.method} ${req.url}` });
    } catch (err) {
      const status = err?.status ?? 500;
      if (status >= 500) console.error('backup receiver error:', err);
      return sendJson(status, { ok: false, error: String((err && err.message) || err) });
    }
  });

  return new Promise(resolve => {
    server.listen(port, '0.0.0.0', () => {
      const actual = server.address().port;
      if (typeof process.env.WAKULIMA_SERVER_QUIET === 'undefined') {
        console.log(`Wakulima LAN backup receiver: http://0.0.0.0:${actual} (dir: ${dir})`);
      }
      resolve({ server, port: actual, dir });
    });
  });
}

// CLI entry: `node server/backup-server.mjs` (tests import startBackupServer instead).
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  const port = Number(process.env.PORT ?? 8787);
  const { server } = await startBackupServer({ port });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
