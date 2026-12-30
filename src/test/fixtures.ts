import type { Customer, Product } from '@/types';
import { STORE_ID, type LocalUser } from '@/lib/backend';
import {
  db,
  seedLocal,
  createSyncedRecord,
  createOpeningBalanceEvent,
} from '@/lib/db';
import { createLocalUser, listLocalUsers, setSession } from '@/lib/auth';

/**
 * Deterministic shop data for TESTS ONLY. Production intentionally starts
 * blank (see seedLocal in db.ts); unit/integration tests still need a known
 * catalogue and credit customers to exercise the money paths.
 *
 * IDs are UUIDs because the sync server's columns are uuid — the fixture
 * mirrors what a real shop import would produce.
 */

const CREATED_AT = '2024-01-01T00:00:00.000Z';

export const TEST_PRODUCTS: Product[] = [
  {
    id: '00000000-0000-4000-8000-000000000101',
    name: 'Dairy Meal 70kg',
    category: 'Animal Feed',
    unit: 'bag',
    selling_price: 350000,
    cost_price: 320000,
    stock_quantity: 25,
    reorder_level: 10,
    store_id: STORE_ID,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
  {
    id: '00000000-0000-4000-8000-000000000102',
    name: 'Chick Mash 50kg',
    category: 'Animal Feed',
    unit: 'bag',
    selling_price: 420000,
    cost_price: 380000,
    stock_quantity: 8,
    reorder_level: 15,
    store_id: STORE_ID,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
  {
    id: '00000000-0000-4000-8000-000000000103',
    name: 'Layers Mash 70kg',
    category: 'Animal Feed',
    unit: 'bag',
    selling_price: 380000,
    cost_price: 340000,
    stock_quantity: 30,
    reorder_level: 12,
    store_id: STORE_ID,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
  {
    id: '00000000-0000-4000-8000-000000000104',
    name: 'NPK Fertilizer 50kg',
    category: 'Fertilizer',
    unit: 'bag',
    selling_price: 550000,
    cost_price: 480000,
    stock_quantity: 15,
    reorder_level: 8,
    store_id: STORE_ID,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
  {
    id: '00000000-0000-4000-8000-000000000105',
    name: 'DAP Fertilizer 50kg',
    category: 'Fertilizer',
    unit: 'bag',
    selling_price: 620000,
    cost_price: 550000,
    stock_quantity: 12,
    reorder_level: 6,
    store_id: STORE_ID,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
  {
    id: '00000000-0000-4000-8000-000000000106',
    name: 'Terramycin Eye Ointment',
    category: 'Vet Medicine',
    unit: 'piece',
    selling_price: 45000,
    cost_price: 35000,
    stock_quantity: 5,
    reorder_level: 20,
    store_id: STORE_ID,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
  {
    id: '00000000-0000-4000-8000-000000000107',
    name: 'Dewormer - Albendazole',
    category: 'Vet Medicine',
    unit: 'bottle',
    selling_price: 68000,
    cost_price: 52000,
    stock_quantity: 18,
    reorder_level: 10,
    store_id: STORE_ID,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
];

/** Registered (non-walk-in) customers. Walk-in is created by seedLocal(). */
export const TEST_CUSTOMERS: Customer[] = [
  {
    id: '00000000-0000-4000-8000-000000000201',
    name: 'John Kamau',
    phone: '+254712345678',
    credit_limit: 5000000,
    outstanding_balance: 1250000,
    created_at: '2024-01-15T00:00:00.000Z',
  },
  {
    id: '00000000-0000-4000-8000-000000000202',
    name: 'Mary Wanjiku',
    phone: '+254723456789',
    credit_limit: 3000000,
    outstanding_balance: 875000,
    created_at: '2024-01-20T00:00:00.000Z',
  },
  {
    id: '00000000-0000-4000-8000-000000000203',
    name: 'Peter Mwangi',
    phone: '+254734567890',
    credit_limit: 7500000,
    outstanding_balance: 0,
    created_at: '2024-02-01T00:00:00.000Z',
  },
  {
    id: '00000000-0000-4000-8000-000000000204',
    name: 'Grace Nyokabi',
    phone: '+254745678901',
    credit_limit: 2500000,
    outstanding_balance: 1875000,
    created_at: '2024-02-10T00:00:00.000Z',
  },
];

/**
 * Seed the walk-in placeholder plus the fixture catalogue/customers. Creates
 * envelopes + opening-balance events through the real write paths so sync
 * and recompute tests see a realistic event corpus.
 */
export const TEST_ADMIN = {
  full_name: 'Test Admin',
  email: 'test-admin@wakulima.local',
  pin: '1234',
};

/** Ensure a test admin account exists and this test's session is that admin. */
export async function seedTestAdmin(): Promise<LocalUser> {
  let admin = listLocalUsers().find(u => u.email === TEST_ADMIN.email);
  if (!admin) {
    admin = createLocalUser({
      full_name: TEST_ADMIN.full_name,
      email: TEST_ADMIN.email,
      role: 'admin',
      pin: TEST_ADMIN.pin,
    });
  }
  setSession(admin);
  return admin;
}

export async function seedTestFixtures(): Promise<void> {
  await seedTestAdmin();
  await seedLocal();

  for (const product of TEST_PRODUCTS) {
    if (await db.localProducts.get(product.id)) continue;
    await createSyncedRecord('products', product);
  }

  for (const customer of TEST_CUSTOMERS) {
    if (await db.localCustomers.get(customer.id)) continue;
    await createSyncedRecord('customers', customer);
    if (customer.outstanding_balance > 0) {
      await createOpeningBalanceEvent(customer.id, customer.outstanding_balance);
    }
  }
}
