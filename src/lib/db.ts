import Dexie, { Table } from 'dexie';
import { Product, Customer, Sale, CreditPayment, StockAdjustment, PurchaseOrder, Shift, PaymentMethodInput, ProcessSaleOptions, Stocktake, StocktakeItem, StockBatch } from '@/types';
import { STORE_ID } from '@/lib/backend';
import { newId } from '@/lib/ids';
import { getSession, requireRole, requireSignedIn } from '@/lib/auth';
import { validateMpesaReference } from '@/lib/mpesa';
import { DEFAULT_BUSINESS_INFO, DEFAULT_TAX_RATE } from './settingsDefaults';

/** Rows in transit between IndexedDB and the sync wire; the server validates the column set. */
type SyncRow = Record<string, unknown>;

export interface LocalReturn {
  id: string;
  sale_id: string;
  product_id: string;
  quantity: number;
  reason: string;
  return_type: string;
  refund_amount: number;
  status: string;
  notes: string;
  created_at: string;
  completed_at?: string | null;
  updated_at?: string;
  // ---- sync envelope (ADR-002 §2; stamped on write, backfilled by v7) ----
  device_id?: string;
  device_seq?: number;
  deleted_at?: string | null;
}

export interface LocalAuditEntry {
  id: string;
  user_id: string | null;
  action: string;
  table_name: string;
  record_id?: string | null;
  old_values?: unknown;
  new_values?: unknown;
  created_at: string;
  // ---- sync envelope ----
  device_id?: string;
  device_seq?: number;
}

/** Key/value counter storage (receipt sequence and future cursors). */
export interface LocalMetaEntry {
  key: string;
  value: number;
}

/** Shop settings rows (key → JSON-encoded string). Mirrors settings.ts. */
export interface LocalSettingEntry {
  key: string;
  value: string;
  updated_at: string;
}

/**
 * Outbox (ADR-002 §4/§6): every write stamps an envelope AND freezes its
 * wire representation here, keyed by the per-device monotonic device_seq.
 * Continuity is outbox-ordered, not table-scanned, so a row edited twice
 * before its first push still pushes BOTH versions (server upserts by id,
 * newer seq wins) — no gap, no silent renumber. Rows are evicted once acked.
 */
export interface LocalOutboxEntry {
  seq: number;
  table: string;
  record: Record<string, unknown>;
  children?: { table: string; records: Record<string, unknown>[] };
}

/** Local UI placeholder for anonymous cash sales; never synced or stamped. */
export const WALK_IN_CUSTOMER_ID = 'walk-in';

export const RECEIPT_SEQ_KEY = 'receipt_seq';
/**
 * First receipt number owned by THIS till (device_no × 1,000,000, learned from
 * the sync server). Stores 0 until the till has contacted the server, in
 * which case numbering falls back to the bare per-device counter.
 */
export const RECEIPT_BASE_KEY = 'receipt_base';
/** Monotonic per-device counter for ALL synced tables (ADR-002 §2). */
export const DEVICE_SEQ_KEY = 'device_seq';
/** Highest device_seq this device knows the server accepted (outgoing watermark). */
export const SYNC_PUSH_ACK_KEY = 'sync_push_ack';
/** Server sync_log global ingest seq this device has applied (incoming watermark). */
export const SYNC_PULL_SEQ_KEY = 'sync_pull_seq';

class OfflineDatabase extends Dexie {
  localProducts!: Table<Product, string>;
  localCustomers!: Table<Customer, string>;
  localSales!: Table<Sale, string>;
  localReturns!: Table<LocalReturn, string>;
  localAudit!: Table<LocalAuditEntry, string>;
  localPayments!: Table<CreditPayment, string>;
  localAdjustments!: Table<StockAdjustment, string>;
  localPurchaseOrders!: Table<PurchaseOrder, string>;
  localShifts!: Table<Shift, string>;
  localOutbox!: Table<LocalOutboxEntry, number>;
  localMeta!: Table<LocalMetaEntry, string>;
  localSettings!: Table<LocalSettingEntry, string>;
  localStocktakes!: Table<Stocktake, string>;
  localBatches!: Table<StockBatch, number>;

  constructor() {
    super('WakulimaAgrovetDB');
    // v2/v3/v4 existed under an earlier server-sync architecture (offlineData,
    // queuedSales, conflicts) and single-store transfers. v5 deletes those dead tables.
    this.version(2).stores({
      offlineData: '++id, lastUpdated',
      queuedSales: '++id, timestamp, synced',
      conflicts: '++id, type, timestamp, resolved'
    });
    this.version(3).stores({
      localProducts: 'id, store_id, category',
      localCustomers: 'id',
      localSales: 'id, store_id, timestamp'
    });
    this.version(4).stores({
      localReturns: 'id, sale_id, status, created_at',
      localTransfers: 'id, status, created_at',
      localAudit: 'id, created_at, table_name, action'
    });
    this.version(5).stores({
      offlineData: null,
      queuedSales: null,
      conflicts: null,
      localTransfers: null
    });
    // v6: integer-cents money everywhere + localMeta counters. Existing v5
    // databases stored KES floats — multiply once, inside the upgrade.
    this.version(6)
      .stores({
        localProducts: 'id, store_id, category',
        localCustomers: 'id',
        localSales: 'id, store_id, timestamp',
        localReturns: 'id, sale_id, status, created_at',
        localAudit: 'id, created_at, table_name, action',
        localMeta: 'key'
      })
      .upgrade(async tx => {
        const toCents = (v: unknown): number => Math.round((typeof v === 'number' && Number.isFinite(v) ? v : 0) * 100);
        const products = await tx.table('localProducts').toArray();
        for (const p of products) {
          await tx.table('localProducts').put({ ...p, selling_price: toCents(p.selling_price), cost_price: toCents(p.cost_price) });
        }
        const customers = await tx.table('localCustomers').toArray();
        for (const c of customers) {
          await tx.table('localCustomers').put({ ...c, credit_limit: toCents(c.credit_limit), outstanding_balance: toCents(c.outstanding_balance) });
        }
        const sales = await tx.table('localSales').toArray();
        for (const s of sales) {
          await tx.table('localSales').put({
            ...s,
            total_amount: toCents(s.total_amount),
            items: (s.items ?? []).map((i: Record<string, unknown>) => ({ ...i, unit_price: toCents(i.unit_price), total_line: toCents(i.total_line) }))
          });
        }
        const returns = await tx.table('localReturns').toArray();
        for (const r of returns) {
          await tx.table('localReturns').put({ ...r, refund_amount: toCents(r.refund_amount) });
        }
      });
    // v7 (ADR-002 §8 step 2): the sync envelope. Adds the credit-ledger
    // (localPayments, signed amounts), stocktake deltas (localAdjustments),
    // and the push outbox; backfills envelopes onto every existing row in a
    // deterministic order and reconciles opening stock / legacy balances into
    // events so derived recompute never mangles pre-sync money.
    this.version(7)
      .stores({
        localPayments: 'id, customer_id, created_at',
        localAdjustments: 'id, product_id, created_at',
        localOutbox: 'seq'
      })
      .upgrade(async tx => {
        const t = (name: string) => tx.table(name);
        const collect = async <T,>(name: string): Promise<T[]> => (await t(name).toArray()) as T[];
        const products = await collect<Product>('localProducts');
        const customers = await collect<Customer>('localCustomers');
        const sales = await collect<Sale>('localSales');
        const returns = await collect<LocalReturn>('localReturns');
        const audit = await collect<LocalAuditEntry>('localAudit');

        // ---- reconcile derived fields from the legacy event corpus ----
        const soldQty = new Map<string, number>();
        for (const s of sales) {
          for (const item of s.items ?? []) soldQty.set(item.product_id, (soldQty.get(item.product_id) ?? 0) + item.quantity);
        }
        const returnedQty = new Map<string, number>();
        for (const r of returns) {
          if (r.status === 'completed') returnedQty.set(r.product_id, (returnedQty.get(r.product_id) ?? 0) + r.quantity);
        }
        for (const p of products) {
          // opening folds everything the corpus cannot see (pre-v7 void restocks,
          // legacy hand-edits): derived(stock) will now reproduce this row exactly.
          const opening = reconcileOpeningStock(p.stock_quantity, soldQty.get(p.id) ?? 0, returnedQty.get(p.id) ?? 0);
          await t('localProducts').put({ ...p, opening_stock: opening });
        }

        const deviceId = getDeviceId();
        const paymentsTable = t('localPayments');
        let seq = 0;
        const stamp = (row: SyncRow): SyncRow => {
          seq += 1;
          return { ...row, device_id: deviceId, device_seq: seq };
        };
        for (const c of customers) {
          // Legacy rows have no updated_at; LWW tie-break needs one.
          await t('localCustomers').put({ ...c, updated_at: c.updated_at ?? c.created_at });
        }
        const customersNow = await t('localCustomers').toArray() as Customer[];
        // The walk-in pseudo-customer is a local-only UI placeholder; it must
        // never enter the wire/log path (server FK columns are UUIDs).
        const syncableCustomers = customersNow.filter(c => c.id !== WALK_IN_CUSTOMER_ID);
        const legacyDerived = customerBalancesFromEvents(syncableCustomers, sales, returns.map(r => ({ ...r, status: r.status })));
        for (const c of syncableCustomers) {
          const derived = legacyDerived.get(c.id) ?? 0;
          const diff = c.outstanding_balance - derived;
          if (diff !== 0) {
            // Approval #2 (ADR-002 §9): hand-edits of balance become EVENTS.
            // Legacy seeded balances (e.g. mock opening debts) are not backed
            // by any sale, so they become 'opening' ledger rows — negative
            // amount = "customer took on this debt outside a sale".
            const payment: SyncRow = stamp({
              id: newId(),
              customer_id: c.id,
              amount: -diff,
              method: 'opening',
              note: 'v7 migration: legacy opening balance converted to an event',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              deleted_at: null,
            });
            await paymentsTable.put(payment);
            await t('localOutbox').put(outboxEntry(payment, 'payments'));
            // The event now EXPLAINS the stored balance: recompute from the
            // full corpus yields exactly the row's stored value. The stored
            // balance stays untouched — the snapshot is the truth.
          }
        }

        // ---- deterministic envelope backfill over all pre-v7 rows ----
        const bodyTables: { table: string; rows: object[]; main: string }[] = [
          { table: 'products', rows: await collect('localProducts'), main: 'localProducts' },
          { table: 'customers', rows: syncableCustomers, main: 'localCustomers' },
          { table: 'sales', rows: sales, main: 'localSales' },
          { table: 'returns', rows: returns, main: 'localReturns' },
          { table: 'audit_events', rows: audit, main: 'localAudit' },
        ];
        const todo = bodyTables
          .flatMap(entry => entry.rows.map(row => ({ table: entry.table, row: row as unknown as SyncRow, main: entry.main })))
          .filter(entry => entry.row.device_seq === undefined || entry.row.device_id === undefined);
        todo.sort((a, b) => {
          const ka = String(a.row.created_at ?? a.row.timestamp ?? '');
          const kb = String(b.row.created_at ?? b.row.timestamp ?? '');
          if (ka !== kb) return ka < kb ? -1 : 1;
          return String(a.row.id ?? '') < String(b.row.id ?? '') ? -1 : String(a.row.id ?? '') > String(b.row.id ?? '') ? 1 : 0;
        });
        for (const entry of todo) {
          const stamped = stamp(entry.row);
          await t(entry.main).put(stamped);
          await t('localOutbox').put(outboxEntry(stamped, entry.table));
        }
        await t('localMeta').put({ key: DEVICE_SEQ_KEY, value: seq });
        if (seq > 0) {
          // Fresh device: the sync server mints pushed_seq = 0, so the very
          // first push must carry device_seq 1 — the watermarks are unset.
          await t('localMeta').put({ key: SYNC_PUSH_ACK_KEY, value: 0 });
          await t('localMeta').put({ key: SYNC_PULL_SEQ_KEY, value: 0 });
        }
      });
    // v8: index the M-Pesa confirmation code so a sale can never reuse a code
    // already recorded in the ledger (duplicate payment claim guard).
    this.version(8).stores({
      localSales: 'id, store_id, timestamp, mpesa_reference'
    });
    // v9: purchase orders / goods-in. Tracks supplier deliveries and converts
    // received stock into StockAdjustment events (+delta, reason 'receipt')
    // so derived stock = opening − sales + returns ± adjustments stays exact.
    this.version(9).stores({
      localPurchaseOrders: 'id, supplier_name, status, created_at'
    });
    // v10: shift open/close and Z-report. Tracks cash drawer reconciliation
    // per till per cashier per session.
    this.version(10).stores({
      localShifts: 'id, user_id, status, opened_at'
    });
    // v11: shop settings key/value table (tax rate + business profile) plus
    // the FIFO batch ledger and stocktake records added by Phases 6 and 9.
    this.version(11).stores({
      localProducts: 'id, store_id, category',
      localCustomers: 'id',
      localSales: 'id, store_id, timestamp, mpesa_reference',
      localReturns: 'id, sale_id, status, created_at',
      localAudit: 'id, created_at, table_name, action',
      localPayments: 'id, customer_id, created_at',
      localAdjustments: 'id, product_id, created_at',
      localPurchaseOrders: 'id, supplier_name, status, created_at',
      localShifts: 'id, user_id, status, opened_at',
      localOutbox: 'seq',
      localMeta: 'key',
      localSettings: 'key',
      localStocktakes: 'id, created_at, status',
      localBatches: '++id, product_id, expiry_date, batch_number'
    }).upgrade(async tx => {
      const t = tx.table('localSettings');
      const existing = await t.toArray();
      const have = new Set(existing.map(r => r.key));
      const now = new Date().toISOString();
      const defaults = [
        { key: 'tax_rate', value: JSON.stringify(DEFAULT_TAX_RATE), updated_at: now },
        { key: 'business_name', value: JSON.stringify(DEFAULT_BUSINESS_INFO.name), updated_at: now },
        { key: 'business_address', value: JSON.stringify(DEFAULT_BUSINESS_INFO.address), updated_at: now },
        { key: 'business_phone', value: JSON.stringify(DEFAULT_BUSINESS_INFO.phone), updated_at: now },
        { key: 'business_email', value: JSON.stringify(DEFAULT_BUSINESS_INFO.email), updated_at: now },
      ].filter(r => !have.has(r.key));
      if (defaults.length > 0) await t.bulkPut(defaults);
    });
  }
}

