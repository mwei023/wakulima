import { db } from './db';
import { DEFAULT_BUSINESS_INFO, DEFAULT_TAX_RATE } from './settingsDefaults';

/**
 * Shop settings: a small key/value table (Dexie `localSettings`) so tax rate
 * and business profile survive reloads and device restarts, and so the POS,
 * receipts, lookups and reports read the same source of truth.
 *
 * Values are JSON-encoded strings so numbers/objects round-trip exactly.
 */

export interface BusinessInfo {
  name: string;
  address: string;
  phone: string;
  email: string;
}

export const SETTING_KEYS = {
  TAX_RATE: 'tax_rate',
  BUSINESS_NAME: 'business_name',
  BUSINESS_ADDRESS: 'business_address',
  BUSINESS_PHONE: 'business_phone',
  BUSINESS_EMAIL: 'business_email',
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

export const BUSINESS_INFO_KEYS: SettingKey[] = [
  SETTING_KEYS.BUSINESS_NAME,
  SETTING_KEYS.BUSINESS_ADDRESS,
  SETTING_KEYS.BUSINESS_PHONE,
  SETTING_KEYS.BUSINESS_EMAIL,
];

const KNOWN_KEYS: Set<string> = new Set(Object.values(SETTING_KEYS));

export const DEFAULT_SETTINGS: Record<string, unknown> = {
  [SETTING_KEYS.TAX_RATE]: DEFAULT_TAX_RATE,
  [SETTING_KEYS.BUSINESS_NAME]: DEFAULT_BUSINESS_INFO.name,
  [SETTING_KEYS.BUSINESS_ADDRESS]: DEFAULT_BUSINESS_INFO.address,
  [SETTING_KEYS.BUSINESS_PHONE]: DEFAULT_BUSINESS_INFO.phone,
  [SETTING_KEYS.BUSINESS_EMAIL]: DEFAULT_BUSINESS_INFO.email,
};

export interface LocalSettingRow {
  key: string;
  value: string;
  updated_at: string;
}

function isKnownKey(key: string): boolean {
  return KNOWN_KEYS.has(key);
}

/** Insert any default key that is missing. Idempotent and cheap. */
export async function ensureSettings(): Promise<void> {
  const existing = await db.localSettings.toArray();
  const have = new Set(existing.map(r => r.key));
  const missing = Object.entries(DEFAULT_SETTINGS)
    .filter(([key]) => !have.has(key))
    .map(([key, value]) => ({
      key,
      value: JSON.stringify(value),
      updated_at: new Date().toISOString(),
    }));
  if (missing.length > 0) await db.localSettings.bulkPut(missing);
}

export async function getSetting<T = string>(key: string, fallback?: T): Promise<T | undefined> {
  if (!isKnownKey(key)) return fallback;
  await ensureSettings();
  const row = await db.localSettings.get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return row.value as unknown as T;
  }
}

export async function setSetting<T>(key: string, value: T): Promise<void> {
  if (!isKnownKey(key)) throw new Error(`Unknown setting key: ${key}`);
  await db.localSettings.put({
    key,
    value: JSON.stringify(value),
    updated_at: new Date().toISOString(),
  });
}

/** All settings as a key → parsed-value map (useful for exports/debugging). */
export async function getAllSettings(): Promise<Record<string, unknown>> {
  await ensureSettings();
  const rows = await db.localSettings.toArray();
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      out[row.key] = row.value;
    }
  }
  return out;
}

export async function getBusinessInfo(): Promise<BusinessInfo> {
  const [name, address, phone, email] = await Promise.all([
    getSetting<string>(SETTING_KEYS.BUSINESS_NAME, DEFAULT_BUSINESS_INFO.name),
    getSetting<string>(SETTING_KEYS.BUSINESS_ADDRESS, DEFAULT_BUSINESS_INFO.address),
    getSetting<string>(SETTING_KEYS.BUSINESS_PHONE, DEFAULT_BUSINESS_INFO.phone),
    getSetting<string>(SETTING_KEYS.BUSINESS_EMAIL, DEFAULT_BUSINESS_INFO.email),
  ]);
  return { name: name ?? DEFAULT_BUSINESS_INFO.name, address: address ?? '', phone: phone ?? '', email: email ?? '' };
}

export async function setBusinessInfo(info: BusinessInfo): Promise<void> {
  await Promise.all([
    setSetting(SETTING_KEYS.BUSINESS_NAME, info.name),
    setSetting(SETTING_KEYS.BUSINESS_ADDRESS, info.address),
    setSetting(SETTING_KEYS.BUSINESS_PHONE, info.phone),
    setSetting(SETTING_KEYS.BUSINESS_EMAIL, info.email),
  ]);
}

export async function getTaxRate(): Promise<number> {
  const rate = await getSetting<number>(SETTING_KEYS.TAX_RATE, DEFAULT_TAX_RATE);
  const n = Number(rate);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : DEFAULT_TAX_RATE;
}

export async function setTaxRate(rate: number): Promise<void> {
  const n = Number(rate);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error('Tax rate must be between 0 and 100');
  await setSetting(SETTING_KEYS.TAX_RATE, Math.round(n * 100) / 100);
}