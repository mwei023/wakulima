import { backupPayloadSchema } from './backupSchema';
import { restoreFromPayload, type BackupPayload } from './backup';
import { setLanBackupConfig } from './lanBackup';
import { setSyncConfigForDevice, setDeviceReceiptBase, pullOnce } from './sync-client';

/**
 * Fresh-device shop recovery.
 *
 * A replacement phone/PC opens the app, enters ONE shop recovery code, and
 * gets back: its own device token, the shop snapshot (products, customers,
 * sales, returns, users with hashed PINs, shop settings), and the sync cursor.
 * After that it shows the normal login screen with the existing profiles.
 *
 * The code must match the server's SHOP_PAIRING_CODE (or BACKUP_TOKEN when it
 * is empty). The backup receiver accepts that same code for reads and writes,
 * so one shop recovery code enables restore AND automatic backups afterwards.
 */

export interface RecoverShopInput {
  serverUrl: string;
  code: string;
  deviceName: string;
}

export interface RecoverShopResult {
  users: number;
  products: number;
  customers: number;
  sales: number;
  pulled: number;
  warning: string | null;
}

export function defaultServerUrl(): string {
  return typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
}

function trimBase(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

async function readError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (body && typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // fall through to the status fallback
  }
  return `${fallback} (${res.status})`;
}

export async function recoverShop(input: RecoverShopInput): Promise<RecoverShopResult> {
  const base = trimBase(input.serverUrl || defaultServerUrl());
  const code = input.code.trim();
  const deviceName = input.deviceName.trim();
  if (!/^https?:\/\//i.test(base)) throw new Error('Server URL must start with http:// or https://');
  if (!code) throw new Error('Enter the shop recovery code');
  if (!deviceName) throw new Error('Enter a name for this device');

  // 1. Pair this device: the server mints its own token and receipt block.
  let pairRes: Response;
  try {
    pairRes = await fetch(`${base}/sync/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, device_name: deviceName }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach the shop server (${message})`);
  }
  if (!pairRes.ok) {
    if (pairRes.status === 403) throw new Error('The shop recovery code was rejected');
    if (pairRes.status === 503) {
      throw new Error('Recovery is not enabled on the server — set SHOP_PAIRING_CODE or BACKUP_TOKEN there');
    }
    throw new Error(await readError(pairRes, 'Could not register this device'));
  }
  const pair = (await pairRes.json().catch(() => null)) as { token?: unknown; receipt_base?: unknown } | null;
  if (!pair || typeof pair.token !== 'string' || pair.token.length === 0) {
    throw new Error('The server did not return a device token');
  }

  // 2. Download the newest snapshot with the same code.
  let snapRes: Response;
  try {
    snapRes = await fetch(`${base}/latest`, { headers: { 'x-backup-token': code } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not download the shop backup (${message})`);
  }
  if (!snapRes.ok) {
    if (snapRes.status === 401) throw new Error('The shop recovery code was rejected by the backup receiver');
    if (snapRes.status === 404) {
      throw new Error('The server has no backup snapshot yet. Push a backup from the working till first.');
    }
    throw new Error(await readError(snapRes, 'Could not download the shop backup'));
  }
  const parsed = backupPayloadSchema.safeParse(await snapRes.json().catch(() => null));
  if (!parsed.success) throw new Error('The server snapshot is not a valid Wakulima backup');
  const payload = parsed.data as BackupPayload;
  if (!Array.isArray(payload.users) || payload.users.length === 0) {
    throw new Error(
      'This backup has no user accounts. Save a new backup from the working till (updated app), then try again.',
    );
  }

  // 3. Restore data, users and settings. No local user exists yet, so the
  // role check is skipped for this internal recovery path only.
  await restoreFromPayload(payload, { skipRoleCheck: true });
  setLanBackupConfig(base, code);
  setSyncConfigForDevice(base, pair.token);
  await setDeviceReceiptBase(pair.receipt_base);

  // 4. Catch up on changes made since the snapshot. Not fatal: sync retries.
  let pulled = 0;
  let warning: string | null = null;
  try {
    pulled = await pullOnce();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warning = `Restored from the snapshot, but catching up newer changes failed (${message}). It will retry automatically.`;
  }

  return {
    users: payload.users.length,
    products: payload.products.length,
    customers: payload.customers.length,
    sales: payload.sales.length,
    pulled,
    warning,
  };
}