export const db = new OfflineDatabase();

// ======================================================================
// Sync identity, envelopes, and the outbox (ADR-002 §2, §4, §6)
// ======================================================================

const DEVICE_STORAGE_KEY = 'wakulima-device-id';
let deviceMemoryId: string | null = null;

/** Stable per-install device uuid. Sync configuration may REPLACE this with
 *  the server-minted device id (see sync-client); both are stable attribution. */
export function getDeviceId(): string {
  if (deviceMemoryId) return deviceMemoryId;
  let id: string | null = null;
  try {
    id = localStorage.getItem(DEVICE_STORAGE_KEY);
  } catch {
    id = null;
  }
  if (!id) {
    id = (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
      ? newId()
      : `wk-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      localStorage.setItem(DEVICE_STORAGE_KEY, id);
    } catch {
      // Non-persistent contexts still get a per-session identity.
    }
  }
  deviceMemoryId = id;
  return id;
}

/** Adopt the server-minted device id as the local attribution uuid. */
export function setDeviceId(id: string): void {
  deviceMemoryId = id;
  try {
    localStorage.setItem(DEVICE_STORAGE_KEY, id);
  } catch {
    // ignore
  }
}

async function nextMetaValue(key: string): Promise<number> {
  const entry = await db.localMeta.get(key);
  const next = (entry ? entry.value : 0) + 1;
  await db.localMeta.put({ key, value: next });
  return next;
}

/**
 * Ambient-tx-relative runner: when the caller already holds a transaction,
 * Dexie attaches table ops to it (nested same-db same-mode transactions are
 * supported); otherwise we open our own. Callers MUST have every table in
 * their outer transaction listed in `tables`.
 */
async function runAmbient<T>(tables: Parameters<typeof db.transaction>[1], fn: () => Promise<T>): Promise<T> {
  if (Dexie.currentTransaction) return fn();
  return db.transaction('rw', tables as never, fn);
}

export const SYNC_TX_TABLES = [
  db.localProducts, db.localCustomers, db.localSales, db.localReturns,
  db.localPayments, db.localAdjustments, db.localAudit,
  db.localOutbox, db.localMeta,
];

/** Mint the next envelope pair for this device. Caller must be inside a tx
 *  covering localMeta (all our write paths are). */
export async function stampNewEnvelope(): Promise<{ device_id: string; device_seq: number }> {
  const device_seq = await nextMetaValue(DEVICE_SEQ_KEY);
  return { device_id: getDeviceId(), device_seq };
}

/** Pure minter usable inside any ambient transaction. */
export async function stampEnvelope<T extends object>(row: T): Promise<T & { device_id: string; device_seq: number }> {
  const env = await stampNewEnvelope();
  return Object.assign({}, row, env) as T & { device_id: string; device_seq: number };
}

// ---------- wire representation (server column set; freeze at write time) ----------

export function toWireRecord(table: string, input: object | null): Record<string, unknown> | null {
  if (!input) return null;
  // Typed rows (Product, Sale, …) are read column-wise here on purpose: the
  // wire shape is dynamic and per-table, and the switch below is the contract.
  const row = input as unknown as SyncRow;
  switch (table) {
    case 'products':
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.created_at, updated_at: row.updated_at ?? row.created_at,
        deleted_at: row.deleted_at ?? null,
        opening_stock: row.opening_stock ?? 0,
        name: row.name, category: row.category, unit: row.unit,
        selling_price: row.selling_price, cost_price: row.cost_price,
        reorder_level: row.reorder_level, barcode: row.barcode ?? null,
      };
    case 'customers':
      // Local-only placeholder; it must never be sent on the wire.
      if (row.id === WALK_IN_CUSTOMER_ID) return null;
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.created_at, updated_at: row.updated_at ?? row.created_at,
        deleted_at: row.deleted_at ?? null,
        name: row.name, phone: row.phone ?? '', credit_limit: row.credit_limit,
        // outstanding_balance is DERIVED (ADR-002 §3.3) — never a synced column.
        store_id: STORE_ID,
      };
    case 'sales':
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.timestamp, updated_at: row.updated_at ?? row.timestamp,
        deleted_at: row.deleted_at ?? null,
        // The wire contract: sales.customer_id is uuid|null and null means
        // walk-in (server schema). A legacy stored 'walk-in' sentinel is
        // normalised here so it can never be emitted as a non-uuid FK.
        customer_id: row.customer_id === 'walk-in' ? null : (row.customer_id ?? null), total_amount: row.total_amount,
        payment_method: Array.isArray(row.payment_method) ? row.payment_method[0]?.method ?? 'cash' : row.payment_method,
        mpesa_reference: row.mpesa_reference ?? null,
        receipt_number: row.receipt_number ?? 0, status: row.status,
        timestamp: row.timestamp, store_id: row.store_id ?? STORE_ID,
      };
    case 'sale_items':
      return {
        id: row.id, sale_id: row.sale_id, product_id: row.product_id,
        product_name: row.product_name, quantity: row.quantity,
        unit_price: row.unit_price, total_line: row.total_line,
        item_seq: row.item_seq ?? 1,
      };
    case 'returns':
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.created_at, updated_at: row.updated_at ?? row.created_at,
        deleted_at: row.deleted_at ?? null,
        sale_id: row.sale_id, product_id: row.product_id, quantity: row.quantity,
        reason: row.reason ?? '', return_type: row.return_type,
        refund_amount: row.refund_amount, status: row.status,
        notes: row.notes ?? '', completed_at: row.completed_at ?? null,
      };
    case 'payments':
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.created_at, updated_at: row.updated_at ?? row.created_at,
        deleted_at: row.deleted_at ?? null,
        customer_id: row.customer_id, amount: row.amount, method: row.method,
        note: row.note ?? '',
      };
    case 'adjustments':
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.created_at, updated_at: row.updated_at ?? row.created_at,
        deleted_at: row.deleted_at ?? null,
        product_id: row.product_id, delta: row.delta, reason: row.reason,
        note: row.note ?? '',
      };
    case 'audit_events':
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.created_at, updated_at: row.created_at,
        deleted_at: null,
        user_id: row.user_id ?? null, action: row.action, table_name: row.table_name,
        record_id: row.record_id ?? null,
        old_values: row.old_values ?? null, new_values: row.new_values ?? null,
      };
    case 'purchase_orders':
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.created_at, updated_at: row.updated_at ?? row.created_at,
        deleted_at: row.deleted_at ?? null,
        supplier_name: row.supplier_name, status: row.status, total_amount: row.total_amount,
        received_at: row.received_at ?? null,
      };
    case 'shifts':
      return {
        id: row.id, device_seq: row.device_seq,
        created_at: row.created_at, updated_at: row.updated_at ?? row.created_at,
        deleted_at: row.deleted_at ?? null,
        user_id: row.user_id, user_name: row.user_name, opened_at: row.opened_at,
        closed_at: row.closed_at ?? null, opening_float: row.opening_float,
        closing_cash: row.closing_cash, expected_cash: row.expected_cash,
        variance: row.variance, total_sales: row.total_sales,
        total_cash_sales: row.total_cash_sales, total_mpesa_sales: row.total_mpesa_sales,
        total_credit_sales: row.total_credit_sales, total_refunds: row.total_refunds,
        transaction_count: row.transaction_count, status: row.status, notes: row.notes ?? '',
      };
    default:
      return null;
  }
}

export function wireSaleItems(sale: Sale): Record<string, unknown>[] {
  return (sale.items ?? []).map((item, i) => toWireRecord('sale_items', { ...item, item_seq: item.item_seq ?? i + 1 })!);
}

export function outboxEntry(row: object & { device_seq?: number }, table: string): LocalOutboxEntry | null {
  const record = toWireRecord(table, row);
  if (!record) return null;
  const entry: LocalOutboxEntry = { seq: row.device_seq ?? 0, table, record };
  if (table === 'sales') {
    const children = wireSaleItems(row as Sale);
    if (children.length) entry.children = { table: 'sale_items', records: children };
  }
  return entry;
}

/** Append the frozen wire version of a stamped row to the push outbox. */
async function enqueueOutbox(row: object & { device_seq?: number }, table: string): Promise<void> {
  const entry = outboxEntry(row, table);
  if (entry) await db.localOutbox.put(entry);
}

function nowIso(): string {
  return new Date().toISOString();
}

// ---------- mutation notifier (sync-client registers a debounced trigger) ----------

let mutateNotifier: (() => void) | null = null;

export function setMutationNotifier(fn: (() => void) | null): void {
  mutateNotifier = fn;
}

function notifyMutation(): void {
  try {
    mutateNotifier?.();
  } catch {
    // never let sync plumbing break a sale (ADR-002 §1)
  }
}

// ======================================================================
// Generic synced-row creators/updaters (P-class rows the UI mutates)
// ======================================================================

export type SyncedCreateTable = 'products' | 'customers';

/** Insert a brand-new synced row: stamps the envelope, writes to the main
 *  table (ambient-aware so it can run inside a caller transaction), and
 *  queues its wire version. Set `opening_stock` explicitly for products;
 *  otherwise the stock quantity doubles as the opening. */
export async function createSyncedRecord<T extends object>(table: SyncedCreateTable, row: T): Promise<T> {
  if (table === 'products' || table === 'customers') requireRole('admin');
  else requireSignedIn();
  const tables = table === 'products'
    ? [db.localProducts, db.localMeta, db.localOutbox]
    : [db.localCustomers, db.localMeta, db.localOutbox];
  const prepared: T = { ...row };
  const columns = prepared as unknown as SyncRow;
  if (table === 'customers' && columns.id === WALK_IN_CUSTOMER_ID) {
    // Walk-in is local-only: store it, never stamp it, never queue it.
    if (columns.updated_at === undefined) columns.updated_at = nowIso();
    await db.localCustomers.put(prepared as never);
    notifyMutation();
    return prepared;
  }
  if (table === 'products') {
    if (columns.opening_stock === undefined) columns.opening_stock = columns.stock_quantity ?? 0;
  }
  if (table === 'customers' && columns.updated_at === undefined) columns.updated_at = nowIso();
  await runAmbient(tables as never, async () => {
    const stamped = await stampEnvelope(prepared);
    await (table === 'products' ? db.localProducts : db.localCustomers).put(stamped as never);
    await enqueueOutbox(stamped, table);
  });
  notifyMutation();
  return prepared;
}

export type SyncedUpdateTable = 'products' | 'customers';

/** Patch one field set on an existing synced row: bumps updated_at, mints a
 *  NEW device_seq (a version), and queues it. This is the ONLY sanctioned
 *  write path for profile fields — a bare `db.localProducts.update` would
 *  mutate content without moving the counter and the server's upsert guard
 *  would then silently keep the stale version fleet-wide. */
export async function updateSyncedRecord<T extends object = SyncRow>(
  table: SyncedUpdateTable,
  id: string,
  patch: Record<string, unknown>,
): Promise<T | null> {
  if (table === 'products') requireRole('admin');
  else requireSignedIn();
  const main = table === 'products' ? db.localProducts : db.localCustomers;
  const tables = table === 'products'
    ? [db.localProducts, db.localMeta, db.localOutbox]
    : [db.localCustomers, db.localMeta, db.localOutbox];
  const result = await runAmbient(tables as never, async () => {
    const current = await main.get(id);
    if (!current) return null;
    const next = { ...current, ...patch, updated_at: nowIso() };
    if (table === 'customers' && id === WALK_IN_CUSTOMER_ID) {
      await db.localCustomers.put(next as never);
      return next as unknown as T;
    }
    const stamped = await stampEnvelope(next);
    await main.put(stamped as never);
    await enqueueOutbox(stamped, table);
    return stamped as unknown as T;
  });
  if (result) notifyMutation();
  return result;
}

/** Tombstone a synced row (S-class): newest deletion wins, rows are never
 *  purged locally or fleet-side (ADR-002 §3). */
export async function tombstoneSyncedRecord(
  table: 'products' | 'customers',
  id: string,
  note?: string,
): Promise<SyncRow | null> {
  requireRole('admin');
  const updated = await updateSyncedRecord(table, id, { deleted_at: nowIso() });
  if (updated) {
    await runAmbient([db.localAudit, db.localMeta, db.localOutbox] as never, async () => {
      await addAudit(table === 'products' ? 'delete_product' : 'delete_customer', table, id, { deleted_at: updated.deleted_at, note });
    });
  }
  return updated;
}

/** Bulk-insert new products (CSV import), each with its own envelope. */
export async function bulkImportProducts(rows: Product[]): Promise<number> {
  requireRole('admin');
  return db.transaction('rw', [db.localProducts, db.localMeta, db.localOutbox], async () => {
    let added = 0;
    for (const row of rows) {
      await createSyncedRecord('products', { ...row, opening_stock: row.opening_stock ?? row.stock_quantity });
      added += 1;
    }
    return added;
  });
}

// ======================================================================
// Derived state (ADR-002 §3.1/§3.3): stock and credit balances are
// materialized views over the event corpus, recomputed after pulls.
// ======================================================================

export function reconcileOpeningStock(current: number, soldAll: number, returnedCompleted: number): number {
  // current = opening − Σsales(any status) + Σreturns(completed)  →  invert.
  return current + soldAll - returnedCompleted;
}

/** Stock counts EVERY sale (sold units physically left even if later voided —
 *  voids write +delta adjustment events, which is how they reconcile). */
export function computeProductStock(input: { opening_stock: number; sold: number; returned: number; adjusted: number }): number {
  return input.opening_stock - input.sold + input.returned + input.adjusted;
}

/** Balance counts only completed credit sales; completed returns count only
 *  while their parent sale is still completed (the direct path mirrors this:
 *  void subtracts the sale money, and return money cannot double-subtract). */
export function computeCustomerBalance(input: { creditSales: number; creditReturns: number; paymentAmount: number }): number {
  return input.creditSales - input.creditReturns - input.paymentAmount;
}

function customerBalancesFromEvents(
  customers: Customer[],
  sales: Sale[],
  returns: { sale_id: string; product_id?: string; refund_amount: number; status: string; return_type: string }[],
  payments: { customer_id: string; amount: number }[] = [],
): Map<string, number> {
  const creditBySale = new Map<string, { customer_id: string | null; status: string }>();
  for (const s of sales) {
    if (s.payment_method === 'credit') creditBySale.set(s.id, { customer_id: s.customer_id, status: s.status });
  }
  const creditSales = new Map<string, number>();
  for (const s of sales) {
    if (s.payment_method === 'credit' && s.status === 'completed' && s.customer_id) {
      creditSales.set(s.customer_id, (creditSales.get(s.customer_id) ?? 0) + s.total_amount);
    }
  }
  const creditReturns = new Map<string, number>();
  for (const r of returns) {
    if (r.status !== 'completed') continue;
    // Only refund/credit returns reverse a credit debt. An 'exchange' returns
    // goods but hands a replacement, so it must not wipe the customer's balance.
    if (r.return_type !== 'refund' && r.return_type !== 'credit') continue;
    const parent = creditBySale.get(r.sale_id);
    if (parent && parent.status === 'completed' && parent.customer_id) {
      creditReturns.set(parent.customer_id, (creditReturns.get(parent.customer_id) ?? 0) + r.refund_amount);
    }
  }
  const payments_ = new Map<string, number>();
  for (const p of payments) {
    payments_.set(p.customer_id, (payments_.get(p.customer_id) ?? 0) + p.amount);
  }
  const out = new Map<string, number>();
  for (const c of customers) {
    out.set(c.id, computeCustomerBalance({
      creditSales: creditSales.get(c.id) ?? 0,
      creditReturns: creditReturns.get(c.id) ?? 0,
      paymentAmount: payments_.get(c.id) ?? 0,
    }));
  }
  return out;
}

export interface RecomputeResult {
  sold_through: string[];
  /** Customers whose derived balance exceeds their credit limit — reachable
   *  ONLY through merges (each till refuses over-limit sales locally), so the
   *  audit lands where the merge applied (ADR-002 §6). */
  over_limit: string[];
  changed_products: number;
  changed_customers: number;
}

/** Recompute every product's stock and customer's balance from the event
 *  corpus and write the materialized fields back. Called after applying
 *  remote pulls (local paths keep the materialized fields current
 *  incrementally — equivalence is property-tested). */
export async function recomputeDerivedState(): Promise<RecomputeResult> {
  return db.transaction('rw', [db.localProducts, db.localCustomers, db.localSales, db.localReturns, db.localPayments, db.localAdjustments], async () => {
    const products = await db.localProducts.toArray();
    const customers = await db.localCustomers.toArray();
    const sales = await db.localSales.toArray();
    const returns = await db.localReturns.toArray();
    const payments = await db.localPayments.toArray();
    const adjustments = await db.localAdjustments.toArray();

    const soldQty = new Map<string, number>();
    for (const s of sales) for (const item of s.items ?? []) {
      soldQty.set(item.product_id, (soldQty.get(item.product_id) ?? 0) + item.quantity);
    }
    const returnedQty = new Map<string, number>();
    for (const r of returns) {
      if (r.status === 'completed') {
        returnedQty.set(r.product_id, (returnedQty.get(r.product_id) ?? 0) + r.quantity);
      }
    }
    const adjustedQty = new Map<string, number>();
    for (const a of adjustments) {
      adjustedQty.set(a.product_id, (adjustedQty.get(a.product_id) ?? 0) + a.delta);
    }

    let changedProducts = 0;
    const soldThrough: string[] = [];
    for (const p of products) {
      const stock = computeProductStock({
        opening_stock: p.opening_stock ?? p.stock_quantity,
        sold: soldQty.get(p.id) ?? 0,
        returned: returnedQty.get(p.id) ?? 0,
        adjusted: adjustedQty.get(p.id) ?? 0,
      });
      if (stock !== p.stock_quantity) changedProducts += 1;
      if (stock < 0) soldThrough.push(p.id);
      await db.localProducts.put({ ...p, stock_quantity: stock });
    }

    const balances = customerBalancesFromEvents(customers, sales, returns, payments);
    let changedCustomers = 0;
    const overLimit: string[] = [];
    for (const c of customers) {
      const balance = balances.get(c.id) ?? 0;
      if (balance !== c.outstanding_balance) changedCustomers += 1;
      if (balance > c.credit_limit) overLimit.push(c.id);
      await db.localCustomers.put({ ...c, outstanding_balance: balance });
    }
    return { sold_through: soldThrough, over_limit: overLimit, changed_products: changedProducts, changed_customers: changedCustomers };
  });
}

// ======================================================================
// Events: credit payments and stock adjustments (the §3.3/§3.1 writes)
// ======================================================================

export async function createCreditPayment(input: {
  customer_id: string;
  amount: number;
  method?: 'cash' | 'mpesa';
  note?: string;
}): Promise<CreditPayment> {
  // Recording a customer payment moves debt and is an admin-controlled action:
  // cashiers must not wipe balances with unverified cash/mpesa entries.
  requireRole('admin');
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
    throw new Error('Payment amount must be a positive integer of cents');
  }
  return db.transaction('rw', [db.localPayments, db.localCustomers, db.localMeta, db.localAudit, db.localOutbox], async () => {
    const customer = await db.localCustomers.get(input.customer_id);
    if (!customer) throw new Error('Customer not found');

    const payment: CreditPayment = {
      id: newId(),
      customer_id: input.customer_id,
      amount: input.amount,
      method: input.method ?? 'cash',
      note: input.note ?? '',
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    const stamped = await stampEnvelope(payment);
    await db.localPayments.put(stamped);
    await enqueueOutbox(stamped, 'payments');

    // Direct incremental mirror of the event (== derived math, property-tested).
    const balance = customer.outstanding_balance - input.amount;
    await db.localCustomers.put({ ...customer, outstanding_balance: balance });

    await addAudit('record_payment', 'payments', stamped.id, {
      customer_id: input.customer_id, amount: input.amount, method: stamped.method, balance_after: balance,
    });
    notifyMutation();
    return stamped;
  });
}

/**
 * Debt that predates any recorded sale (seeded books, legacy imports, the
 * v7 reconcile) becomes a negative 'opening' payment EVENT — never a silent
 * balance write (ADR-002 §9.2 approval). `balanceDelta` is the debt amount
 * the customer starts with; the stored row's balance field is untouched.
 */
export async function createOpeningBalanceEvent(customerId: string, balanceDelta: number): Promise<CreditPayment | null> {
  requireRole('admin');
  if (!Number.isSafeInteger(balanceDelta) || balanceDelta === 0) return null;
  return runAmbient([db.localPayments, db.localCustomers, db.localMeta, db.localAudit, db.localOutbox] as never, async () => {
    const customer = await db.localCustomers.get(customerId);
    if (!customer) throw new Error('Customer not found');
    const payment: CreditPayment = {
      id: newId(),
      customer_id: customerId,
      amount: -balanceDelta,
      method: 'opening',
      note: 'opening balance event (no backing sale in the event corpus)',
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    const stamped = await stampEnvelope(payment);
    await db.localPayments.put(stamped);
    await enqueueOutbox(stamped, 'payments');
    return stamped;
  });
}

export async function createStockAdjustment(input: {
  product_id: string;
  delta: number;
  reason?: StockAdjustment['reason'];
  note?: string;
}): Promise<StockAdjustment> {
  requireRole('admin');
  if (!Number.isSafeInteger(input.delta) || input.delta === 0) {
    throw new Error('Adjustment delta must be a non-zero integer');
  }
  return db.transaction('rw', [db.localAdjustments, db.localProducts, db.localMeta, db.localAudit, db.localOutbox], async () => {
    const product = await db.localProducts.get(input.product_id);
    if (!product) throw new Error('Product not found');

    const adjustment: StockAdjustment = {
      id: newId(),
      product_id: input.product_id,
      delta: input.delta,
      reason: input.reason ?? 'other',
      note: input.note ?? '',
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    const stamped = await stampEnvelope(adjustment);
    await db.localAdjustments.put(stamped);
    await enqueueOutbox(stamped, 'adjustments');

    await db.localProducts.put({ ...product, stock_quantity: product.stock_quantity + input.delta });

    await addAudit('stock_adjustment', 'adjustments', stamped.id, {
      product_id: input.product_id, delta: input.delta, reason: stamped.reason,
      stock_after: product.stock_quantity + input.delta,
    });
    notifyMutation();
    return stamped;
  });
}

// ======================================================================
// Phase 6: FIFO batch ledger
// ======================================================================
export async function addStockBatch(
  productId: string,
  batchNumber: string,
  expiryDate: string,
  quantity: number,
): Promise<number> {
  requireSignedIn();
  if (!Number.isFinite(quantity) || quantity < 0) throw new Error('Batch quantity must be zero or greater');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) throw new Error('Expiry date must be YYYY-MM-DD');
  const now = new Date().toISOString();
  const batch: StockBatch = {
    product_id: productId,
    batch_number: batchNumber,
    expiry_date: expiryDate,
    quantity,
    created_at: now,
    updated_at: now,
  };
  return db.localBatches.add(batch);
}

/** Point a product's single default batch at the given label/expiry/qty. */
export async function setProductBatch(
  productId: string,
  batchNumber: string,
  expiryDate: string,
  quantity: number,
): Promise<void> {
  requireSignedIn();
  const existing = (await db.localBatches.where('product_id').equals(productId).toArray())
    .sort((a, b) => a.expiry_date.localeCompare(b.expiry_date))[0];
  if (existing) {
    await db.localBatches.update(existing.id!, { batch_number: batchNumber, expiry_date: expiryDate, quantity, updated_at: new Date().toISOString() });
  } else if (quantity > 0) {
    await addStockBatch(productId, batchNumber, expiryDate, quantity);
  }
}

// ======================================================================
// Phase 9: stocktake — count, compare, adjust
// ======================================================================
export async function submitStocktake(
  items: { product_id: string; counted_quantity: number }[],
  note: string,
  userId?: string | null,
): Promise<string> {
  requireSignedIn();
  const now = new Date().toISOString();
  return db.transaction('rw', [db.localStocktakes, db.localAdjustments, db.localProducts, db.localMeta, db.localAudit, db.localOutbox], async () => {
    const stocktakeId = newId();
    const rows: StocktakeItem[] = [];
    for (const item of items) {
      const product = await db.localProducts.get(item.product_id);
      if (!product) throw new Error(`Product ${item.product_id} not found`);
      if (!Number.isFinite(item.counted_quantity) || !Number.isInteger(item.counted_quantity)) {
        throw new Error('Counted quantity must be a whole number');
      }
      const delta = item.counted_quantity - product.stock_quantity;
      rows.push({
        product_id: product.id,
        product_name: product.name,
        system_quantity: product.stock_quantity,
        counted_quantity: item.counted_quantity,
        delta,
      });
      if (delta === 0) continue;
      const adjustment: StockAdjustment = {
        id: newId(),
        product_id: product.id,
        delta,
        reason: 'stocktake',
        note: note ? `stocktake ${stocktakeId}: ${note}` : `stocktake ${stocktakeId}`,
        created_at: now,
        updated_at: now,
      };
      const stamped = await stampEnvelope(adjustment);
      await db.localAdjustments.put(stamped);
      await enqueueOutbox(stamped, 'adjustments');
      await db.localProducts.put({ ...product, stock_quantity: product.stock_quantity + delta });
      await addAudit('stocktake_adjust', 'adjustments', stamped.id, { delta, stocktake_id: stocktakeId }, userId ?? getSessionUserId());
    }
    const take: Stocktake = {
      id: stocktakeId,
      user_id: userId ?? getSessionUserId() ?? '',
      created_at: now,
      status: 'submitted',
      note,
      items: rows,
    };
    await db.localStocktakes.add(await stampEnvelope(take));
    notifyMutation();
    return stocktakeId;
  });
}

// ======================================================================
// Purchase orders / goods-in (stock receiving)
// ======================================================================

/** Create a purchase order (admin only). Items are ordered; stock moves only
 *  when receivePurchaseOrder() is called. */
export async function createPurchaseOrder(input: {
  supplier_name: string;
  items: { product_id: string; product_name: string; quantity: number; cost_price: number }[];
}): Promise<PurchaseOrder> {
  requireRole('admin');
  if (!input.items || input.items.length === 0) throw new Error('Purchase order needs at least one item');
  for (const it of input.items) {
    if (!Number.isSafeInteger(it.quantity) || it.quantity < 1) throw new Error('Invalid quantity');
    if (!Number.isSafeInteger(it.cost_price) || it.cost_price < 0) throw new Error('Invalid cost price');
  }
  return db.transaction('rw', [db.localPurchaseOrders, db.localMeta, db.localAudit, db.localOutbox], async () => {
    const po: PurchaseOrder = {
      id: newId(),
      supplier_name: input.supplier_name.trim(),
      items: input.items.map(it => ({
        id: newId(),
        product_id: it.product_id,
        product_name: it.product_name,
        quantity: it.quantity,
        cost_price: it.cost_price,
        total_line: it.quantity * it.cost_price,
        received_quantity: 0,
        received_at: null,
      })),
      status: 'pending',
      total_amount: input.items.reduce((s, it) => s + it.quantity * it.cost_price, 0),
      created_at: nowIso(),
      received_at: null,
    };
    const stamped = await stampEnvelope(po);
    await db.localPurchaseOrders.put(stamped);
    await enqueueOutbox(stamped, 'purchase_orders');
    await addAudit('create_purchase_order', 'purchase_orders', stamped.id, {
      supplier_name: stamped.supplier_name,
      items: stamped.items.length,
      total_amount: stamped.total_amount,
    });
    notifyMutation();
    return stamped;
  });
}

/** Receive goods against a purchase order (admin only). For each received
 *  item: creates a StockAdjustment (+delta, reason 'receipt'), updates the
 *  product's cost_price and stock_quantity atomically, and marks the PO line
 *  as received. When all lines are received, the PO status flips to 'received'. */
export async function receivePurchaseOrder(input: {
  purchase_order_id: string;
  received: { item_id: string; received_quantity: number }[];
}): Promise<PurchaseOrder> {
  requireRole('admin');
  return db.transaction(
    'rw',
    [db.localPurchaseOrders, db.localAdjustments, db.localProducts, db.localMeta, db.localAudit, db.localOutbox],
    async () => {
      const po = await db.localPurchaseOrders.get(input.purchase_order_id);
      if (!po) throw new Error('Purchase order not found');
      if (po.status === 'received') throw new Error('Purchase order already received');
      if (po.status === 'cancelled') throw new Error('Purchase order is cancelled');

      const now = nowIso();
      const itemsById = new Map(po.items.map(it => [it.id, it]));
      let allReceived = true;

      for (const rec of input.received) {
        if (!Number.isSafeInteger(rec.received_quantity) || rec.received_quantity < 1) {
          throw new Error('Invalid received quantity');
        }
        const item = itemsById.get(rec.item_id);
        if (!item) throw new Error('Purchase order item not found');
        if (item.received_quantity >= item.quantity) {
          throw new Error(`Item ${item.product_name} already fully received`);
        }
        const newlyReceived = Math.min(rec.received_quantity, item.quantity - item.received_quantity);
        const product = await db.localProducts.get(item.product_id);
        if (!product) throw new Error(`Product ${item.product_name} not found`);

        // Stock adjustment event (+delta, reason 'receipt').
        const adjustment: StockAdjustment = {
          id: newId(),
          product_id: item.product_id,
          delta: newlyReceived,
          reason: 'receipt',
          note: `Goods received against PO ${po.id}`,
          created_at: now,
          updated_at: now,
        };
        const stampedAdj = await stampEnvelope(adjustment);
        await db.localAdjustments.put(stampedAdj);
        await enqueueOutbox(stampedAdj, 'adjustments');

        // Update product: stock + cost price.
        await db.localProducts.put({
          ...product,
          stock_quantity: product.stock_quantity + newlyReceived,
          cost_price: item.cost_price, // adopt supplier's cost price
          updated_at: now,
        });

        // Update PO line.
        const receivedQty = item.received_quantity + newlyReceived;
        const updatedItem = {
          ...item,
          received_quantity: receivedQty,
          received_at: receivedQty >= item.quantity ? now : item.received_at,
        };
        const idx = po.items.findIndex(i => i.id === rec.item_id);
        po.items[idx] = updatedItem;
        if (receivedQty < item.quantity) allReceived = false;
      }

      po.status = allReceived ? 'received' : po.status;
      po.received_at = allReceived ? now : po.received_at;
      const stampedPo = await stampEnvelope(po);
      await db.localPurchaseOrders.put(stampedPo);
      await enqueueOutbox(stampedPo, 'purchase_orders');

      await addAudit('receive_purchase_order', 'purchase_orders', stampedPo.id, {
        supplier_name: stampedPo.supplier_name,
        status: stampedPo.status,
        received_lines: input.received.length,
      });
      notifyMutation();
      return stampedPo;
    }
  );
}

export async function cancelPurchaseOrder(purchaseOrderId: string): Promise<void> {
  requireRole('admin');
  return db.transaction('rw', [db.localPurchaseOrders, db.localMeta, db.localAudit, db.localOutbox], async () => {
    const po = await db.localPurchaseOrders.get(purchaseOrderId);
    if (!po) throw new Error('Purchase order not found');
    if (po.status !== 'pending') throw new Error('Only pending purchase orders can be cancelled');
    po.status = 'cancelled';
    const stamped = await stampEnvelope(po);
    await db.localPurchaseOrders.put(stamped);
    await enqueueOutbox(stamped, 'purchase_orders');
    await addAudit('cancel_purchase_order', 'purchase_orders', stamped.id, {
      supplier_name: stamped.supplier_name,
    });
    notifyMutation();
  });
}

// ======================================================================
// Shifts / Z-report / cash drawer reconciliation
// ======================================================================

/** Open a new shift (cashier or admin). Requires no other open shift. */
export async function openShift(input: {
  opening_float: number;
  user_id?: string;
  user_name?: string;
}): Promise<Shift> {
  requireSignedIn();
  const session = getSession();
  const userId = input.user_id ?? session?.id ?? '';
  const userName = input.user_name ?? session?.full_name ?? 'Unknown';
  if (!Number.isSafeInteger(input.opening_float) || input.opening_float < 0) {
    throw new Error('Opening float must be a non-negative integer (cents)');
  }
  // Ensure no other open shift
  const openShifts = await db.localShifts.where('status').equals('open').toArray();
  if (openShifts.length > 0) {
    throw new Error('A shift is already open. Close it before opening a new one.');
  }
  return db.transaction('rw', [db.localShifts, db.localMeta, db.localAudit, db.localOutbox], async () => {
    const shift: Shift = {
      id: newId(),
      user_id: userId,
      user_name: userName,
      opened_at: nowIso(),
      closed_at: null,
      opening_float: input.opening_float,
      closing_cash: null,
      expected_cash: input.opening_float,
      variance: null,
      total_sales: 0,
      total_cash_sales: 0,
      total_mpesa_sales: 0,
      total_credit_sales: 0,
      total_refunds: 0,
      transaction_count: 0,
      status: 'open',
      notes: '',
    };
    const stamped = await stampEnvelope(shift);
    await db.localShifts.put(stamped);
    await enqueueOutbox(stamped, 'shifts');
    await addAudit('open_shift', 'shifts', stamped.id, {
      user_id: stamped.user_id,
      user_name: stamped.user_name,
      opening_float: stamped.opening_float,
    });
    notifyMutation();
    return stamped;
  });
}

/** Close a shift (admin or cashier). Computes expected cash and variance. */
export async function closeShift(input: {
  shift_id: string;
  closing_cash: number;
  notes?: string;
}): Promise<Shift> {
  requireSignedIn();
  if (!Number.isSafeInteger(input.closing_cash) || input.closing_cash < 0) {
    throw new Error('Closing cash must be a non-negative integer (cents)');
  }
  return db.transaction('rw', [db.localShifts, db.localSales, db.localReturns, db.localMeta, db.localAudit, db.localOutbox], async () => {
    const shift = await db.localShifts.get(input.shift_id);
    if (!shift) throw new Error('Shift not found');
    if (shift.status === 'closed') throw new Error('Shift already closed');

    // Compute totals from sales within this shift's time range
    const allSales = await db.localSales.toArray();
    const shiftSales = allSales.filter(s => s.timestamp >= shift.opened_at && (shift.closed_at ? s.timestamp <= shift.closed_at : true));
    const totalSales = shiftSales.reduce((sum, s) => sum + (s.status === 'voided' ? 0 : s.total_amount), 0);
    const totalCashSales = shiftSales.reduce((sum, s) => sum + (s.status === 'voided' || s.payment_method !== 'cash' ? 0 : s.total_amount), 0);
    const totalMpesaSales = shiftSales.reduce((sum, s) => sum + (s.status === 'voided' || s.payment_method !== 'mpesa' ? 0 : s.total_amount), 0);
    const totalCreditSales = shiftSales.reduce((sum, s) => sum + (s.status === 'voided' || s.payment_method !== 'credit' ? 0 : s.total_amount), 0);
    const transactionCount = shiftSales.filter(s => s.status !== 'voided').length;

    // Refunds within shift
    const allReturns = await db.localReturns.toArray();
    const shiftReturns = allReturns.filter(r => r.created_at >= shift.opened_at && r.status === 'completed' && (shift.closed_at ? r.created_at <= shift.closed_at : true));
    const totalRefunds = shiftReturns.reduce((sum, r) => sum + r.refund_amount, 0);

    const expectedCash = shift.opening_float + totalCashSales - totalRefunds;
    const variance = input.closing_cash - expectedCash;

    shift.closed_at = nowIso();
    shift.closing_cash = input.closing_cash;
    shift.expected_cash = expectedCash;
    shift.variance = variance;
    shift.total_sales = totalSales;
    shift.total_cash_sales = totalCashSales;
    shift.total_mpesa_sales = totalMpesaSales;
    shift.total_credit_sales = totalCreditSales;
    shift.total_refunds = totalRefunds;
    shift.transaction_count = transactionCount;
    shift.status = 'closed';
    shift.notes = input.notes ?? '';

    const stamped = await stampEnvelope(shift);
    await db.localShifts.put(stamped);
    await enqueueOutbox(stamped, 'shifts');
    await addAudit('close_shift', 'shifts', stamped.id, {
      user_id: stamped.user_id,
      closing_cash: stamped.closing_cash,
      expected_cash: stamped.expected_cash,
      variance: stamped.variance,
    });
    notifyMutation();
    return stamped;
  });
}

/** Get the currently open shift (if any). */
export async function getActiveShift(): Promise<Shift | null> {
  const open = await db.localShifts.where('status').equals('open').toArray();
  return open.length > 0 ? open[0] : null;
}

/** Get a shift's Z-report summary. */
export async function getShiftSummary(shiftId: string): Promise<Shift | null> {
  return db.localShifts.get(shiftId) ?? null;
}

// ======================================================================
// Seed
// ======================================================================

// No built-in demo catalogue or customer data. Fresh installs begin empty and
// must be populated by the real shop operator or an import flow.
//
// The one row every shop needs from day one is the local-only walk-in
// placeholder: POS defaults to it and the credit gate keys off its id. It is
// never stamped with a sync envelope and never queued for the sync server;
// walk-in sales sync with customer_id = null (ADR-002). Safe to call on every
// boot: it is a no-op once the row exists.
export async function seedLocal(): Promise<void> {
  const existing = await db.localCustomers.get(WALK_IN_CUSTOMER_ID);
  if (existing) return;
  const now = nowIso();
  await db.localCustomers.put({
    id: WALK_IN_CUSTOMER_ID,
    name: 'Walk-in Customer',
    phone: '',
    credit_limit: 0,
    outstanding_balance: 0,
    created_at: now,
    updated_at: now,
  });
}

// Sequential counters (receipt numbers and future cursors). The counter row
// is created on first use; increments happen in their own transaction so a
// rolled-back sale never burns a number's uniqueness guarantee.
export async function nextSeq(key: string): Promise<number> {
  return db.transaction('rw', db.localMeta, async () => {
    const entry = (await db.localMeta.get(key)) ?? { key, value: 0 };
    const next = entry.value + 1;
    await db.localMeta.put({ key, value: next });
    return next;
  });
}

/**
 * Store-wide unique receipt number (ADR-002 §7). Each device owns a block of
 * 1,000,000 numbers (device_no × 1,000,000) allocated by the sync server at
 * registration, so till A and till B can never print the same receipt while
 * both stay fully offline-capable. Before the first contact with the server
 * there is no block and numbering is the legacy per-device counter.
 */
export async function nextReceiptNumber(): Promise<number> {
  const seq = await nextSeq(RECEIPT_SEQ_KEY);
  const base = (await db.localMeta.get(RECEIPT_BASE_KEY))?.value ?? 0;
  return base > 0 ? base + seq : seq;
}

// Atomic local sale: checks stock + credit, decrements, inserts sale. Throws on validation.
export async function processLocalSale(
  storeId: string,
  customerId: string | null,
  paymentMethod: PaymentMethodInput,
  items: { product_id: string; product_name: string; quantity: number; unit_price: number; total_line: number }[],
  totalAmount: number,
  mpesaReference?: string,
  userId?: string | null,
  options?: ProcessSaleOptions
): Promise<string> {
  requireSignedIn();
  return db.transaction('rw', [db.localProducts, db.localCustomers, db.localSales, db.localMeta, db.localAudit, db.localOutbox, db.localBatches], async () => {
    const effectiveMethod: PaymentMethodInput = options?.payments?.length ? options.payments : paymentMethod;
    const isCredit = effectiveMethod === 'credit' ||
      (Array.isArray(effectiveMethod) && effectiveMethod.some(p => p.method === 'credit' && p.amount > 0));
    const subtotal = options
      ? (options.subtotal ?? items.reduce((sum, i) => sum + i.total_line, 0))
      : totalAmount;
    const discountType = options?.discount_type ?? 'none';
    const discountValue = options?.discount_value ?? 0;
    const taxRate = options?.tax_rate ?? 0;
    let discountAmount = 0;
    if (discountType === 'percentage') {
      discountAmount = Math.round((subtotal * Math.max(0, Math.min(100, discountValue))) / 100);
    } else if (discountType === 'fixed') {
      discountAmount = Math.min(subtotal, Math.max(0, Math.round(discountValue)));
    }
    const taxable = Math.max(0, subtotal - discountAmount);
    const taxAmount = Math.round((taxable * Math.max(0, Math.min(100, taxRate))) / 100);
    const total = taxable + taxAmount;

    if (options?.payments) {
      const paid = options.payments.reduce((sum, p) => sum + p.amount, 0);
      if (paid !== total) throw new Error('Payment total does not match the sale total');
    }

    if (isCredit) {
      if (!customerId || customerId === 'walk-in') throw new Error('Credit sales require a registered customer');
      const customer = await db.localCustomers.get(customerId);
      if (!customer) throw new Error('Customer not found');
      const creditDue = Array.isArray(effectiveMethod)
        ? effectiveMethod.filter(p => p.method === 'credit').reduce((sum, p) => sum + p.amount, 0)
        : total;
      if (customer.outstanding_balance + creditDue > customer.credit_limit) {
        throw new Error('Sale exceeds customer credit limit');
      }
    }
    let mpesaRef: string | undefined;
    const mpesaSplits = Array.isArray(effectiveMethod)
      ? effectiveMethod.filter(p => p.method === 'mpesa')
      : effectiveMethod === 'mpesa'
        ? [{ method: 'mpesa' as const, amount: total, reference: mpesaReference }]
        : [];
    if (mpesaSplits.length > 0) {
      if (!Array.isArray(effectiveMethod) && !mpesaReference) {
        throw new Error('M-Pesa reference is required');
      }
      const validatedRefs: string[] = [];
      for (const p of mpesaSplits) {
        const raw = p.reference ?? mpesaReference;
        if (!raw) throw new Error('M-Pesa reference is required');
        const validated = validateMpesaReference(raw);
        validatedRefs.push(validated);
        const duplicate = await db.localSales.where('mpesa_reference').equals(validated).first();
        if (duplicate) {
          const label = duplicate.receipt_number ? `receipt #${duplicate.receipt_number}` : `sale ${duplicate.id}`;
          throw new Error(`M-Pesa code ${validated} has already been used on ${label}`);
        }
      }
      mpesaRef = validatedRefs[0];
    }
    // FIFO: consume the earliest-expiring batch first when batches exist.
    for (const item of items) {
      const product = await db.localProducts.get(item.product_id);
      if (!product) throw new Error(`Product ${item.product_name} not found`);
      if (product.stock_quantity < item.quantity) {
        throw new Error(`Insufficient stock for ${item.product_name}. Available: ${product.stock_quantity}, Requested: ${item.quantity}`);
      }
      const batches = (await db.localBatches.where('product_id').equals(item.product_id).toArray())
        .filter(b => b.quantity > 0)
        .sort((a, b) => a.expiry_date.localeCompare(b.expiry_date) || a.batch_number.localeCompare(b.batch_number));
      if (batches.length === 0) {
        await db.localProducts.update(item.product_id, { stock_quantity: product.stock_quantity - item.quantity });
        continue;
      }
      let remaining = item.quantity;
      for (const batch of batches) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, batch.quantity);
        await db.localBatches.update(batch.id!, { quantity: batch.quantity - take, updated_at: new Date().toISOString() });
        remaining -= take;
      }
      if (remaining > 0) {
        throw new Error(`Insufficient stock for ${item.product_name}`);
      }
      await db.localProducts.update(item.product_id, { stock_quantity: product.stock_quantity - item.quantity });
    }
    if (isCredit && customerId) {
      const customer = (await db.localCustomers.get(customerId))!;
      const creditDue = Array.isArray(effectiveMethod)
        ? effectiveMethod.filter(p => p.method === 'credit').reduce((sum, p) => sum + p.amount, 0)
        : total;
      await db.localCustomers.update(customerId, { outstanding_balance: customer.outstanding_balance + creditDue });
    }
    const saleId = newId();
    const base: Sale = {
      id: saleId,
      // 'walk-in' is a local UI placeholder, not a fleet row; the sync
      // wire (and the server) model walk-in as customer_id null. Store it
      // canonically so local, wire, and server shapes always agree.
      customer_id: customerId === 'walk-in' ? null : customerId,
      total_amount: total,
      subtotal_amount: subtotal,
      discount_type: discountType,
      discount_value: discountValue,
      discount_amount: discountAmount,
      tax_rate: taxRate,
      tax_amount: taxAmount,
      payment_method: effectiveMethod,
      ...(effectiveMethod === 'mpesa' ? { mpesa_reference: mpesaRef } : {}),
      ...(Array.isArray(effectiveMethod) ? { payments: effectiveMethod } : {}),
      receipt_number: await nextReceiptNumber(),
      status: 'completed',
      timestamp: new Date().toISOString(),
      store_id: storeId,
      items: items.map((item, i) => ({ ...item, id: newId(), sale_id: saleId, item_seq: i + 1 }))
    };
    const sale = await stampEnvelope(base);
    await db.localSales.add(sale);
    await enqueueOutbox(sale, 'sales');
    await addAudit('create_sale', 'sales', saleId, { total, subtotal, discount: discountAmount, tax: taxAmount, method: effectiveMethod, items: items.length }, userId);
    notifyMutation();
    return saleId;
  });
}

