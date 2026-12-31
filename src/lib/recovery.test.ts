import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { recoverShop } from './recovery';
import { createBackupPayload, saveRollingBackup, getBackup, latestBackupMeta, restoreFromPayload, type BackupPayload } from './backup';
import { db, RECEIPT_BASE_KEY, processLocalSale, createCreditPayment, createLocalReturn, updateLocalReturnStatus, createStockAdjustment } from './db';
import { hasLocalUsers, listLocalUsers, signInWithPin, setSession } from './auth';
import { getSyncConfig } from './sync-client';
import { getLanBackupConfig } from './lanBackup';
import { seedTestFixtures } from '@/test/fixtures';
import { STORE_ID } from './backend';

const SERVER = 'https://shop.example.com';
const CODE = 'shop-code-123';

async function clearLocal() {
  await db.transaction(
    'rw',
    [
      db.localProducts, db.localCustomers, db.localSales, db.localReturns,
      db.localAudit, db.localPayments, db.localAdjustments, db.localMeta, db.localOutbox,
    ],
    async () => {
      await Promise.all([
        db.localProducts.clear(),
        db.localCustomers.clear(),
        db.localSales.clear(),
        db.localReturns.clear(),
        db.localAudit.clear(),
        db.localPayments.clear(),
        db.localAdjustments.clear(),
        db.localMeta.clear(),
        db.localOutbox.clear(),
      ]);
    },
  );
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(handlers: { pair?: () => Response; latest?: () => Response; pull?: () => Response }) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${SERVER}/sync/pair`) {
      return handlers.pair ? handlers.pair() : jsonResponse(201, {
        ok: true,
        token: 'wk_new-device-token',
        receipt_base: 5_000_000,
        device: { id: 'dev-5', device_no: 5, name: 'Counter phone' },
      });
    }
    if (url === `${SERVER}/latest`) {
      return handlers.latest ? handlers.latest() : jsonResponse(404, { ok: false, error: 'No backup stored yet' });
    }
    if (url.startsWith(`${SERVER}/sync/pull`)) {
      return handlers.pull ? handlers.pull() : jsonResponse(200, {
        ok: true, events: [], since_next: 0, drained: true, receipt_base: 5_000_000,
      });
    }
    // Any other request in these tests is unexpected.
    void init;
    return jsonResponse(404, { ok: false, error: `unexpected ${url}` });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

beforeEach(async () => {
  localStorage.clear();
  await clearLocal();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('full-ledger restore after a wipe', () => {
  it('restores sales, credit payments, returns and stock adjustments', async () => {
    await seedTestFixtures();
    const admin = listLocalUsers().find(u => u.role === 'admin')!;
    setSession(admin);
    const product = (await db.localProducts.toArray())[0];
    const customer = (await db.localCustomers.toArray()).find(c => c.id !== 'walk-in')!;

    const saleId = await processLocalSale(
      STORE_ID,
      customer.id,
      'credit',
      [{ product_id: product.id, product_name: product.name, quantity: 2, unit_price: product.selling_price, total_line: product.selling_price * 2 }],
      product.selling_price * 2,
    );
    await createCreditPayment({ customer_id: customer.id, amount: 10000, method: 'cash' });
    const ret = await createLocalReturn({
      sale_id: saleId, product_id: product.id, quantity: 1,
      reason: 'changed mind', return_type: 'refund', notes: '',
    });
    await updateLocalReturnStatus(ret.id, 'completed');
    await createStockAdjustment({ product_id: product.id, delta: 3, reason: 'stocktake', note: 'cycle count' });

    const stockExpected = (await db.localProducts.get(product.id))!.stock_quantity;
    const balanceExpected = (await db.localCustomers.get(customer.id))!.outstanding_balance;

    await saveRollingBackup();
    const latest = (await latestBackupMeta())!;
    const payload = await getBackup(latest.id)!;
    expect(payload.sales.length).toBeGreaterThan(0);
    expect(payload.payments.length).toBeGreaterThan(0);
    expect(payload.returns.length).toBeGreaterThan(0);
    expect(payload.adjustments.length).toBeGreaterThan(0);

    // Simulate the reported wipe: every main table, including the event
    // tables, is emptied before the restore.
    await db.transaction(
      'rw',
      [db.localProducts, db.localCustomers, db.localSales, db.localReturns, db.localAudit, db.localPayments, db.localAdjustments, db.localMeta, db.localOutbox],
      async () => {
        await Promise.all([
          db.localProducts.clear(), db.localCustomers.clear(), db.localSales.clear(),
          db.localReturns.clear(), db.localAudit.clear(), db.localPayments.clear(),
          db.localAdjustments.clear(), db.localMeta.clear(), db.localOutbox.clear(),
        ]);
      },
    );
    expect(await db.localPayments.count()).toBe(0);
    expect(await db.localAdjustments.count()).toBe(0);

    await restoreFromPayload(payload);
    expect(await db.localPayments.count()).toBe(payload.payments.length);
    expect(await db.localAdjustments.count()).toBe(payload.adjustments.length);
    expect(await db.localReturns.count()).toBe(payload.returns.length);
    expect(await db.localSales.count()).toBe(payload.sales.length);
    expect((await db.localProducts.get(product.id))!.stock_quantity).toBe(stockExpected);
    expect((await db.localCustomers.get(customer.id))!.outstanding_balance).toBe(balanceExpected);
  });
});

describe('fresh-device shop recovery', () => {
  it('restores data, users, settings and device config from one shop code', async () => {
    // Build a real shop snapshot on the "old" device.
    await seedTestFixtures();
    localStorage.setItem('wakulima-lan-backup-url', 'http://192.168.1.10:8787');
    localStorage.setItem('wakulima-lan-backup-token', 'old-lan-token');
    localStorage.setItem('wakulima-mpesa-url', 'http://192.168.1.10:8789');
    localStorage.setItem('wakulima-mpesa-token', 'old-mpesa-token');
    const snapshot = await createBackupPayload();
    expect(snapshot.schema_version).toBe(4);
    expect(snapshot.users?.length).toBeGreaterThan(0);

    // Simulate a brand-new phone: nothing local, no users, no session.
    localStorage.clear();
    await clearLocal();
    expect(hasLocalUsers()).toBe(false);

    const fetchMock = installFetch({ latest: () => jsonResponse(200, snapshot) });
    const result = await recoverShop({ serverUrl: `${SERVER}/`, code: CODE, deviceName: 'Counter phone' });

    expect(result.users).toBe(snapshot.users!.length);
    expect(result.products).toBe(snapshot.products.length);
    expect(result.customers).toBe(snapshot.customers.length);
    expect(result.warning).toBeNull();

    // Pair request carried the code + device name.
    const pairCall = fetchMock.mock.calls.find(c => String(c[0]) === `${SERVER}/sync/pair`)!;
    expect(JSON.parse(String(pairCall[1]?.body))).toEqual({ code: CODE, device_name: 'Counter phone' });

    // Users came back and the old PIN still unlocks the till.
    expect(hasLocalUsers()).toBe(true);
    const admin = listLocalUsers().find(u => u.role === 'admin')!;
    expect(admin).toBeTruthy();
    expect(signInWithPin(admin.id, '1234')?.role).toBe('admin');

    // Data came back.
    const products = await db.localProducts.toArray();
    expect(products).toHaveLength(snapshot.products.length);
    expect(products.find(p => p.name === 'Dairy Meal 70kg')).toBeTruthy();

    // This device's sync + backup settings now point at the shop server,
    // with its OWN token and receipt block (not the old device's).
    expect(getSyncConfig()).toEqual({ url: SERVER, token: 'wk_new-device-token' });
    expect(getLanBackupConfig()).toEqual({ url: SERVER, token: CODE });
    expect((await db.localMeta.get(RECEIPT_BASE_KEY))?.value).toBe(5_000_000);

    // Per-device secrets (LAN/MPesa URLs/tokens) are never exported into or
    // restored from a backup — each device re-derives them on setup.
    expect(localStorage.getItem('wakulima-mpesa-url')).toBeNull();
    expect(localStorage.getItem('wakulima-mpesa-token')).toBeNull();
  });

  it('does not change local data when the shop code is rejected', async () => {
    installFetch({ pair: () => jsonResponse(403, { ok: false, error: 'Shop code was rejected' }) });
    await expect(recoverShop({ serverUrl: SERVER, code: 'wrong', deviceName: 'Phone' }))
      .rejects.toThrow(/code was rejected/i);
    expect(hasLocalUsers()).toBe(false);
    expect(getSyncConfig()).toBeNull();
  });

  it('explains when the server has no backup snapshot yet', async () => {
    installFetch({ latest: () => jsonResponse(404, { ok: false, error: 'No backup stored yet' }) });
    await expect(recoverShop({ serverUrl: SERVER, code: CODE, deviceName: 'Phone' }))
      .rejects.toThrow(/no backup snapshot/i);
    expect(hasLocalUsers()).toBe(false);
  });

  it('refuses a legacy snapshot that has no user accounts', async () => {
    await seedTestFixtures();
    const snapshot = await createBackupPayload();
    const legacy: BackupPayload = { ...snapshot, schema_version: 3, users: undefined };
    localStorage.clear();
    await clearLocal();
    installFetch({ latest: () => jsonResponse(200, legacy) });
    await expect(recoverShop({ serverUrl: SERVER, code: CODE, deviceName: 'Phone' }))
      .rejects.toThrow(/no user accounts/i);
    expect(hasLocalUsers()).toBe(false);
  });

  it('still restores from the snapshot when the follow-up pull fails, and warns', async () => {
    await seedTestFixtures();
    const snapshot = await createBackupPayload();
    localStorage.clear();
    await clearLocal();
    installFetch({
      latest: () => jsonResponse(200, snapshot),
      pull: () => jsonResponse(500, { ok: false, error: 'boom' }),
    });
    const result = await recoverShop({ serverUrl: SERVER, code: CODE, deviceName: 'Phone' });
    expect(result.users).toBe(snapshot.users!.length);
    expect(result.warning).toMatch(/retry automatically/i);
    expect(hasLocalUsers()).toBe(true);
  });

  it('requires an http(s) server URL and a non-empty code/name', async () => {
    await expect(recoverShop({ serverUrl: 'ftp://x', code: CODE, deviceName: 'Phone' })).rejects.toThrow(/http/i);
    await expect(recoverShop({ serverUrl: SERVER, code: '  ', deviceName: 'Phone' })).rejects.toThrow(/code/i);
    await expect(recoverShop({ serverUrl: SERVER, code: CODE, deviceName: '  ' })).rejects.toThrow(/name/i);
  });
});
