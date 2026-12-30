import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startMpesaServer, nairobiTimestamp, normalizeKenyanPhone } from './daraja-server.mjs';

/**
 * Daraja bridge tests. No real Safaricom calls: a fake fetch stands in for
 * oauth / stkpush / stkpushquery, and we assert the exact payload we would
 * send. This pins the things that cost real money when wrong: phone format,
 * whole-shilling amounts, Buy Goods transaction type, password construction,
 * callback amount matching, and the API/callback tokens.
 */

const ENV_KEYS = [
  'MPESA_API_TOKEN',
  'MPESA_ENV',
  'MPESA_CONSUMER_KEY',
  'MPESA_CONSUMER_SECRET',
  'MPESA_SHORTCODE',
  'MPESA_PASSKEY',
  'MPESA_CALLBACK_URL',
  'MPESA_CALLBACK_SECRET',
  'MPESA_TRANSACTION_TYPE',
];
const SAVED_ENV = {};
const TEST_ENV = {
  MPESA_API_TOKEN: 'test-api-token',
  MPESA_ENV: 'sandbox',
  MPESA_CONSUMER_KEY: 'consumer-key',
  MPESA_CONSUMER_SECRET: 'consumer-secret',
  MPESA_SHORTCODE: '123456',
  MPESA_PASSKEY: 'test-passkey',
  MPESA_CALLBACK_URL: 'https://shop.example.test/mpesa/callback',
  MPESA_CALLBACK_SECRET: 'callback-secret',
  MPESA_TRANSACTION_TYPE: 'CustomerBuyGoodsOnline',
};

const calls = [];
let queryReply = { ResponseCode: '0', errorCode: '500.001.1001', errorMessage: 'The transaction is being processed' };
let stkReply = { ResponseCode: '0', ResponseDescription: 'Success', MerchantRequestID: 'mr-1', CheckoutRequestID: 'ws_CO_1', CustomerMessage: 'Enter PIN' };

function fakeFetch(url, init = {}) {
  calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null });
  const u = String(url);
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, async json() { return body; } });
  if (u.includes('/oauth/v1/generate')) {
    return Promise.resolve(reply(200, { access_token: 'access-token-1', expires_in: '3599' }));
  }
  if (u.includes('/mpesa/stkpush/v1/processrequest')) {
    return Promise.resolve(reply(200, stkReply));
  }
  if (u.includes('/mpesa/stkpushquery/v1/query')) {
    return Promise.resolve(reply(200, queryReply));
  }
  return Promise.resolve(reply(404, { errorMessage: `unexpected url ${u}` }));
}

let handle;
let base;

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    SAVED_ENV[key] = process.env[key];
    if (TEST_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = TEST_ENV[key];
  }
  process.env.WAKULIMA_SERVER_QUIET = '1';
  handle = await startMpesaServer({ port: 0, fetchImpl: fakeFetch });
  base = `http://127.0.0.1:${handle.port}`;
});