// ---- Local audit trail ----
export async function addAudit(
  action: string,
  table_name: string,
  record_id?: string | null,
  new_values?: unknown,
  user_id?: string | null,
  old_values?: unknown
): Promise<void> {
  await runAmbient([db.localAudit, db.localMeta, db.localOutbox] as never, async () => {
    const entry: LocalAuditEntry = {
      id: newId(),
      user_id: user_id ?? getSessionUserId(),
      action,
      table_name,
      record_id: record_id ?? null,
      old_values,
      new_values,
      created_at: new Date().toISOString()
    };
    const stamped = await stampEnvelope(entry);
    await db.localAudit.add(stamped);
    await enqueueOutbox(stamped, 'audit_events');
  });
}

function getSessionUserId(): string | null {
  return getSession()?.id ?? null;
}

export async function getAudit(limit = 500): Promise<LocalAuditEntry[]> {
  return db.localAudit.orderBy('created_at').reverse().limit(limit).toArray();
}

// ---- Local returns ----
// A return must reference a product line from the referenced sale; the refund
// amount is always derived from what was actually paid (the sale line price),
// never from the current catalog price, and never more than what is still
// returnable for that line (purchased minus already-returned).
export async function createLocalReturn(input: {
  sale_id: string;
  product_id: string;
  quantity: number;
  reason: string;
  return_type: string;
  notes: string;
  status?: string;
}): Promise<LocalReturn> {
  requireSignedIn();
  return db.transaction('rw', [db.localReturns, db.localSales, db.localMeta, db.localOutbox], async () => {
    const sale = await db.localSales.get(input.sale_id);
    if (!sale) throw new Error('Sale not found');
    if (sale.status === 'voided') {
      throw new Error('Cannot return items from a voided sale');
    }

    const line = sale.items.find(i => i.product_id === input.product_id);
    if (!line) throw new Error('Product was not purchased in this sale');

    const quantity = Math.floor(input.quantity);
    if (!Number.isFinite(input.quantity) || quantity <= 0) {
      throw new Error('Return quantity must be at least 1');
    }

    const priorReturns = await db.localReturns.where('sale_id').equals(input.sale_id).toArray();
    const alreadyReturned = priorReturns
      .filter(r => r.product_id === input.product_id && r.status !== 'rejected')
      .reduce((sum, r) => sum + r.quantity, 0);
    const returnable = line.quantity - alreadyReturned;
    if (quantity > returnable) {
      throw new Error(`Cannot return ${quantity}: only ${returnable} of ${line.quantity} purchased units still returnable`);
    }

    // Money must be refunded at the price the customer actually paid.
    // Integer cents × integer quantity stays exact — no rounding needed.
    const refund_amount = line.unit_price * quantity;

    const base: LocalReturn = {
      sale_id: input.sale_id,
      product_id: input.product_id,
      quantity,
      reason: input.reason,
      return_type: input.return_type,
      refund_amount,
      status: input.status ?? 'pending',
      notes: input.notes,
      id: newId(),
      created_at: new Date().toISOString()
    };
    const entry = await stampEnvelope(base);
    await db.localReturns.add(entry);
    await enqueueOutbox(entry, 'returns');
    notifyMutation();
    return entry;
  });
}

