import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { seedTestAdmin } from '@/test/fixtures';
import {
  clearMpesaConfig,
  configureMpesa,
  getMpesaConfig,
  getMpesaPaymentStatus,
  isMpesaConfigured,
  requestStkPush,
} from './mpesaClient';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(async () => {
  localStorage.clear();
  await seedTestAdmin();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('M-Pesa service configuration', () => {
  it('requires an admin to configure or clear the service', async () => {
    // Signed-out browser cannot change payment routing.
    localStorage.removeItem('wakulima-session');
    expect(() => configureMpesa('http://192.168.1.10:8789', 'tok')).toThrow(/Not signed in/i);
    expect(() => clearMpesaConfig()).toThrow(/Not signed in/i);

    await seedTestAdmin();
    configureMpesa('http://192.168.1.10:8789/', 'tok');
    expect(getMpesaConfig()).toEqual({ url: 'http://192.168.1.10:8789', token: 'tok' });
    expect(isMpesaConfigured()).toBe(true);
    clearMpesaConfig();
    expect(isMpesaConfigured()).toBe(false);
  });
});

describe('STK push client', () => {
  it('sends a normalised phone and whole-shilling amount with the service token', async () => {
    configureMpesa('http://192.168.1.10:8789', 'service-token');
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(200, { ok: true, checkoutRequestId: 'ws_CO_9', customerMessage: 'Enter PIN' })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await requestStkPush({ phone: '0712 345 678', amountKes: 350 });
    expect(result).toEqual({ checkoutRequestId: 'ws_CO_9', customerMessage: 'Enter PIN' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://192.168.1.10:8789/stk-push');
    expect((init as RequestInit).headers).toMatchObject({ 'x-mpesa-token': 'service-token' });
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({ phone: '254712345678', amountKes: 350 });
  });

  it('rejects a bad phone or fractional amount before calling the service', async () => {
    configureMpesa('http://192.168.1.10:8789', 'service-token');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(requestStkPush({ phone: '123', amountKes: 350 })).rejects.toThrow(/valid Kenyan phone/i);
    await expect(requestStkPush({ phone: '0712345678', amountKes: 35.5 })).rejects.toThrow(/whole number/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('explains when the service is not configured or unreachable', async () => {
    await expect(requestStkPush({ phone: '0712345678', amountKes: 350 })).rejects.toThrow(/not configured/i);

    configureMpesa('http://192.168.1.10:8789', 'service-token');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(requestStkPush({ phone: '0712345678', amountKes: 350 })).rejects.toThrow(/Could not reach/i);
  });

  it('surfaces the server error message (e.g. Daraja rejected the push)', async () => {
    configureMpesa('http://192.168.1.10:8789', 'service-token');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(400, { ok: false, error: 'Enter a valid Kenyan phone number' })));
    await expect(requestStkPush({ phone: '0712345678', amountKes: 350 })).rejects.toThrow(/valid Kenyan phone number/i);
  });

  it('reads payment status and the confirmation code after a callback', async () => {
    configureMpesa('http://192.168.1.10:8789', 'service-token');
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(200, { ok: true, status: 'success', receipt: 'QGH7X2M9NP', resultDesc: 'Payment received' })
    );
    vi.stubGlobal('fetch', fetchMock);

    const status = await getMpesaPaymentStatus('ws_CO_9');
    expect(status).toEqual({ status: 'success', receipt: 'QGH7X2M9NP', resultDesc: 'Payment received' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://192.168.1.10:8789/status/ws_CO_9');
    expect((init as RequestInit).headers).toMatchObject({ 'x-mpesa-token': 'service-token' });
  });
});
