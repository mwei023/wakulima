import { requireRole } from '@/lib/auth';
import { normalizeKenyanPhone } from '@/lib/mpesa';

/**
 * Till-side client for the shop's M-Pesa Daraja bridge (server/mpesa).
 *
 * The bridge holds the Safaricom secrets; the till only knows the bridge URL
 * and the shared MPESA_API_TOKEN. When the bridge is not configured or not
 * reachable, the POS keeps the manual confirmation-code flow — selling never
 * depends on the internet.
 */

const MPESA_URL_KEY = 'wakulima-mpesa-url';
const MPESA_TOKEN_KEY = 'wakulima-mpesa-token';

export interface MpesaServiceConfig {
  url: string;
  token: string;
}

export function getMpesaConfig(): MpesaServiceConfig {
  return {
    url: localStorage.getItem(MPESA_URL_KEY) ?? '',
    token: localStorage.getItem(MPESA_TOKEN_KEY) ?? '',
  };
}

export function isMpesaConfigured(): boolean {
  const cfg = getMpesaConfig();
  return cfg.url.trim().length > 0 && cfg.token.trim().length > 0;
}

export function configureMpesa(url: string, token: string): void {
  requireRole('admin');
  localStorage.setItem(MPESA_URL_KEY, url.trim().replace(/\/+$/, ''));
  localStorage.setItem(MPESA_TOKEN_KEY, token.trim());
}

export function clearMpesaConfig(): void {
  requireRole('admin');
  localStorage.removeItem(MPESA_URL_KEY);
  localStorage.removeItem(MPESA_TOKEN_KEY);
}

function endpoint(path: string): { url: string; token: string } {
  const cfg = getMpesaConfig();
  if (!isMpesaConfigured()) {
    throw new Error('M-Pesa service is not configured — set it in Settings, or enter the confirmation code manually');
  }
  return { url: `${cfg.url.replace(/\/+$/, '')}${path}`, token: cfg.token };
}

async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (body && typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // fall through to the status text
  }
  return `M-Pesa service error (${res.status})`;
}

export interface StkPushResult {
  checkoutRequestId: string;
  customerMessage: string;
}

/** Ask Safaricom to send an STK push (PIN prompt) to the customer's phone. */
export async function requestStkPush(input: {
  phone: string;
  amountKes: number;
  accountRef?: string;
  description?: string;
}): Promise<StkPushResult> {
  const phone = normalizeKenyanPhone(input.phone);
  if (!phone) throw new Error('Enter a valid Kenyan phone number (07…, 01… or 2547…)');
  if (!Number.isInteger(input.amountKes) || input.amountKes < 1) {
    throw new Error('M-Pesa amount must be a whole number of shillings');
  }
  const { url, token } = endpoint('/stk-push');
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mpesa-token': token },
      body: JSON.stringify({
        phone,
        amountKes: input.amountKes,
        accountRef: input.accountRef,
        description: input.description,
      }),
    });
  } catch {
    throw new Error('Could not reach the M-Pesa service — check the shop network, or enter the confirmation code manually');
  }
  if (!res.ok) throw new Error(await readError(res));
  const body = (await res.json()) as { checkoutRequestId?: unknown; customerMessage?: unknown };
  if (typeof body.checkoutRequestId !== 'string' || !body.checkoutRequestId) {
    throw new Error('M-Pesa service returned no checkout id');
  }
  return {
    checkoutRequestId: body.checkoutRequestId,
    customerMessage:
      typeof body.customerMessage === 'string' && body.customerMessage
        ? body.customerMessage
        : 'Enter your M-Pesa PIN on your phone to complete payment',
  };
}

export interface MpesaPaymentStatus {
  status: 'pending' | 'success' | 'failed';
  receipt: string | null;
  resultDesc: string;
}

/** Poll the bridge for the result of a checkout request. */
export async function getMpesaPaymentStatus(checkoutRequestId: string): Promise<MpesaPaymentStatus> {
  const { url, token } = endpoint(`/status/${encodeURIComponent(checkoutRequestId)}`);
  let res: Response;
  try {
    res = await fetch(url, { method: 'GET', headers: { 'x-mpesa-token': token } });
  } catch {
    throw new Error('Could not reach the M-Pesa service');
  }
  if (!res.ok) throw new Error(await readError(res));
  const body = (await res.json()) as { status?: unknown; receipt?: unknown; resultDesc?: unknown };
  const status = body.status === 'success' || body.status === 'failed' ? body.status : 'pending';
  return {
    status,
    receipt: typeof body.receipt === 'string' && body.receipt ? body.receipt : null,
    resultDesc: typeof body.resultDesc === 'string' ? body.resultDesc : '',
  };
}
