export interface Product {
  id: string;
  name: string;
  category: string;
  unit: string;
  selling_price: number;
  cost_price: number;
  stock_quantity: number;
  reorder_level: number;
  barcode?: string;
  store_id: string;
  product_id?: string; // Optional legacy reference (unused locally)
  created_at: string;
  updated_at: string;
  /** Events-anchored opening (ADR-002 §3.1): stock = opening − Σsales + Σreturns ± Σadjustments. */
  opening_stock?: number;
  /** FIFO batch label and expiry (Phase 6); optional for legacy products. */
  batch_number?: string;
  expiry_date?: string | null;
  // ---- sync envelope (ADR-002 §2; stamped by the v7 migration and every write) ----
  device_id?: string;
  device_seq?: number;
  /** Tombstone: set kills the row for sync and UI; rows are never purged locally. */
  deleted_at?: string | null;
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  credit_limit: number;
  /** Derived cache (ADR-002 §3.3): UI may read; writes only through events. */
  outstanding_balance: number;
  created_at: string;
  /** Missing on legacy rows; the v7 migration sets it = created_at. */
  updated_at?: string;
  // ---- sync envelope (ADR-002 §2) ----
  device_id?: string;
  device_seq?: number;
  deleted_at?: string | null;
}

/** "Juma paid 500 of his tab" — an event, never a hand-edit on the balance field. */
export interface CreditPayment {
  id: string;
  customer_id: string;
  /** Integer cents (KES × 100); always > 0 — applied as balance −= amount. */
  amount: number;
  /** 'opening' = v7 legacy-balance conversion event (debt predating any recorded sale). */
  method: 'cash' | 'mpesa' | 'opening';
  note?: string;
  created_at: string;
  updated_at?: string;
  // ---- sync envelope ----
  device_id?: string;
  device_seq?: number;
  deleted_at?: string | null;
}

/** Stocktake/damage/loss deltas (ADR-002 §3.1) — never an absolute count. */
export interface StockAdjustment {
  id: string;
  product_id: string;
  /** Signed: +100 found, −3 spoiled. Merges exactly across tills. */
  delta: number;
  reason: 'stocktake' | 'damage' | 'loss' | 'found' | 'receipt' | 'other';
  note?: string;
  created_at: string;
  updated_at?: string;
  // ---- sync envelope ----
  device_id?: string;
  device_seq?: number;
  deleted_at?: string | null;
}

export interface Sale {
  id: string;
  customer_id: string | null;
  /** Integer cents (KES × 100) — see utils.kesToCents. */
  total_amount: number;
  payment_method: PaymentMethodInput;
  /**
   * Itemized payment breakdown (Phase 8). Absent for legacy single-method
   * sales; the primary method is always `payment_method`.
   */
  payments?: PaymentSplit[];
  /**
   * Pricing breakdown (Phase 7 + tax). All money is integer cents.
   * `total_amount` = subtotal_amount − discount_amount + tax_amount.
   */
  subtotal_amount?: number;
  discount_type?: DiscountType;
  discount_value?: number;
  discount_amount?: number;
  tax_rate?: number;
  tax_amount?: number;
  /**
   * M-Pesa reference (phone or confirmation code) when payment_method is
   * 'mpesa'. Validated in POSInterface, stored verbatim, printed on receipt.
   */
  mpesa_reference?: string;
  /** Sequential receipt number (1-based), assigned transactionally per sale. */
  receipt_number?: number;
  // Tolerant union: legacy records may say 'synced'/'pending'; lifecycle is
  // 'completed' (counts toward money totals) or 'voided' (excluded from money
  // totals). Not an indexed field, so no Dexie version bump is needed.
  status: 'completed' | 'voided' | 'pending' | 'synced';
  timestamp: string;
  store_id: string;
  items: SaleItem[];
  // ---- sync envelope (ADR-002 §2; timestamp doubles as created_at) ----
  updated_at?: string;
  device_id?: string;
  device_seq?: number;
  deleted_at?: string | null;
}

