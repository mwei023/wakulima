import { describe, it, expect, beforeEach } from 'vitest';
import {
  createLocalUser,
  deleteLocalUser,
  getSession,
  hasLocalUsers,
  listLocalUsers,
  resetLocalPin,
  setSession,
  signInWithPin,
} from './auth';
import { createPinHash, isValidPin, sha256Hex, verifyPinHash } from './pinHash';
import { db, createSyncedRecord, processLocalSale, createStockAdjustment, voidLocalSale } from './db';
import { STORE_ID } from './backend';
import { seedTestFixtures } from '@/test/fixtures';
import { configureSync } from './sync-client';
import { restoreFromPayload } from './backup';

async function clearDb() {
  await db.transaction(
    'rw',
    [db.localProducts, db.localCustomers, db.localSales, db.localReturns, db.localAudit, db.localPayments, db.localAdjustments],
    async () => {
      await db.localProducts.clear();
      await db.localCustomers.clear();
      await db.localSales.clear();
      await db.localReturns.clear();
      await db.localAudit.clear();
      await db.localPayments.clear();
      await db.localAdjustments.clear();
    }
  );
}

beforeEach(async () => {
  localStorage.clear();
  await clearDb();
});

describe('pinHash', () => {
  it('matches the standard SHA-256 vector', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('hashes with a salt and verifies only the correct PIN', () => {
    const hash = createPinHash('4321', 'aabb', 10);
    expect(hash).toMatch(/^sha256-iter\$10\$aabb\$[0-9a-f]{64}$/);
    expect(hash).not.toContain('4321');
    expect(verifyPinHash('4321', hash)).toBe(true);
    expect(verifyPinHash('4322', hash)).toBe(false);
    // Same PIN + different salt produces a different digest.
    const other = createPinHash('4321', 'ccdd', 10);
    expect(other).not.toBe(hash);
  });

  it('validates PIN shape', () => {
    expect(isValidPin('1234')).toBe(true);
    expect(isValidPin('12345678')).toBe(true);
    expect(isValidPin('123')).toBe(false);
    expect(isValidPin('123456789')).toBe(false);
    expect(isValidPin('12ab')).toBe(false);
  });
});

describe('local user setup and PIN sign-in', () => {
  it('requires the first account to be an admin and refuses a cashier first', () => {
    expect(hasLocalUsers()).toBe(false);
    expect(() =>
      createLocalUser({ full_name: 'Cashier', email: 'cashier@shop.local', role: 'cashier', pin: '1111' })
    ).toThrow(/first user must be an admin/i);
    const admin = createLocalUser({ full_name: 'Owner', email: 'Owner@Shop.Local', role: 'admin', pin: '1234' });
    expect(admin.email).toBe('owner@shop.local');
    expect(admin.role).toBe('admin');
    expect(hasLocalUsers()).toBe(true);
    // The stored record never contains the plaintext PIN.
    expect(localStorage.getItem('wakulima-users-v1')).not.toContain('1234');
  });

  it('refuses duplicate emails case-insensitively and invalid PINs', () => {
    const admin = createLocalUser({ full_name: 'Owner', email: 'owner@shop.local', role: 'admin', pin: '1234' });
    setSession(admin);
    expect(() =>
      createLocalUser({ full_name: 'Second', email: 'OWNER@shop.local', role: 'cashier', pin: '9999' })
    ).toThrow(/already exists/i);
    expect(() =>
      createLocalUser({ full_name: 'Second', email: 'second@shop.local', role: 'cashier', pin: '12' })
    ).toThrow(/4-8 digits/i);
  });

  it('signs in only with the correct PIN and clears the session on sign-out', () => {
    const admin = createLocalUser({ full_name: 'Owner', email: 'owner@shop.local', role: 'admin', pin: '2468' });
    expect(getSession()).toBeNull();
    expect(signInWithPin(admin.id, '0000')).toBeNull();
    expect(getSession()).toBeNull();
    const signedIn = signInWithPin(admin.id, '2468');
    expect(signedIn?.id).toBe(admin.id);
    expect(getSession()?.id).toBe(admin.id);
    setSession(null);
    expect(getSession()).toBeNull();
  });

  it('only an admin can add, reset or delete users, and the last admin is protected', () => {
    const admin = createLocalUser({ full_name: 'Owner', email: 'owner@shop.local', role: 'admin', pin: '1234' });
    setSession(admin);
    const cashier = createLocalUser({ full_name: 'Cashier', email: 'cashier@shop.local', role: 'cashier', pin: '5678' });
    expect(listLocalUsers()).toHaveLength(2);

    signInWithPin(cashier.id, '5678');
    expect(() =>
      createLocalUser({ full_name: 'Other', email: 'other@shop.local', role: 'cashier', pin: '1111' })
    ).toThrow(/Admin role required/i);
    expect(() => resetLocalPin(admin.id, '0000')).toThrow(/Admin role required/i);
    expect(() => deleteLocalUser(admin.id)).toThrow(/Admin role required/i);

    signInWithPin(admin.id, '1234');
    expect(() => deleteLocalUser(admin.id)).toThrow(/cannot delete your own account/i);
    resetLocalPin(cashier.id, '9876');
    expect(signInWithPin(cashier.id, '5678')).toBeNull();
    expect(signInWithPin(cashier.id, '9876')?.id).toBe(cashier.id);
    signInWithPin(admin.id, '1234'); // deleting a user is an admin action
    deleteLocalUser(cashier.id);
    expect(listLocalUsers()).toHaveLength(1);
  });
});

describe('data-layer role enforcement', () => {
  it('restores payments and adjustments with the rest of the ledger', async () => {
    await seedTestFixtures();
    const admin = listLocalUsers().find(u => u.role === 'admin')!;
    setSession(admin);
    const customer = (await db.localCustomers.toArray()).find(c => c.id !== 'walk-in')!;
    const product = (await db.localProducts.toArray())[0];
    const now = new Date().toISOString();
    const payload = {
      schema_version: 3 as const,
      created_at: now,
      products: [],
      customers: [],
      sales: [],
      returns: [],
      payments: [{
        id: 'pay-restore',
        customer_id: customer.id,
        amount: 12345,
        method: 'cash' as const,
        note: 'restored payment',
        created_at: now,
        updated_at: now,
      }],
      adjustments: [{
        id: 'adj-restore',
        product_id: product.id,
        delta: 7,
        reason: 'stocktake' as const,
        note: 'restored adjustment',
        created_at: now,
        updated_at: now,
      }],
      audit: [],
    };
    await restoreFromPayload(payload);
    expect(await db.localPayments.count()).toBe(1);
    expect(await db.localAdjustments.count()).toBe(1);
    expect((await db.localPayments.get('pay-restore'))!.amount).toBe(12345);
  });

  it('blocks a cashier from admin writes but allows selling', async () => {
    await seedTestFixtures(); // admin session + catalogue
    const admin = listLocalUsers().find(u => u.role === 'admin')!;
    // Add a cashier while admin is signed in.
    const cashier = createLocalUser({ full_name: 'Till Cashier', email: 'cashier@shop.local', role: 'cashier', pin: '4321' });
    expect(signInWithPin(cashier.id, '4321')?.role).toBe('cashier');

    const product = (await db.localProducts.toArray())[0];
    await expect(
      createSyncedRecord('products', {
        ...product,
        id: '00000000-0000-4000-8000-000000000999',
        name: 'Rogue Product',
      })
    ).rejects.toThrow(/Admin role required/i);
    await expect(createStockAdjustment({ product_id: product.id, delta: -1, reason: 'loss' })).rejects.toThrow(/Admin role required/i);
    await expect(restoreFromPayload({ schema_version: 3, created_at: new Date().toISOString(), products: [], customers: [], sales: [], returns: [], payments: [{ id: 'p1', customer_id: '00000000-0000-4000-8000-000000000201', amount: 1000, method: 'cash', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }], adjustments: [{ id: 'a1', product_id: '00000000-0000-4000-8000-000000000101', delta: 1, reason: 'stocktake', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }], audit: [] })).rejects.toThrow(/Admin role required/i);
    expect(() => configureSync('http://192.168.1.10:8788', 'token')).toThrow(/Admin role required/i);

    // A signed-in cashier can complete a sale.
    const saleId = await processLocalSale(
      STORE_ID,
      null,
      'cash',
      [{ product_id: product.id, product_name: product.name, quantity: 1, unit_price: product.selling_price, total_line: product.selling_price }],
      product.selling_price
    );
    expect(saleId).toBeTruthy();
    // But cannot void it.
    await expect(voidLocalSale(saleId, 'cashier trying to void a sale')).rejects.toThrow(/Admin role required/i);

    // Signing out blocks data mutations entirely.
    setSession(null);
    await expect(
      createSyncedRecord('customers', { id: '00000000-0000-4000-8000-000000000998', name: 'X', phone: '', credit_limit: 0, outstanding_balance: 0, created_at: new Date().toISOString() })
    ).rejects.toThrow(/Not signed in/i);
    await expect(
      processLocalSale(
        STORE_ID,
        null,
        'cash',
        [{ product_id: product.id, product_name: product.name, quantity: 1, unit_price: product.selling_price, total_line: product.selling_price }],
        product.selling_price
      )
    ).rejects.toThrow(/Not signed in/i);

    // Admin can void.
    setSession(admin);
    await expect(voidLocalSale(saleId, 'admin reversed duplicate sale')).resolves.toBeUndefined();
  });
});