// ---- Sale lifecycle ----
// Voiding is a full reversal inside one transaction: the sale is marked
// 'voided' (kept for the audit trail), the un-restocked net units come back
// as a stock-ADJUSTMENT EVENT (so derived stock across all tills reconciles),
// and the credit balance loses the sale money — UNCLAMPED. Post-§3.3 a
// customer may have already paid into the tab; voiding then leaves the
// balance negative: money the shop owes back. That is exact, and identical
// to the derived recompute (completed sales exclude voided ones).
export async function voidLocalSale(
  saleId: string,
  reason: string,
  userId?: string | null
): Promise<void> {
  requireRole('admin');
  await db.transaction(
    'rw',
    [db.localSales, db.localProducts, db.localCustomers, db.localAudit, db.localReturns, db.localAdjustments, db.localMeta, db.localOutbox],
    async () => {
      const sale = await db.localSales.get(saleId);
      if (!sale) throw new Error('Sale not found');
      if (sale.status === 'voided') throw new Error('Sale has already been voided');

      // Restock: the goods come back — but only the net. Completed returns
      // already put some units back on the shelf, so restocking the full sale
      // quantity would conjure stock from nothing. Net = sale qty − completed
      // return qty (clamped at 0). Each product delta becomes an adjustment
      // EVENT (recompute on any till yields the same stock).
      const completedReturns = await db.localReturns
        .where('sale_id')
        .equals(saleId)
        .toArray();
      const returnedQty = new Map<string, number>();
      for (const r of completedReturns) {
        if (r.status !== 'completed') continue;
        returnedQty.set(
          r.product_id,
          (returnedQty.get(r.product_id) ?? 0) + r.quantity
        );
      }
      for (const item of sale.items) {
        const product = await db.localProducts.get(item.product_id);
        if (!product) throw new Error(`Product ${item.product_name} no longer exists; cannot void`);
        const net = item.quantity - Math.min(returnedQty.get(item.product_id) ?? 0, item.quantity);
        if (net > 0) {
          const adjustment: StockAdjustment = {
            id: newId(),
            product_id: item.product_id,
            delta: net,
            // The server constrains reason to the five stock-move kinds, so a
            // void restock is 'other' and says why in the note.
            reason: 'other',
            note: `void of sale ${saleId}`,
            created_at: nowIso(),
            updated_at: nowIso(),
          };
          const stampedAdj = await stampEnvelope(adjustment);
          await db.localAdjustments.put(stampedAdj);
          await enqueueOutbox(stampedAdj, 'adjustments');
          await db.localProducts.put({
            ...product,
            stock_quantity: product.stock_quantity + net,
          });
        }
      }

      // Credit reversal: subtract only the STILL-UN-REFUNDED sale money,
      // unclamped (see doc comment). Completed returns already returned part
      // of the customer's debt — re-subtracting them here would double-count
      // the refund and diverge from the event-corpus recompute.
      if (sale.payment_method === 'credit' && sale.customer_id) {
        const refundedToCustomer = completedReturns
          .filter(r => r.status === 'completed' && (r.return_type === 'refund' || r.return_type === 'credit'))
          .reduce((sum, r) => sum + r.refund_amount, 0);
        const moneyNet = sale.total_amount - refundedToCustomer;
        if (moneyNet > 0) {
          const customer = await db.localCustomers.get(sale.customer_id);
          if (customer) {
            await db.localCustomers.put({
              ...customer,
              outstanding_balance: customer.outstanding_balance - moneyNet,
            });
          }
        }
      }

      // The void is a NEW VERSION of the sale row (LWW on the server).
      const voided = await stampEnvelope<Sale>({ ...sale, status: 'voided', updated_at: nowIso() });
      await db.localSales.put(voided);
      await enqueueOutbox(voided, 'sales');

      await addAudit('void_sale', 'sales', saleId, { status: 'voided', reason }, userId);
      notifyMutation();
    }
  );
}