export interface SaleItem {
  id: string;
  sale_id: string;
  product_id: string;
  product_name: string;
  quantity: number;
  /** Integer cents (KES × 100) — see utils.kesToCents. */
  unit_price: number;
  /** Integer cents (KES × 100) — see utils.kesToCents. */
  total_line: number;
  /** 1-based position within the sale; synced so items merge deterministically. */
  item_seq?: number;
}

export interface PendingOrder {
  id: string;
  raw_message: string;
  assigned_customer_id: string | null;
  status: 'pending' | 'confirmed' | 'ignored';
  created_at: string;
}

export interface Shift {
  id: string;
  user_id: string;
  user_name: string;
  opened_at: string;
  closed_at?: string | null;
  opening_float: number; // integer cents
  closing_cash: number | null; // integer cents (counted by cashier)
  expected_cash: number; // integer cents (computed: float + cash sales - cash refunds)
  variance: number | null; // integer cents (closing - expected)
  total_sales: number; // integer cents (all methods)
  total_cash_sales: number; // integer cents
  total_mpesa_sales: number; // integer cents
  total_credit_sales: number; // integer cents
  total_refunds: number; // integer cents
  transaction_count: number;
  status: 'open' | 'closed';
  notes?: string;
  // ---- sync envelope ----
  device_id?: string;
  device_seq?: number;
  deleted_at?: string | null;
}

export interface PurchaseOrder {
  id: string;
  supplier_name: string;
  items: PurchaseOrderItem[];
  status: 'pending' | 'received' | 'cancelled';
  total_amount: number; // integer cents
  created_at: string;
  received_at?: string | null;
  // ---- sync envelope ----
  device_id?: string;
  device_seq?: number;
  deleted_at?: string | null;
}

export interface PurchaseOrderItem {
  id: string;
  product_id: string;
  product_name: string;
  quantity: number; // ordered quantity
  cost_price: number; // integer cents per unit
  total_line: number; // integer cents (quantity * cost_price)
  received_quantity: number; // received so far
  received_at?: string | null;
}

export interface User {
  id: string;
  username: string;
  full_name: string;
  role: 'admin' | 'cashier';
}

export interface CartItem {
  product: Product;
  quantity: number;
  total: number;
  /** Per-line discount (Phase 7); 'none' when absent. */
  discount_type?: 'none' | 'percentage' | 'fixed';
  discount_value?: number;
}

export type DiscountType = 'none' | 'percentage' | 'fixed';

export interface PaymentSplit {
  method: 'cash' | 'mpesa' | 'credit';
  amount: number; // integer cents
  reference?: string;
}

export type PaymentMethod = 'cash' | 'mpesa' | 'credit';

/** A sale may be paid by one method or by several (Phase 8). */
export type PaymentMethodInput = PaymentMethod | PaymentSplit[];

export interface StockBatch {
  id?: number;
  product_id: string;
  batch_number: string;
  expiry_date: string; // YYYY-MM-DD
  quantity: number;
  created_at: string;
  updated_at: string;
}

export interface ProcessSaleOptions {
  discount_type?: DiscountType;
  discount_value?: number;
  tax_rate?: number;
  /** Itemized splits (Phase 8). When present, payment_method becomes this array. */
  payments?: PaymentSplit[];
  /** Override the subtotal (defaults to Σ line totals). */
  subtotal?: number;
}

export interface StocktakeItem {
  product_id: string;
  product_name: string;
  system_quantity: number;
  counted_quantity: number;
  delta: number;
}

export interface Stocktake {
  id: string;
  user_id: string;
  created_at: string;
  status: 'draft' | 'submitted';
  note?: string;
  items: StocktakeItem[];
  // ---- local-only (not part of the sync wire in this phase) ----
  device_id?: string;
  device_seq?: number;
}