afterAll(async () => {
  await new Promise(resolve => handle.server.close(resolve));
  for (const key of ENV_KEYS) {
    if (SAVED_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED_ENV[key];
  }
});

beforeEach(() => {
  calls.length = 0;
  queryReply = { ResponseCode: '0', errorCode: '500.001.1001', errorMessage: 'The transaction is being processed' };
  stkReply = { ResponseCode: '0', ResponseDescription: 'Success', MerchantRequestID: 'mr-1', CheckoutRequestID: 'ws_CO_1', CustomerMessage: 'Enter PIN' };
});

const authed = { 'content-type': 'application/json', 'x-mpesa-token': 'test-api-token' };

async function push(overrides = {}) {
  const res = await fetch(`${base}/stk-push`, {
    method: 'POST',
    headers: authed,
    body: JSON.stringify({ phone: '0712345678', amountKes: 350, ...overrides }),
  });
  return { status: res.status, body: await res.json() };
}

async function callback(body, token = 'callback-secret') {
  const res = await fetch(`${base}/callback${token === null ? '' : `?token=${token}`}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function stkCallback(checkoutId, { resultCode = 0, amount = 350, receipt = 'QGH7X2M9NP', desc = 'Success' } = {}) {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: 'mr-1',
        CheckoutRequestID: checkoutId,
        ResultCode: resultCode,
        ResultDesc: desc,
        ...(resultCode === 0
          ? {
              CallbackMetadata: {
                Item: [
                  { Name: 'Amount', Value: amount },
                  { Name: 'MpesaReceiptNumber', Value: receipt },
                  { Name: 'PhoneNumber', Value: 254712345678 },
                ],
              },
            }
          : {}),
      },
    },
  };
}

describe('M-Pesa Daraja bridge', () => {
  it('reports configured health without leaking secrets', async () => {
    const res = await fetch(`${base}/health`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, configured: true, env: 'sandbox', transaction_type: 'CustomerBuyGoodsOnline' });
    expect(JSON.stringify(body)).not.toContain('consumer-secret');
    expect(JSON.stringify(body)).not.toContain('test-passkey');
  });

  it('requires the till API token for /stk-push and /status', async () => {
    const none = await fetch(`${base}/stk-push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(none.status).toBe(401);
    const wrong = await fetch(`${base}/status/ws_CO_1`, { headers: { 'x-mpesa-token': 'wrong' } });
    expect(wrong.status).toBe(401);
  });

  it('rejects bad phone numbers and non-whole-shilling amounts', async () => {
    expect((await push({ phone: '12345' })).status).toBe(400);
    expect((await push({ phone: '0712345678', amountKes: 0 })).status).toBe(400);
    expect((await push({ phone: '0712345678', amountKes: 35.5 })).status).toBe(400);
    expect((await push({ phone: '0712345678', amountKes: 250001 })).status).toBe(400);
    // Nothing reached Safaricom for invalid input.
    expect(calls.filter(c => c.url.includes('stkpush'))).toHaveLength(0);
  });

  it('sends a Buy Goods STK push with the right payload and returns a checkout id', async () => {
    const { status, body } = await push();
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, checkoutRequestId: 'ws_CO_1', customerMessage: 'Enter PIN' });

    const oauth = calls.find(c => c.url.includes('/oauth/v1/generate'));
    expect(oauth.url).toContain('sandbox.safaricom.co.ke');
    expect(oauth.headers.Authorization).toBe(`Basic ${Buffer.from('consumer-key:consumer-secret').toString('base64')}`);

    const stk = calls.find(c => c.url.includes('/mpesa/stkpush/v1/processrequest'));
    expect(stk.headers.Authorization).toBe('Bearer access-token-1');
    expect(stk.body).toMatchObject({
      BusinessShortCode: '123456',
      TransactionType: 'CustomerBuyGoodsOnline',
      Amount: 350,
      PartyA: '254712345678',
      PartyB: '123456',
      PhoneNumber: '254712345678',
      CallBackURL: 'https://shop.example.test/mpesa/callback?token=callback-secret',
      AccountReference: 'Wakulima',
    });
    expect(stk.body.Timestamp).toMatch(/^\d{14}$/);
    expect(Buffer.from(stk.body.Password, 'base64').toString()).toBe(`123456test-passkey${stk.body.Timestamp}`);
  });

  it('requires the callback secret, ignores a forged callback, and rejects an amount mismatch', async () => {
    const { body } = await push();
    const checkoutId = body.checkoutRequestId;

    // No token / wrong token: rejected, payment stays pending.
    expect((await callback(stkCallback(checkoutId), null)).status).toBe(403);
    expect((await callback(stkCallback(checkoutId), 'wrong')).status).toBe(403);

    // Right secret but wrong amount: recorded as failed, never success.
    await callback(stkCallback(checkoutId, { amount: 100 }));
    const statusRes = await fetch(`${base}/status/${checkoutId}`, { headers: { 'x-mpesa-token': 'test-api-token' } });
    const statusBody = await statusRes.json();
    expect(statusBody.status).toBe('failed');
    expect(statusBody.resultDesc).toMatch(/amount mismatch/i);
    expect(statusBody.receipt).toBeNull();
  });

  it('marks a payment successful only after a matching callback, and returns the receipt code', async () => {
    const { body } = await push();
    const checkoutId = body.checkoutRequestId;

    const pending = await (await fetch(`${base}/status/${checkoutId}`, { headers: authed })).json();
    expect(pending.status).toBe('pending');

    const cb = await callback(stkCallback(checkoutId));
    expect(cb.status).toBe(200);
    expect(cb.body).toEqual({ ResultCode: 0, ResultDesc: 'Accepted' });

    const done = await (await fetch(`${base}/status/${checkoutId}`, { headers: authed })).json();
    expect(done).toMatchObject({ status: 'success', receipt: 'QGH7X2M9NP', amountKes: 350 });
  });

  it('marks a non-zero ResultCode callback as failed', async () => {
    const { body } = await push();
    await callback(stkCallback(body.checkoutRequestId, { resultCode: 1032, desc: 'Request cancelled by user' }));
    const status = await (await fetch(`${base}/status/${body.checkoutRequestId}`, { headers: authed })).json();
    expect(status.status).toBe('failed');
    expect(status.resultDesc).toMatch(/cancelled/i);
  });

  it('detects a failed payment by querying Daraja when the callback never arrives', async () => {
    queryReply = { ResponseCode: '0', ResultCode: '1', ResultDesc: 'The request was cancelled by the user' };
    const { body } = await push();
    const status = await (await fetch(`${base}/status/${body.checkoutRequestId}`, { headers: authed })).json();
    expect(status.status).toBe('failed');
    expect(status.resultDesc).toMatch(/cancelled/i);
    const query = calls.find(c => c.url.includes('/mpesa/stkpushquery/v1/query'));
    expect(query.body.CheckoutRequestID).toBe(body.checkoutRequestId);
    expect(query.body.BusinessShortCode).toBe('123456');
  });

  it('returns 404 for an unknown checkout id and 503 when Daraja credentials are missing', async () => {
    const unknown = await fetch(`${base}/status/ws_CO_missing`, { headers: authed });
    expect(unknown.status).toBe(404);

    const savedPasskey = process.env.MPESA_PASSKEY;
    delete process.env.MPESA_PASSKEY;
    try {
      const res = await push();
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/not configured/i);
    } finally {
      process.env.MPESA_PASSKEY = savedPasskey;
    }
  });

  it('normalises Kenyan phones and builds an EAT timestamp', () => {
    expect(normalizeKenyanPhone('0712345678')).toBe('254712345678');
    expect(normalizeKenyanPhone('+254 712-345-678')).toBe('254712345678');
    expect(normalizeKenyanPhone('0110123456')).toBe('254110123456');
    expect(normalizeKenyanPhone('0723456789')).toBe('254723456789');
    expect(normalizeKenyanPhone('12345')).toBeNull();
    // 2026-01-01 00:00 UTC is 03:00 in Nairobi (UTC+3).
    expect(nairobiTimestamp(new Date('2026-01-01T00:00:00Z'))).toBe('20260101030000');
  });
});
