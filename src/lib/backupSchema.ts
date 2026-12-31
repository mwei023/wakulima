import { z } from 'zod';

/**
 * Zod schema for validating backup files before restore. Restore REPLACES the
 * live database, so a corrupt or foreign file must fail loudly here — never
 * half-apply into the tables.
 */

const isoDate = z.string().min(1);

export const productSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  category: z.string().min(1),
  unit: z.string().min(1),
  selling_price: z.number().nonnegative(),
  cost_price: z.number().nonnegative(),
  stock_quantity: z.number(),
  reorder_level: z.number(),
  barcode: z.string().optional(),
  store_id: z.string().min(1),
  product_id: z.string().optional(),
  created_at: isoDate,
  updated_at: isoDate,
});

export const customerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  phone: z.string(),
  credit_limit: z.number().nonnegative(),
  outstanding_balance: z.number(),
  created_at: isoDate,
});

export const saleItemSchema = z.object({
  id: z.string().min(1),
  sale_id: z.string().min(1),
  product_id: z.string().min(1),
  product_name: z.string().min(1),
  quantity: z.number(),
  unit_price: z.number().nonnegative(),
  total_line: z.number(),
  item_seq: z.number().int().positive().optional(),
});

export const saleSchema = z.object({
  id: z.string().min(1),
  customer_id: z.string().nullable(),
  // v1 payloads: KES floats. v2 payloads: integer cents (KES × 100).
  total_amount: z.number().nonnegative(),
  payment_method: z.enum(['cash', 'mpesa', 'credit']),
  mpesa_reference: z.string().max(32).optional(),
  receipt_number: z.number().int().positive().optional(),
  status: z.enum(['completed', 'voided', 'pending', 'synced']),
  timestamp: isoDate,
  store_id: z.string().min(1),
  items: z.array(saleItemSchema),
});

export const returnSchema = z.object({
  id: z.string().min(1),
  sale_id: z.string().min(1),
  product_id: z.string().min(1),
  quantity: z.number(),
  reason: z.string(),
  return_type: z.string(),
  refund_amount: z.number().nonnegative(),
  status: z.string(),
  notes: z.string(),
  created_at: isoDate,
  completed_at: z.string().nullable().optional(),
});

export const paymentSchema = z.object({
  id: z.string().min(1),
  customer_id: z.string().min(1),
  amount: z.number(),
  method: z.enum(['cash', 'mpesa', 'opening']),
  note: z.string().optional(),
  created_at: isoDate,
  updated_at: isoDate.optional(),
  device_id: z.string().optional(),
  device_seq: z.number().optional(),
  deleted_at: z.string().nullable().optional(),
});

export const adjustmentSchema = z.object({
  id: z.string().min(1),
  product_id: z.string().min(1),
  delta: z.number(),
  reason: z.enum(['stocktake', 'damage', 'loss', 'found', 'receipt', 'other']),
  note: z.string().optional(),
  created_at: isoDate,
  updated_at: isoDate.optional(),
  device_id: z.string().optional(),
  device_seq: z.number().optional(),
  deleted_at: z.string().nullable().optional(),
});

export const auditEntrySchema = z.object({
  id: z.string().min(1),
  user_id: z.string().nullable(),
  action: z.string(),
  table_name: z.string(),
  record_id: z.string().nullable().optional(),
  old_values: z.unknown().optional(),
  new_values: z.unknown().optional(),
  created_at: isoDate,
});

export const metaEntrySchema = z.object({
  key: z.string().min(1),
  value: z.number(),
});

export const backupUserSchema = z.object({
  id: z.string().min(1),
  email: z.string().min(1),
  full_name: z.string().min(1),
  role: z.enum(['admin', 'cashier']),
  pin_hash: z.string().min(1),
  created_at: isoDate.optional(),
});

export const backupPayloadSchema = z.object({
  // v1: KES floats (legacy backups). v2: integer cents. v3: v2 + localMeta
  // counters (receipt sequence). v4: v3 + local users (hashed PINs).
  schema_version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  created_at: isoDate,
  products: z.array(productSchema),
  customers: z.array(customerSchema),
  sales: z.array(saleSchema),
  returns: z.array(returnSchema),
  payments: z.array(paymentSchema).optional(),
  adjustments: z.array(adjustmentSchema).optional(),
  audit: z.array(auditEntrySchema),
  meta: z.array(metaEntrySchema).optional(),
  users: z.array(backupUserSchema).optional(),
});
