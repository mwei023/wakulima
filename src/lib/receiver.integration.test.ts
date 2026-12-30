import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import { startBackupServer, type BackupServerHandle } from '../../server/backup-server.mjs';
import { db, processLocalSale, nextSeq, RECEIPT_SEQ_KEY } from './db';
import { createBackupPayload, restoreFromPayload } from './backup';
import { seedTestFixtures } from '@/test/fixtures';
import { fetchLatestLanSnapshot, setLanBackupConfig } from './lanBackup';
import { STORE_ID } from './backend';

// The "device lost" rehearsal (ADR-001 Phase 2.1), end to end against the
// REAL receiver code: build payload → POST /backup → (new till) GET /latest
// → restore → products, credit balances, sales AND the receipt counter all
// come back. Money stays integer cents throughout.

let handle: BackupServerHandle;

beforeAll(async () => {
  process.env.BACKUP_TOKEN = 'test-token';
  // Tight pruning to prove the receiver keeps only the newest few.
  process.env.MAX_SNAPSHOTS = '2';
  await fs.rm('.tmp-receiver-backups', { recursive: true, force: true });
  handle = await startBackupServer({ port: 0, backupDir: '.tmp-receiver-backups' });
});

afterAll(async () => {
  handle?.server.close();
  await new Promise<void>(resolve => handle?.server.close(() => resolve()));
});

beforeEach(async () => {
  await db.transaction(
    'rw',
    [db.localProducts, db.localCustomers, db.localSales, db.localReturns, db.localAudit, db.localMeta],
    async () => {
      await Promise.all([
        db.localProducts.clear(),
        db.localCustomers.clear(),
        db.localSales.clear(),
        db.localReturns.clear(),
        db.localAudit.clear(),
        db.localMeta.clear(),
      ]);
    }
  );
  localStorage.clear();
  await seedTestFixtures();
});

const base = () => `http://127.0.0.1:${handle.port}`;
const authed = { 'content-type': 'application/json', 'x-backup-token': 'test-token' };
const authHeader = { 'x-backup-token': 'test-token' };

// A browser on a different origin cannot even send the POST without a
// successful preflight; the Node tests below would pass without CORS, which
// is exactly how the missing handler survived.
async function preflight(path: string) {
  return fetch(`${base()}${path}`, {
    method: 'OPTIONS',
    headers: {
      origin: 'http://192.168.1.20:8080',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type,x-backup-token',
      'access-control-request-private-network': 'true',
    },
  });
}

async function wipeEverything() {
  await db.transaction(
    'rw',
    [db.localProducts, db.localCustomers, db.localSales, db.localReturns, db.localAudit, db.localMeta],
    async () => {
      await Promise.all([
        db.localProducts.clear(),
        db.localCustomers.clear(),
        db.localSales.clear(),
        db.localReturns.clear(),
        db.localAudit.clear(),
        db.localMeta.clear(),
      ]);
    }
  );
}

