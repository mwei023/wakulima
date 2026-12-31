import { Sale, DiscountType, PaymentSplit } from '@/types';

export interface SaleTotals {
  subtotal: number;
  discount: number;
  taxable: number;
  taxRate: number;
  tax: number;
  total: number;
  payments: PaymentSplit[];
}

function roundCents(n: number): number {
  return Math.round(n);
}

/** Recompute a sale's pricing from its stored breakdown, tolerating legacy
 * rows that only carry total_amount (no tax/discount fields). */
export function computeSaleTotals(sale: Sale): SaleTotals {
  const itemSubtotal = (sale.items ?? []).reduce((sum, i) => sum + i.total_line, 0);
  const subtotal = sale.subtotal_amount ?? itemSubtotal;
  const discountType = sale.discount_type ?? 'none';
  const discountValue = sale.discount_value ?? 0;
  let discount = sale.discount_amount ?? 0;
  if (discount === 0 && discountType !== 'none') {
    discount = discountType === 'percentage'
      ? roundCents((subtotal * Math.max(0, Math.min(100, discountValue))) / 100)
      : Math.min(subtotal, Math.max(0, Math.round(discountValue)));
  }
  const taxable = Math.max(0, subtotal - discount);
  const taxRate = sale.tax_rate ?? 0;
  const tax = sale.tax_amount ?? roundCents((taxable * Math.max(0, Math.min(100, taxRate))) / 100);
  const total = sale.total_amount;
  const payments = sale.payments ?? (Array.isArray(sale.payment_method)
    ? sale.payment_method.map(p => ({ ...p }))
    : [{ method: sale.payment_method, amount: total }]);
  return { subtotal, discount, taxable, taxRate, tax, total, payments };
}

export function paymentMethodLabel(method: Sale['payment_method']): string {
  if (Array.isArray(method)) {
    return method.map(p => p.method).join(' + ');
  }
  return method;
}

/** Expand a sale into per-method totals (splits stay separate). */
export function paymentBreakdown(sale: Sale): Record<string, number> {
  const totals = computeSaleTotals(sale);
  const out: Record<string, number> = {};
  if (totals.payments.length > 1) {
    for (const p of totals.payments) out[p.method] = (out[p.method] ?? 0) + p.amount;
  } else {
    const method = Array.isArray(sale.payment_method) ? sale.payment_method[0]?.method ?? 'cash' : sale.payment_method;
    out[method] = (out[method] ?? 0) + totals.total;
  }
  return out;
}

export function discountLabel(type: DiscountType | undefined, value: number | undefined): string | null {
  if (!type || type === 'none' || !value) return null;
  return type === 'percentage' ? `${value}% discount` : `KSh ${value} discount`;
}