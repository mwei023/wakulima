import {
  db,
  SYNC_PUSH_ACK_KEY,
  SYNC_PULL_SEQ_KEY,
  RECEIPT_BASE_KEY,
  setMutationNotifier,
  recomputeDerivedState,
  addAudit,
  stampNewEnvelope,
  type LocalOutboxEntry,
} from './db';
import { STORE_ID } from '@/lib/backend';
import { requireRole } from '@/lib/auth';
import type { Product, Customer, Sale, CreditPayment, StockAdjustment } from '@/types';
import type { LocalReturn, LocalAuditEntry } from './db';

/** Rows in transit between IndexedDB and the sync wire; the server validates the column set. */
type SyncRow = Record<string, unknown>;

// ======================================================================
// Wire column narrowers. The server is trusted for the column SET but a row is
// still untyped JSON here: these coerce per column so a malformed value can
// never land in a typed IndexedDB row as `undefined`.
// ======================================================================

function asText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function asOptionalText(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  return asText(value);
}

function asNullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return asText(value);
}

function asOptionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  return asNumber(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

const PAYMENT_METHODS = ['cash', 'mpesa', 'opening'] as const;
const ADJUSTMENT_REASONS = ['stocktake', 'damage', 'loss', 'found', 'other'] as const;

/**
 * Till-side sync client (ADR-002 §4). The Dexie DB remains the sole source of
 * truth; this loop converges it with the fleet. Errors are NEVER thrown into
 * the sale path — every caller catches, logs, and the next trigger retries.
 *
 * The server owns device identity (tokens mint once) and stamps pushed rows
 * with its own device uuid; our local rows carry it from pulled records.
 */

const SYNC_URL_KEY = 'wakulima-sync-url';
const SYNC_TOKEN_KEY = 'wakulima-sync-token';

export interface SyncConfig {
  url: string;
  token: string;
}

export function getSyncConfig(): SyncConfig | null {
  try {
    const url = localStorage.getItem(SYNC_URL_KEY);
    const token = localStorage.getItem(SYNC_TOKEN_KEY);
    if (url && token) return { url, token };
  } catch {
    // storage unavailable — sync stays disabled
  }
  return null;
}

export function configureSync(url: string, token: string): void {
  requireRole('admin');
  localStorage.setItem(SYNC_URL_KEY, url.trim());
  localStorage.setItem(SYNC_TOKEN_KEY, token.trim());
}

export function clearSyncConfig(): void {
  requireRole('admin');
  localStorage.removeItem(SYNC_URL_KEY);
  localStorage.removeItem(SYNC_TOKEN_KEY);
}

/**
 * Recovery only: store the freshly paired device config before any user
 * exists on this device. Never call from normal UI — use configureSync there.
 */
export function setSyncConfigForDevice(url: string, token: string): void {
  localStorage.setItem(SYNC_URL_KEY, url.trim().replace(/\/+$/, ''));
  localStorage.setItem(SYNC_TOKEN_KEY, token.trim());
}

export type SyncState = 'unconfigured' | 'idle' | 'syncing' | 'ok' | 'error';

export interface SyncStatus {
  state: SyncState;
  lastSyncAt: string | null;
  lastError: string | null;
  lastAckedSeq: number;
  lastPullSeq: number;
  /** Rows the server permanently refused and the outbox dropped (visible!). */
  deadLettered: number;
}

let status: SyncStatus = { state: 'unconfigured', lastSyncAt: null, lastError: null, lastAckedSeq: 0, lastPullSeq: 0, deadLettered: 0 };
const statusListeners = new Set<() => void>();

function setStatus(patch: Partial<SyncStatus>): void {
  status = { ...status, ...patch };
  statusListeners.forEach(l => l());
}

export function getSyncStatus(): SyncStatus {
  return status;
}

export function subscribeSyncStatus(fn: () => void): () => void {
  statusListeners.add(fn);
  void refreshWatermarks();
  return () => {
    statusListeners.delete(fn);
  };
}

async function refreshWatermarks(): Promise<void> {
  try {
    const ack = (await db.localMeta.get(SYNC_PUSH_ACK_KEY))?.value ?? 0;
    const pull = (await db.localMeta.get(SYNC_PULL_SEQ_KEY))?.value ?? 0;
    setStatus({ lastAckedSeq: ack, lastPullSeq: pull, deadLettered: readDeadLetter().length, state: getSyncConfig() ? status.state : 'unconfigured' });
  } catch {
    // ignore
  }
}

// ======================================================================
// Quarantine (dead letter): a row the SERVER permanently refuses must not
// wedge every later sale behind it. Dropping it leaves a hole in this
// device's sequence, so the hole is reported to the server as an explicit
// gap — the server records it in sync_gaps and advances the ack past it.
// ======================================================================

const DEAD_LETTER_KEY = 'wakulima-sync-dead-letter';
const SYNC_GAP_KEY = 'wakulima-sync-pending-gaps';
const MAX_DEAD_LETTERS = 100;

export interface DeadLetterEntry {
  seq: number;
  table: string;
  record_id: string | null;
  error: string;
  code?: string;
  at: string;
  /** Frozen wire row so it can be retried after the cause is fixed. */
  record?: SyncRow;
  children?: { table: string; records: SyncRow[] };
}

interface PendingGap {
  device_seq: number;
  table: string;
  record_id: string | null;
  reason: string;
}

function readDeadLetter(): DeadLetterEntry[] {
  try {
    const raw = localStorage.getItem(DEAD_LETTER_KEY);
    const parsed = raw ? (JSON.parse(raw) as DeadLetterEntry[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function readGaps(): PendingGap[] {
  try {
    const raw = localStorage.getItem(SYNC_GAP_KEY);
    const parsed = raw ? (JSON.parse(raw) as PendingGap[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeGaps(gaps: PendingGap[]): void {
  localStorage.setItem(SYNC_GAP_KEY, JSON.stringify(gaps.slice(-MAX_DEAD_LETTERS)));
}

/** Rows the server refused permanently; surfaced in Settings, never silent. */
export function getDeadLettered(): DeadLetterEntry[] {
  return readDeadLetter();
}

export function clearDeadLettered(): void {
  localStorage.removeItem(DEAD_LETTER_KEY);
  setStatus({ deadLettered: 0 });
}

/** Re-queue a quarantined row with a fresh envelope so the server can accept
 *  it once the cause (clock skew, bad value) is fixed. */
export async function retryDeadLetter(seq: number): Promise<boolean> {
  const entry = readDeadLetter().find(e => e.seq === seq);
  if (!entry?.record) return false;
  const env = await stampNewEnvelope();
  const row: LocalOutboxEntry = {
    seq: env.device_seq,
    table: entry.table,
    record: { ...entry.record, device_seq: env.device_seq },
  };
  if (entry.children) {
    row.children = {
      table: entry.children.table,
      records: entry.children.records.map(c => ({ ...c, device_seq: env.device_seq })),
    };
  }
  await db.localOutbox.put(row);
  const remaining = readDeadLetter().filter(e => e.seq !== seq);
  localStorage.setItem(DEAD_LETTER_KEY, JSON.stringify(remaining));
  writeGaps(readGaps().filter(g => g.device_seq !== seq));
  setStatus({ deadLettered: remaining.length });
  return true;
}

export async function retryAllDeadLetters(): Promise<number> {
  let retried = 0;
  for (const entry of [...readDeadLetter()]) {
    if (await retryDeadLetter(entry.seq)) retried += 1;
  }
  return retried;
}

function quarantine(
  seq: number,
  table: string,
  recordId: string | null,
  error: string,
  code?: string,
  record?: SyncRow,
  children?: { table: string; records: SyncRow[] },
): void {
  const entry: DeadLetterEntry = { seq, table, record_id: recordId, error, code, at: new Date().toISOString(), record, children };
  const all = [...readDeadLetter(), entry].slice(-MAX_DEAD_LETTERS);
  localStorage.setItem(DEAD_LETTER_KEY, JSON.stringify(all));
  writeGaps([...readGaps(), { device_seq: seq, table, record_id: recordId, reason: error.slice(0, 500) }]);
  setStatus({ deadLettered: all.length });
}

/** Cache the server-allocated receipt block (device_no × 1,000,000). */
async function cacheReceiptBase(base: unknown): Promise<void> {
  const n = Number(base);
  if (!Number.isSafeInteger(n) || n <= 0) return;
  const existing = (await db.localMeta.get(RECEIPT_BASE_KEY))?.value ?? 0;
  if (existing !== n) await db.localMeta.put({ key: RECEIPT_BASE_KEY, value: n });
}

/** Recovery only: adopt this device's own receipt block from the pairing reply. */
export async function setDeviceReceiptBase(base: unknown): Promise<void> {
  await cacheReceiptBase(base);
}

// ======================================================================
// Wire → local row maps (server columns ⇢ client rows)
// ======================================================================

function mapProduct(rec: SyncRow, existing?: Product): Product {
  return {
    id: asText(rec.id),
    name: asText(rec.name),
    category: asText(rec.category),
    unit: asText(rec.unit),
    selling_price: asNumber(rec.selling_price),
    cost_price: asNumber(rec.cost_price),
    // derived: incoming rows never carry stock; new products start at opening.
    stock_quantity: existing?.stock_quantity ?? asNumber(rec.opening_stock),
    reorder_level: asNumber(rec.reorder_level),
    barcode: asOptionalText(rec.barcode),
    store_id: asText(rec.store_id, STORE_ID),
    created_at: asText(rec.created_at),
    updated_at: asText(rec.updated_at, asText(rec.created_at)),
    opening_stock: asNumber(rec.opening_stock),
    device_id: asOptionalText(rec.device_id),
    device_seq: asOptionalNumber(rec.device_seq),
    deleted_at: asNullableText(rec.deleted_at),
  };
}

function mapCustomer(rec: SyncRow, existing?: Customer): Customer {
  return {
    id: asText(rec.id),
    name: asText(rec.name),
    phone: asText(rec.phone),
    credit_limit: asNumber(rec.credit_limit),
    // derived: recompute fills it after the batch; start conservatively at 0.
    outstanding_balance: existing?.outstanding_balance ?? 0,
    created_at: asText(rec.created_at),
    updated_at: asText(rec.updated_at, asText(rec.created_at)),
    device_id: asOptionalText(rec.device_id),
    device_seq: asOptionalNumber(rec.device_seq),
    deleted_at: asNullableText(rec.deleted_at),
  };
}

function mapSale(rec: SyncRow, existing?: Sale): Sale {
  const paymentMethod = oneOf(rec.payment_method, ['cash', 'mpesa', 'credit'] as const, 'cash');
  const payments = Array.isArray(rec.payments)
    ? rec.payments.map((p: SyncRow) => ({
        method: oneOf(p.method, ['cash', 'mpesa', 'credit'] as const, 'cash'),
        amount: asNumber(p.amount),
        reference: asOptionalText(p.reference),
      }))
    : undefined;
  return {
    id: asText(rec.id),
    customer_id: asNullableText(rec.customer_id),
    total_amount: asNumber(rec.total_amount),
    payment_method: payments && payments.length > 0 ? payments : paymentMethod,
    payments,
    subtotal_amount: asOptionalNumber(rec.subtotal_amount),
    discount_type: oneOf(rec.discount_type, ['none', 'percentage', 'fixed'] as const, 'none'),
    discount_value: asOptionalNumber(rec.discount_value),
    discount_amount: asOptionalNumber(rec.discount_amount),
    tax_rate: asOptionalNumber(rec.tax_rate),
    tax_amount: asOptionalNumber(rec.tax_amount),
    mpesa_reference: asOptionalText(rec.mpesa_reference),
    receipt_number: asOptionalNumber(rec.receipt_number),
    status: rec.status === 'voided' ? 'voided' : 'completed',
    timestamp: asText(rec.timestamp, asText(rec.created_at)),
    store_id: asText(rec.store_id, STORE_ID),
    items: existing?.items ?? [],
    updated_at: asOptionalText(rec.updated_at),
    device_id: asOptionalText(rec.device_id),
    device_seq: asOptionalNumber(rec.device_seq),
    deleted_at: asNullableText(rec.deleted_at),
  };
}

function mapSaleItem(rec: SyncRow): Sale['items'][number] {
  return {
    id: asText(rec.id),
    sale_id: asText(rec.sale_id),
    product_id: asText(rec.product_id),
    product_name: asText(rec.product_name),
    quantity: asNumber(rec.quantity),
    unit_price: asNumber(rec.unit_price),
    total_line: asNumber(rec.total_line),
    item_seq: asNumber(rec.item_seq, 1),
  };
}

function mapReturn(rec: SyncRow): LocalReturn {
  return {
    id: asText(rec.id),
    sale_id: asText(rec.sale_id),
    product_id: asText(rec.product_id),
    quantity: asNumber(rec.quantity),
    reason: asText(rec.reason),
    return_type: asText(rec.return_type),
    refund_amount: asNumber(rec.refund_amount),
    status: asText(rec.status),
    notes: asText(rec.notes),
    created_at: asText(rec.created_at),
    completed_at: asNullableText(rec.completed_at),
    updated_at: asOptionalText(rec.updated_at),
    device_id: asOptionalText(rec.device_id),
    device_seq: asOptionalNumber(rec.device_seq),
    deleted_at: asNullableText(rec.deleted_at),
  };
}

function mapPayment(rec: SyncRow): CreditPayment {
  return {
    id: asText(rec.id),
    customer_id: asText(rec.customer_id),
    amount: asNumber(rec.amount),
    method: oneOf(rec.method, PAYMENT_METHODS, 'cash'),
    note: asText(rec.note),
    created_at: asText(rec.created_at),
    updated_at: asOptionalText(rec.updated_at),
    device_id: asOptionalText(rec.device_id),
    device_seq: asOptionalNumber(rec.device_seq),
    deleted_at: asNullableText(rec.deleted_at),
  };
}

function mapAdjustment(rec: SyncRow): StockAdjustment {
  return {
    id: asText(rec.id),
    product_id: asText(rec.product_id),
    delta: asNumber(rec.delta),
    reason: oneOf(rec.reason, ADJUSTMENT_REASONS, 'other'),
    note: asText(rec.note),
    created_at: asText(rec.created_at),
    updated_at: asOptionalText(rec.updated_at),
    device_id: asOptionalText(rec.device_id),
    device_seq: asOptionalNumber(rec.device_seq),
    deleted_at: asNullableText(rec.deleted_at),
  };
}

function mapAudit(rec: SyncRow): LocalAuditEntry {
  return {
    id: asText(rec.id),
    user_id: asNullableText(rec.user_id),
    action: asText(rec.action),
    table_name: asText(rec.table_name),
    record_id: asNullableText(rec.record_id),
    old_values: rec.old_values ?? undefined,
    new_values: rec.new_values ?? undefined,
    created_at: asText(rec.created_at),
    device_id: asOptionalText(rec.device_id),
    device_seq: asOptionalNumber(rec.device_seq),
  };
}

// ======================================================================
// LWW helpers (ADR-002 §3): newest (updated_at, device_id) wins.
// ======================================================================

function stampOf(row: object): [string, string] {
  const columns = row as Record<string, unknown>;
  return [String(columns.updated_at ?? columns.created_at ?? columns.timestamp ?? ''), String(columns.device_id ?? '')];
}

/** True when wire `rec` beats the local `row` under LWW. */
function isNewer(rec: SyncRow, row: object): boolean {
  const [rAt, rDev] = stampOf(rec);
  const [lAt, lDev] = stampOf(row);
  if (rAt !== lAt) return rAt > lAt;
  return rDev > lDev;
}

// ======================================================================
// Pull: apply foreign rows, advance the watermark, flag sold-through
// ======================================================================

export interface SyncEvent {
  seq: number;
  table: string;
  record: SyncRow;
}

async function applyProfile(
  table: 'products' | 'customers',
  rec: SyncRow,
): Promise<void> {
  const id = asText(rec.id);
  const main = table === 'products' ? db.localProducts : db.localCustomers;
  const local = (await main.get(id)) as Product | Customer | undefined;
  if (local) {
    if (!isNewer(rec, local)) return;
    // An edit losing to a tombstone stays suppressed (ADR §6) and is logged.
    if ((local as { deleted_at?: string | null }).deleted_at && !rec.deleted_at) {
      await addAudit('sync_tombstone_suppressed', table, id, {
        from_device: asOptionalText(rec.device_id), received_at: new Date().toISOString(),
      });
      return;
    }
    const mapped: Product | Customer = table === 'products'
      ? mapProduct(rec, local as Product)
      : mapCustomer(rec, local as Customer);
    await main.put(mapped as never);
    await addAudit('sync_lww_override', table, id, {
      by_device_id: asOptionalText(rec.device_id), received_at: asOptionalText(rec.updated_at ?? rec.created_at),
    }, null, { name: (local as { name?: string }).name });
    return;
  }
  const mapped: Product | Customer = table === 'products' ? mapProduct(rec) : mapCustomer(rec);
  await main.put(mapped as never);
}

async function applySaleVersion(rec: SyncRow): Promise<void> {
  const id = asText(rec.id);
  const local = await db.localSales.get(id);
  if (local && !isNewer(rec, local)) return; // our newer void/edit stands
  const mapped = mapSale(rec, local ?? undefined);
  await db.localSales.put(mapped);
  if (rec.deleted_at) {
    await addAudit('sync_sale_tombstone', 'sales', id, { by_device_id: asOptionalText(rec.device_id) });
  }
}

async function applySaleItem(rec: SyncRow): Promise<void> {
  const id = asText(rec.id);
  const sale = await db.localSales.get(asText(rec.sale_id));
  if (!sale) return; // the sale version necessarily precedes its items in log order
  if (sale.items.some(i => i.id === id)) return; // idempotent replay
  await db.localSales.put({ ...sale, items: [...sale.items, mapSaleItem(rec)] });
}

async function applyReturnVersion(rec: SyncRow): Promise<void> {
  const id = asText(rec.id);
  const local = await db.localReturns.get(id);
  if (local && !isNewer(rec, local)) return;
  await db.localReturns.put(mapReturn(rec));
}

async function applyAdditive(
  table: 'payments' | 'adjustments' | 'audit_events',
  rec: SyncRow,
): Promise<void> {
  const id = asText(rec.id);
  switch (table) {
    case 'payments': {
      if (await db.localPayments.get(id)) return;
      await db.localPayments.put(mapPayment(rec));
      return;
    }
    case 'adjustments': {
      if (await db.localAdjustments.get(id)) return;
      await db.localAdjustments.put(mapAdjustment(rec));
      return;
    }
    case 'audit_events': {
      if (await db.localAudit.get(id)) return;
      await db.localAudit.put(mapAudit(rec));
      return;
    }
  }
}

export async function applyPullPage(events: SyncEvent[], watermarkBefore: number, sinceNext: number): Promise<void> {
  await db.transaction(
    'rw',
    // localOutbox joins because the override/suppression/sold-through audit
    // entries this apply produces are themselves synced rows.
    [db.localProducts, db.localCustomers, db.localSales, db.localReturns, db.localPayments, db.localAdjustments, db.localAudit, db.localOutbox, db.localMeta],
    async () => {
      for (const ev of events) {
        if (ev.seq <= watermarkBefore) continue; // replay guard
        const rec = ev.record;
        switch (ev.table) {
          case 'products': await applyProfile('products', rec); break;
          case 'customers': await applyProfile('customers', rec); break;
          case 'sales': await applySaleVersion(rec); break;
          case 'sale_items': await applySaleItem(rec); break;
          case 'returns': await applyReturnVersion(rec); break;
          case 'payments': await applyAdditive('payments', rec); break;
          case 'adjustments': await applyAdditive('adjustments', rec); break;
          case 'audit_events': await applyAdditive('audit_events', rec); break;
          default: break; // unknown table: log and keep the watermark moving
        }
      }
      // Recompute stock/balance over the merged event corpus — this is where
      // another till's sales/adjustments/payments actually move our numbers.
      const { sold_through, over_limit } = await recomputeDerivedState();
      for (const productId of sold_through) {
        const already = (await db.localAudit.where('action').equals('stock_sold_through').toArray())
          .some(a => a.record_id === productId);
        if (already) continue;
        await addAudit('stock_sold_through', 'products', productId, {
          at: new Date().toISOString(), note: 'computed stock below zero; physical count → adjustment event required (ADR-002 §3.2)',
        });
      }
      // Credit over-commit is reachable ONLY via merges (each till refuses
      // over-limit sales locally, ADR-002 §6) — flag it where it materializes.
      for (const customerId of over_limit) {
        const already = (await db.localAudit.where('action').equals('credit_over_committed').toArray())
          .some(a => a.record_id === customerId);
        if (already) continue;
        await addAudit('credit_over_committed', 'customers', customerId, {
          at: new Date().toISOString(), note: 'merged balance exceeds credit limit; collect the debt (ADR-002 §6)',
        });
      }
      // The watermark advances ONLY after every apply in this transaction.
      await db.localMeta.put({ key: SYNC_PULL_SEQ_KEY, value: sinceNext });
    },
  );
}

export async function pullOnce(): Promise<number> {
  const cfg = getSyncConfig();
  if (!cfg) throw new Error('sync not configured');
  const base = cfg.url.replace(/\/+$/, '');
  let watermark = (await db.localMeta.get(SYNC_PULL_SEQ_KEY))?.value ?? 0;
  let pulled = 0;
  for (;;) {
    const res = await fetch(`${base}/sync/pull?since=${watermark}`, { headers: { 'x-device-token': cfg.token } });
    if (res.status === 401) throw new Error('sync pull rejected: bad device token');
    if (!res.ok) throw new Error(`sync pull failed (${res.status})`);
    const data = (await res.json()) as {
      events: SyncEvent[];
      since_next: number;
      drained: boolean;
      receipt_base?: number;
    };
    await cacheReceiptBase(data.receipt_base);
    const events = data.events ?? [];
    if (events.length === 0) break;
    await applyPullPage(events, watermark, data.since_next);
    watermark = data.since_next;
    pulled += events.length;
    if (data.drained) break;
  }
  setStatus({ lastPullSeq: watermark });
  await refreshWatermarks();
  return pulled;
}

// ======================================================================
// Push: drain the outbox in device_seq order; heal a stale ack from 409s
// ======================================================================

interface PushError {
  error?: string;
  code?: string;
  table?: string;
  record_id?: string | null;
}

export async function pushOnce(): Promise<number> {
  const cfg = getSyncConfig();
  if (!cfg) throw new Error('sync not configured');
  const base = cfg.url.replace(/\/+$/, '');
  let ack = (await db.localMeta.get(SYNC_PUSH_ACK_KEY))?.value ?? 0;
  let pushed = 0;

  // A stale local ack (crash between server commit and local save, or a
  // restored meta) is healed from the server message:
  //   "Device sequence gap: got <got>, expected <expected>" → ack = expected-1.
  // A permanent 4xx (malformed row, clock skew, constraint) quarantines the
  // offending row and reports the hole as a gap, so the rest of the till's
  // sales are never blocked behind it.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const pending = await db.localOutbox.where('seq').above(ack).sortBy('seq');
    const gaps = readGaps().filter(g => g.device_seq > ack);
    if (pending.length === 0 && gaps.length === 0) return pushed;

    const records: Record<string, Record<string, unknown>[]> = {};
    for (const entry of pending) {
      (records[entry.table] ??= []).push(entry.record);
      if (entry.children) (records[entry.children.table] ??= []).push(...entry.children.records);
    }
    const res = await fetch(`${base}/sync/push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-device-token': cfg.token },
      body: JSON.stringify({ records, gaps }),
    });

    if (res.status === 401) throw new Error('sync push rejected: bad device token');

    if (res.status === 409) {
      const body = (await res.json().catch(() => null)) as PushError | null;
      const match = /expected (\d+)/.exec(body?.error ?? '');
      if (match) {
        // Server has rows we no longer hold — trust ITS ack and remove the
        // replayed set. Never renumbers: the server watermark stays mono.
        ack = Number(match[1]) - 1;
        await db.localMeta.put({ key: SYNC_PUSH_ACK_KEY, value: ack });
        continue; // retry with the corrected window
      }
      throw new Error(`sync push rejected: ${body?.error ?? 'sequence gap'}`);
    }

    if (res.status === 400 || res.status === 422) {
      const body = (await res.json().catch(() => null)) as PushError | null;
      const message = body?.error ?? `rejected (${res.status})`;
      const code = body?.code;
      const targetId = body?.record_id ?? null;
      const parent = targetId ? pending.find(e => String(e.record.id) === targetId) : undefined;
      const childParent = targetId
        ? pending.find(e => e.children?.records.some(c => String(c.id) === targetId))
        : undefined;

      if (parent) {
        await db.localOutbox.delete(parent.seq);
        quarantine(parent.seq, parent.table, targetId, message, code, parent.record, parent.children);
        continue;
      }
      if (childParent && childParent.children) {
        const kept = childParent.children.records.filter(c => String(c.id) !== targetId);
        const failed = childParent.children.records.find(c => String(c.id) === targetId);
        await db.localOutbox.put({ ...childParent, children: { ...childParent.children, records: kept } });
        quarantine(childParent.seq, childParent.children.table, targetId, message, code, failed, { table: childParent.children.table, records: [failed!] });
        continue;
      }
      // Nothing identifiable (unknown table, bad envelope): drop the oldest
      // queued row so the queue can never wedge permanently, and record it.
      const head = pending[0];
      if (!head) throw new Error(`sync push rejected: ${message}`);
      await db.localOutbox.delete(head.seq);
      quarantine(head.seq, head.table, (head.record.id as string) ?? null, message, code, head.record, head.children);
      continue;
    }

    if (!res.ok) throw new Error(`sync push failed (${res.status})`);

    const data = (await res.json()) as { acked_through?: number; receipt_base?: number };
    await cacheReceiptBase(data.receipt_base);
    const acked = Number(data.acked_through ?? ack);
    if (Number.isFinite(acked) && acked > ack) {
      ack = acked;
      await db.localMeta.put({ key: SYNC_PUSH_ACK_KEY, value: ack });
    }
    // Evict only what the server provably holds; acks are at-least-once safe.
    await db.localOutbox.where('seq').belowOrEqual(ack).delete();
    writeGaps(readGaps().filter(g => g.device_seq > ack));
    setStatus({ lastAckedSeq: ack });
    pushed += pending.length;
    return pushed;
  }
  throw new Error('sync push blocked: too many rows rejected by the server');
}

// ======================================================================
// The loop (ADR-002 §4 triggers): pull-before-push, never blocking
// ======================================================================

let inFlight = false;

export async function syncOnce(): Promise<{ pulled: number; pushed: number }> {
  if (!getSyncConfig()) throw new Error('sync not configured');
  if (inFlight) return { pulled: 0, pushed: 0 };
  inFlight = true;
  setStatus({ state: 'syncing' });
  try {
    const pulled = await pullOnce();
    const pushed = await pushOnce();
    setStatus({ state: 'ok', lastSyncAt: new Date().toISOString(), lastError: null });
    void refreshWatermarks();
    return { pulled, pushed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus({ state: 'error', lastError: message });
    try {
      await addAudit('sync_failed', 'localMeta', null, { error: message, at: new Date().toISOString() });
    } catch {
      // auditing failures never mask the sync failure (§1)
    }
    throw error;
  } finally {
    inFlight = false;
  }
}

let mutationTimer: ReturnType<typeof setTimeout> | null = null;
let started = false;

function scheduleMutationSync(): void {
  if (!getSyncConfig() || !started) return;
  if (mutationTimer) clearTimeout(mutationTimer);
  mutationTimer = setTimeout(() => {
    mutationTimer = null;
    void syncOnce().catch(() => { /* logged in syncOnce */ });
  }, 5000);
}

export function startAutoSync(): () => void {
  if (started || typeof window === 'undefined') return () => {};
  started = true;
  setMutationNotifier(scheduleMutationSync);

  const tick = () => {
    if (document.visibilityState !== 'visible') return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    void syncOnce().catch(() => { /* logged */ });
  };
  const interval = window.setInterval(tick, 30_000);
  const onOnline = () => tick();
  const onVisible = () => {
    if (document.visibilityState === 'visible') tick();
  };
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);

  return () => {
    started = false;
    setMutationNotifier(null);
    window.clearInterval(interval);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

export async function runSyncNow(): Promise<{ pulled: number; pushed: number }> {
  return syncOnce();
}