describe('LAN receiver end-to-end', () => {
  it('answers /health', async () => {
    const res = await fetch(`${base()}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it('full rehearsal: push → lose device → new till pulls /latest → restore matches totals and receipts', async () => {
    const product = (await db.localProducts.toArray())[0];
    const customer = (await db.localCustomers.toArray()).find(c => c.id !== 'walk-in')!;

    // Old till: one credit sale (1000 cents × 2) — stock and balance move.
    const saleId = await processLocalSale(
      STORE_ID, customer.id, 'credit',
      [{ product_id: product.id, product_name: product.name, quantity: 2, unit_price: 1000, total_line: 2000 }],
      2000
    );
    await nextSeq(RECEIPT_SEQ_KEY); // counter advanced past 1 by the sale
    const stockAtBackup = (await db.localProducts.get(product.id))!.stock_quantity;
    const balanceAtBackup = (await db.localCustomers.get(customer.id))!.outstanding_balance;

    // Push the snapshot to the receiver.
    const pushed = await createBackupPayload();
    const pushRes = await fetch(`${base()}/backup`, {
      method: 'POST',
      headers: authed,
      body: JSON.stringify(pushed),
    });
    expect(pushRes.status).toBe(200);
    expect(await pushRes.json()).toMatchObject({ ok: true });

    // Catastrophe: the till (and its IndexedDB) is gone.
    await wipeEverything();
    expect(await db.localSales.count()).toBe(0);
    expect(await db.localProducts.count()).toBe(0);

    // New till pulls the off-device copy and restores it — the same call the
    // Data Export → "Restore from the Backup Computer" button makes.
    setLanBackupConfig(base(), 'test-token');
    const snapshot = await fetchLatestLanSnapshot();
    expect(snapshot.createdAt).toBe(pushed.created_at);
    expect(snapshot.counts.sales).toBe(1);
    await restoreFromPayload(snapshot.payload);

    // Money and stock came back exactly as they were at backup time.
    const restoredProduct = await db.localProducts.get(product.id);
    expect(restoredProduct!.stock_quantity).toBe(stockAtBackup);
    expect(Number.isInteger(restoredProduct!.selling_price)).toBe(true);
    const restoredCustomer = await db.localCustomers.get(customer.id);
    expect(restoredCustomer!.outstanding_balance).toBe(balanceAtBackup);
    const sale = await db.localSales.get(saleId);
    expect(sale).toBeDefined();
    expect(sale!.total_amount).toBe(2000);
    expect(sale!.items[0].unit_price).toBe(1000);

    // Receipt numbering CONTINUES — it does not restart at 1.
    const counter = (await db.localMeta.get(RECEIPT_SEQ_KEY))?.value ?? 0;
    expect(counter).toBeGreaterThanOrEqual(1);
    const next = await nextSeq(RECEIPT_SEQ_KEY);
    expect(next).toBe(counter + 1);
  });

  it('answers a browser preflight and allows the custom token header', async () => {
    const res = await preflight('/backup');
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://192.168.1.20:8080');
    expect(res.headers.get('access-control-allow-headers')).toContain('x-backup-token');
    // Chrome Private Network Access (public HTTPS page → LAN IP).
    expect(res.headers.get('access-control-allow-private-network')).toBe('true');
  });

  it('requires the token to READ the ledger, not just to write it', async () => {
    const anonLatest = await fetch(`${base()}/latest`);
    expect(anonLatest.status).toBe(401);
    expect(await anonLatest.json()).toMatchObject({ ok: false });

    const anonList = await fetch(`${base()}/snapshots`);
    expect(anonList.status).toBe(401);

    const authedLatest = await fetch(`${base()}/latest`, { headers: authHeader });
    expect(authedLatest.status).toBe(200);
  });

  it('rejects pushes with a wrong token and malformed payloads', async () => {
    const bad = await fetch(`${base()}/backup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-backup-token': 'wrong' },
      body: JSON.stringify(await createBackupPayload()),
    });
    expect(bad.status).toBe(401);

    const malformed = await fetch(`${base()}/backup`, {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(malformed.status).toBe(400);

    const notJson = await fetch(`${base()}/backup`, {
      method: 'POST',
      headers: authed,
      body: 'not json at all',
    });
    expect(notJson.status).toBe(400);
  });

  it('snapshots are pruned to the newest MAX_SNAPSHOTS and /latest serves the newest', async () => {
    const baseline = (await (await fetch(`${base()}/snapshots`, { headers: authHeader })).json()).snapshots.length;
    // Build each push from the stored snapshot (the till's real corpus) and
    // only change meta — a fresh seed payload would (correctly) be refused by
    // the shrink guard, since that is the demo-data overwrite case.
    const stored = await (await fetch(`${base()}/latest`, { headers: authHeader })).json();
    for (let i = 0; i < 3; i++) {
      await db.localMeta.put({ key: `probe-${i}`, value: i });
      const res = await fetch(`${base()}/backup`, {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({
          ...stored,
          created_at: new Date(Date.now() + i * 1000).toISOString(),
          meta: [...(stored.meta ?? []), { key: `probe-${i}`, value: i }],
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, snapshots_on_disk: 2 }); // always the cap after prune
    }
    const list = await fetch(`${base()}/snapshots`, { headers: authHeader });
    const body = await list.json();
    expect(body.ok).toBe(true);
    expect(body.snapshots.length).toBe(2); // pruned to MAX_SNAPSHOTS

    const latest = await fetch(`${base()}/latest`, { headers: authHeader });
    const payload = await latest.json();
    expect(payload.schema_version).toBe(4);
    expect(Array.isArray(payload.products)).toBe(true);
    // /latest is the newest push (probe-2), not the first.
    expect(payload.meta.find((m: { key: string }) => m.key === 'probe-2')?.value).toBe(2);
  });

  it('does not let an OLDER snapshot replace latest (restored / clock-behind till)', async () => {
    const current = await (await fetch(`${base()}/latest`, { headers: authHeader })).json();
    const older = { ...(await createBackupPayload()), created_at: '2020-01-01T00:00:00.000Z' };
    const res = await fetch(`${base()}/backup`, {
      method: 'POST',
      headers: authed,
      body: JSON.stringify(older),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, stale: true, latest: false });

    const after = await (await fetch(`${base()}/latest`, { headers: authHeader })).json();
    expect(after.created_at).toBe(current.created_at);
  });

  it('refuses a snapshot that would wipe the shop history, unless forced', async () => {
    // Make sure latest holds a real sale before the shrink attempt.
    const product = (await db.localProducts.toArray())[0];
    await processLocalSale(
      STORE_ID, null, 'cash',
      [{ product_id: product.id, product_name: product.name, quantity: 1, unit_price: 500, total_line: 500 }],
      500
    );
    const real = await createBackupPayload();
    await fetch(`${base()}/backup`, { method: 'POST', headers: authed, body: JSON.stringify(real) });

    // A freshly installed till seeds demo data and NO sales: this is the push
    // that used to silently replace the only good copy.
    const seeded = { ...real, created_at: new Date(Date.now() + 60_000).toISOString(), sales: [] };
    const refused = await fetch(`${base()}/backup`, {
      method: 'POST',
      headers: authed,
      body: JSON.stringify(seeded),
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, detail: expect.any(Array) });

    const latest = await (await fetch(`${base()}/latest`, { headers: authHeader })).json();
    expect(latest.sales.length).toBeGreaterThan(0); // the good copy survived

    // An explicit force still lets an operator do it deliberately.
    const forced = await fetch(`${base()}/backup?force=1`, {
      method: 'POST',
      headers: authed,
      body: JSON.stringify(seeded),
    });
    expect(forced.status).toBe(200);
  });

  it('fails closed when the receiver has no BACKUP_TOKEN', async () => {
    const saved = process.env.BACKUP_TOKEN;
    delete process.env.BACKUP_TOKEN;
    try {
      // A second receiver instance so the shared handle keeps its token.
      const bare = await startBackupServer({ port: 0, backupDir: '.tmp-receiver-backups' });
      try {
        const res = await fetch(`http://127.0.0.1:${bare.port}/latest`, { headers: authHeader });
        expect(res.status).toBe(503);
        const push = await fetch(`http://127.0.0.1:${bare.port}/backup`, {
          method: 'POST',
          headers: authed,
          body: JSON.stringify({ schema_version: 3, created_at: new Date().toISOString(), products: [], customers: [], sales: [], returns: [], audit: [] }),
        });
        expect(push.status).toBe(503);
      } finally {
        await new Promise<void>(r => bare.server.close(() => r()));
      }
    } finally {
      process.env.BACKUP_TOKEN = saved;
    }
  });
});