export async function updateLocalReturnStatus(id: string, status: string): Promise<void> {
  requireRole('admin');
  await db.transaction(
    'rw',
    [db.localReturns, db.localProducts, db.localSales, db.localCustomers, db.localMeta, db.localOutbox],
    async () => {
      const ret = await db.localReturns.get(id);
      if (!ret) throw new Error('Return not found');
      if (ret.status === 'completed') throw new Error('Return has already been completed');
      if (ret.status === 'rejected') {
        // Rejected is terminal: nothing was restocked or refunded at rejection
        // time (units were freed back), so completing one now would
        // double-apply the reversal.
        throw new Error('Return was rejected and cannot be completed');
      }

      const updated = await stampEnvelope({
        ...ret,
        status,
        ...(status === 'completed' ? { completed_at: nowIso() } : {}),
        updated_at: nowIso(),
      });
      await db.localReturns.put(updated);
      await enqueueOutbox(updated, 'returns');

      // Restock once when a return completes (the goods come back for all types).
      if (status === 'completed') {
        // A voided sale already reversed its stock and credit; completing a
        // return against it would double-restock and double-refund.
        const sale = await db.localSales.get(ret.sale_id);
        if (sale && sale.status === 'voided') {
          throw new Error('Cannot complete a return whose parent sale was voided');
        }
        const product = await db.localProducts.get(ret.product_id);
        if (product) {
          await db.localProducts.put({ ...product, stock_quantity: product.stock_quantity + ret.quantity });
        }

        // Reverse the money: refunds and store credits return value to the
        // customer. Only credit sales carry a balance in the system, so only
        // those are adjusted; cash/mpesa refunds leave the till physically.
        if (ret.return_type === 'refund' || ret.return_type === 'credit') {
          if (sale && sale.payment_method === 'credit' && sale.customer_id) {
            const customer = await db.localCustomers.get(sale.customer_id);
            if (customer) {
              const newBalance = customer.outstanding_balance - ret.refund_amount;
              await db.localCustomers.put({ ...customer, outstanding_balance: newBalance });
            }
          }
        }
      }
      notifyMutation();
    }
  );
}

export async function getLocalReturns(): Promise<LocalReturn[]> {
  return db.localReturns.orderBy('created_at').reverse().toArray();
}

// ---- Legacy-corpus reconciliation (v7 migration wrapper + restore path) ----
// Stamps envelopes onto any row still missing them, derives opening stock,
// converts legacy stored balances that events cannot explain into 'opening'
// credit-payment events, and queues every resulting version for push.
export async function ensureSyncEnvelopes(): Promise<void> {
  await db.transaction('rw', SYNC_TX_TABLES, async () => {
    const products = await db.localProducts.toArray();
    const customers = await db.localCustomers.toArray();
    const sales = await db.localSales.toArray();
    const returns = await db.localReturns.toArray();
    const audit = await db.localAudit.toArray();

    let stampedCount = 0;
    let reconciledCustomers = 0;
    let seq = (await db.localMeta.get(DEVICE_SEQ_KEY))?.value ?? 0;
    const deviceId = getDeviceId();
    const mint = <T extends object>(row: T): T & { device_id: string; device_seq: number } => {
      seq += 1;
      return { ...row, device_id: deviceId, device_seq: seq };
    };

    // 1. opening stock for products that lack it
    const soldQty = new Map<string, number>();
    for (const s of sales) for (const item of s.items ?? []) {
      soldQty.set(item.product_id, (soldQty.get(item.product_id) ?? 0) + item.quantity);
    }
    const returnedQty = new Map<string, number>();
    for (const r of returns) {
      if (r.status === 'completed') returnedQty.set(r.product_id, (returnedQty.get(r.product_id) ?? 0) + r.quantity);
    }
    for (const p of products) {
      if (p.opening_stock === undefined) {
        const opening = reconcileOpeningStock(p.stock_quantity, soldQty.get(p.id) ?? 0, returnedQty.get(p.id) ?? 0);
        await db.localProducts.put({ ...p, opening_stock: opening });
        stampedCount += 1;
      }
    }

    // 0. The walk-in placeholder is local-only: scrub any legacy envelope
    //    fields and drop any stale outbox rows left by older seeds.
    const walkIn = await db.localCustomers.get(WALK_IN_CUSTOMER_ID);
    if (walkIn && (walkIn.device_id !== undefined || walkIn.device_seq !== undefined)) {
      const cleaned: Customer = { ...walkIn };
      delete cleaned.device_id;
      delete cleaned.device_seq;
      await db.localCustomers.put(cleaned);
    }
    const staleWalkIn = await db.localOutbox
      .filter(e => e.table === 'customers' && (e.record as { id?: string }).id === WALK_IN_CUSTOMER_ID)
      .toArray();
    if (staleWalkIn.length > 0) await db.localOutbox.bulkDelete(staleWalkIn.map(e => e.seq));

    // 2. legacy balances → opening payment events (only where events disagree)
    const payments = await db.localPayments.toArray();
    const customersFresh = await db.localCustomers.toArray();
    const syncableCustomers = customersFresh.filter(c => c.id !== WALK_IN_CUSTOMER_ID);
    const derived = customerBalancesFromEvents(syncableCustomers, sales, returns, payments);
    for (const c of syncableCustomers) {
      const expected = derived.get(c.id) ?? 0;
      if (c.outstanding_balance !== expected) {
        const diff = c.outstanding_balance - expected;
        const payment: CreditPayment = {
          id: newId(),
          customer_id: c.id,
          amount: -diff,
          method: 'opening',
          note: 'legacy balance converted to an event (ensureSyncEnvelopes)',
          created_at: nowIso(),
          updated_at: nowIso(),
        };
        const stamped = mint(payment);
        await db.localPayments.put(stamped as never);
        await enqueueOutbox(stamped, 'payments');
        // The snapshot row IS the truth; the event merely explains it, so
        // recomputes after this point reproduce the stored balance exactly.
        reconciledCustomers += 1;
        stampedCount += 1;
      }
    }

    // 3. deterministic envelope backfill for the remaining un-stamped rows
    const merged: { table: string; row: SyncRow; main: Table<unknown, string> }[] = [
      ...(await db.localProducts.toArray()).map(row => ({ table: 'products', row: row as unknown as SyncRow, main: db.localProducts as unknown as Table<unknown, string> })),
      ...(await db.localCustomers.toArray()).filter(row => row.id !== WALK_IN_CUSTOMER_ID).map(row => ({ table: 'customers', row: row as unknown as SyncRow, main: db.localCustomers as unknown as Table<unknown, string> })),
      ...sales.map(row => ({ table: 'sales', row: row as unknown as SyncRow, main: db.localSales as unknown as Table<unknown, string> })),
      ...returns.map(row => ({ table: 'returns', row: row as unknown as SyncRow, main: db.localReturns as unknown as Table<unknown, string> })),
      ...audit.map(row => ({ table: 'audit_events', row: row as unknown as SyncRow, main: db.localAudit as unknown as Table<unknown, string> })),
    ];
    const pending = merged.filter(entry => entry.row.device_seq === undefined || entry.row.device_id === undefined);
    // Wait: sales/returns/audit/rows may have been re-read after step 2 — the
    // re-reads keep freshness; sorting is by (created_at, id) — deterministic
    // regardless of reordering across processes.
    void products;
    void customers;
    pending.sort((a, b) => {
      const ka = String(a.row.created_at ?? a.row.timestamp ?? '');
      const kb = String(b.row.created_at ?? b.row.timestamp ?? '');
      if (ka !== kb) return ka < kb ? -1 : 1;
      return String(a.row.id ?? '') < String(b.row.id ?? '') ? -1 : String(a.row.id ?? '') > String(b.row.id ?? '') ? 1 : 0;
    });
    for (const entry of pending) {
      const stamped = mint(entry.row);
      await entry.main.put(stamped);
      await enqueueOutbox(stamped, entry.table);
      stampedCount += 1;
    }

    await db.localMeta.put({ key: DEVICE_SEQ_KEY, value: seq });
    const pushAck = (await db.localMeta.get(SYNC_PUSH_ACK_KEY))?.value ?? 0;
    const pullSeq = (await db.localMeta.get(SYNC_PULL_SEQ_KEY))?.value ?? 0;
    if (typeof pushAck !== 'number') await db.localMeta.put({ key: SYNC_PUSH_ACK_KEY, value: 0 });
    if (typeof pullSeq !== 'number') await db.localMeta.put({ key: SYNC_PULL_SEQ_KEY, value: 0 });

    if (stampedCount > 0 || reconciledCustomers > 0) {
      const note: LocalAuditEntry = {
        id: newId(),
        user_id: null,
        action: 'sync_envelope_migration',
        table_name: 'localMeta',
        record_id: null,
        new_values: { stamped: stampedCount, reconciled_customers: reconciledCustomers, seq_after: seq },
        created_at: nowIso(),
      };
      const stampedNote = mint(note);
      await db.localAudit.add(stampedNote as never);
      await enqueueOutbox(stampedNote, 'audit_events');
    }
  });
}

// ---- Network status (browser events only; there is no server to sync to) ----
export class OfflineManager {
  private static instance: OfflineManager;
  private isOnline: boolean = typeof navigator !== 'undefined' ? navigator.onLine : true;
  private listeners: ((isOnline: boolean) => void)[] = [];

  static getInstance(): OfflineManager {
    if (!OfflineManager.instance) {
      OfflineManager.instance = new OfflineManager();
    }
    return OfflineManager.instance;
  }

  constructor() {
    window.addEventListener('online', () => this.setOnlineStatus(true));
    window.addEventListener('offline', () => this.setOnlineStatus(false));
  }

  private setOnlineStatus(status: boolean) {
    this.isOnline = status;
    this.listeners.forEach(listener => listener(status));
  }

  getOnlineStatus(): boolean {
    return this.isOnline;
  }

  addStatusListener(listener: (isOnline: boolean) => void) {
    this.listeners.push(listener);
  }

  removeStatusListener(listener: (isOnline: boolean) => void) {
    this.listeners = this.listeners.filter(l => l !== listener);
  }
}

export const offlineManager = OfflineManager.getInstance();
