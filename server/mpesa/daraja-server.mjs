import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { applyCors, handlePreflight } from '../cors.mjs';

/**
 * Wakulima M-Pesa Daraja bridge (Buy Goods Till / STK push).
 *
 * The till is a browser and must never hold the Safaricom consumer secret or
 * passkey. This small service runs on the shop machine (or a VPS), talks to
 * Safaricom Daraja, and exposes two simple authenticated endpoints to the till:
 *
 *   POST /stk-push            { phone, amountKes, accountRef?, description? }
 *   GET  /status/:checkoutId  payment status (receipt code on success)
 *   POST /callback            Safaricom's payment callback (public HTTPS)
 *   GET  /health              { ok, configured, env }
 *
 * Security:
 *   * /stk-push and /status require x-mpesa-token === MPESA_API_TOKEN.
 *   * /callback requires ?token=MPESA_CALLBACK_SECRET in the URL configured at
 *     Safaricom, so a forged callback URL cannot inject a fake receipt.
 *   * A success callback must match the CheckoutRequestID we created and the
 *     amount we requested; anything else is recorded as failed.
 *   * Consumer secret and passkey are only ever sent to Safaricom.
 *
 * Run:  node server/mpesa/daraja-server.mjs
 * Env:  PORT (default 8789), ALLOWED_ORIGINS
 *       MPESA_API_TOKEN          (required — gates till requests)
 *       MPESA_ENV                sandbox | production (default sandbox)
 *       MPESA_CONSUMER_KEY       Daraja app consumer key
 *       MPESA_CONSUMER_SECRET    Daraja app consumer secret
 *       MPESA_SHORTCODE          Buy Goods till number (e.g. 123456)
 *       MPESA_PASSKEY            Lipa na M-Pesa passkey
 *       MPESA_CALLBACK_URL       public HTTPS URL, e.g. https://shop.example/mpesa/callback
 *       MPESA_CALLBACK_SECRET    secret appended as ?token=... to the callback URL
 *       MPESA_TRANSACTION_TYPE   default CustomerBuyGoodsOnline (till); use
 *                                CustomerPayBillOnline only for a paybill
 *
 * The till falls back to manual confirmation-code entry when this service is
 * unreachable (no internet, service down), so selling never depends on it.
 */

const MAX_BODY_BYTES = 64 * 1024;
const MAX_AMOUNT_KES = 250_000;
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

function readConfig() {
  const pick = name => (process.env[name] ?? '').trim();
  const env = pick('MPESA_ENV').toLowerCase() === 'production' ? 'production' : 'sandbox';
  return {
    apiToken: pick('MPESA_API_TOKEN'),
    env,
    consumerKey: pick('MPESA_CONSUMER_KEY'),
    consumerSecret: pick('MPESA_CONSUMER_SECRET'),
    shortcode: pick('MPESA_SHORTCODE'),
    passkey: pick('MPESA_PASSKEY'),
    callbackUrl: pick('MPESA_CALLBACK_URL'),
    callbackSecret: pick('MPESA_CALLBACK_SECRET'),
    transactionType: pick('MPESA_TRANSACTION_TYPE') || 'CustomerBuyGoodsOnline',
  };
}

function darajaBase(env) {
  return env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
}

function darajaConfigured(c) {
  return Boolean(
    c.consumerKey &&
    c.consumerSecret &&
    /^\d{5,10}$/.test(c.shortcode) &&
    c.passkey &&
    /^https:\/\//i.test(c.callbackUrl) &&
    c.callbackSecret
  );
}

/** Safaricom expects EAT (UTC+3) timestamps in YYYYMMDDHHmmss form. */
export function nairobiTimestamp(date = new Date()) {
  const shifted = new Date(date.getTime() + 3 * 60 * 60 * 1000);
  const pad = n => String(n).padStart(2, '0');
  return (
    `${shifted.getUTCFullYear()}${pad(shifted.getUTCMonth() + 1)}${pad(shifted.getUTCDate())}` +
    `${pad(shifted.getUTCHours())}${pad(shifted.getUTCMinutes())}${pad(shifted.getUTCSeconds())}`
  );
}

/** 0712345678 / +254712345678 / 254712345678 -> 254712345678; null when invalid. */
export function normalizeKenyanPhone(input) {
  const digits = String(input ?? '').replace(/[^\d+]/g, '').replace(/^\+/, '');
  let local = digits;
  if (local.startsWith('254')) local = local.slice(3);
  else if (local.startsWith('0')) local = local.slice(1);
  if (!/^[17]\d{8}$/.test(local)) return null;
  return `254${local}`;
}

function tokenMatches(provided, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(provided ?? ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function stkPassword(shortcode, passkey, timestamp) {
  return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
}

/** The registered callback URL always carries the secret as ?token=... . */
export function callbackUrlWithSecret(callbackUrl, secret) {
  const url = new URL(callbackUrl);
  if (!url.searchParams.get('token')) url.searchParams.set('token', secret);
  return url.toString();
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('Request body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Body is not valid JSON');
    err.status = 400;
    throw err;
  }
}

async function responseJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function darajaErrorMessage(status, body) {
  const detail =
    body?.errorMessage ||
    body?.ResponseDescription ||
    body?.ResultDesc ||
    body?.error_description ||
    body?.error ||
    'Unexpected Daraja response';
  return `Daraja request failed (${status}): ${detail}`;
}

async function getAccessToken(c, fetchImpl, cache) {
  if (cache.token && Date.now() < cache.expiresAt) return cache.token;
  const basic = Buffer.from(`${c.consumerKey}:${c.consumerSecret}`).toString('base64');
  const res = await fetchImpl(`${darajaBase(c.env)}/oauth/v1/generate?grant_type=client_credentials`, {
    method: 'GET',
    headers: { Authorization: `Basic ${basic}` },
  });
  const body = await responseJson(res);
  if (!res.ok || !body || typeof body.access_token !== 'string') {
    throw new Error(darajaErrorMessage(res.status, body));
  }
  const ttl = Math.max(60, Number(body.expires_in) || 3599);
  cache.token = body.access_token;
  cache.expiresAt = Date.now() + (ttl - 60) * 1000;
  return cache.token;
}

async function darajaPost(c, fetchImpl, cache, urlPath, payload) {
  const token = await getAccessToken(c, fetchImpl, cache);
  const res = await fetchImpl(`${darajaBase(c.env)}${urlPath}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await responseJson(res);
  if (!res.ok || !body) throw new Error(darajaErrorMessage(res.status, body));
  return body;
}

function prunePayments(payments, now = Date.now()) {
  for (const [key, rec] of payments) {
    if (rec.status !== 'pending' && now - rec.createdAt > PENDING_TTL_MS) payments.delete(key);
  }
}

export async function startMpesaServer({ port = 0, fetchImpl = globalThis.fetch } = {}) {
  const tokenCache = { token: null, expiresAt: 0 };
  /** checkoutRequestId -> { status, receipt, amountKes, phone, resultDesc, createdAt } */
  const payments = new Map();

  const server = http.createServer(async (req, res) => {
    try {
      if (handlePreflight(req, res)) return;
      const allowed = applyCors(req, res);
      if (!allowed && req.headers.origin) {
        return sendJson(res, 403, { ok: false, error: 'Origin not allowed' });
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname;

      if (req.method === 'GET' && route === '/health') {
        const c = readConfig();
        return sendJson(res, 200, {
          ok: true,
          configured: darajaConfigured(c) && Boolean(c.apiToken),
          api_token_configured: Boolean(c.apiToken),
          env: c.env,
          transaction_type: c.transactionType,
        });
      }

      // Safaricom callback. No custom header; authenticated by the secret that
      // is part of the callback URL registered with Safaricom.
      if (req.method === 'POST' && route === '/callback') {
        const c = readConfig();
        if (!tokenMatches(url.searchParams.get('token'), c.callbackSecret)) {
          return sendJson(res, 403, { ok: false, error: 'Invalid callback token' });
        }
        const body = await readJsonBody(req);
        const cb = body?.Body?.stkCallback;
        if (!cb || typeof cb.CheckoutRequestID !== 'string' || !cb.CheckoutRequestID) {
          return sendJson(res, 400, { ok: false, error: 'Not a valid STK callback' });
        }
        const checkoutId = cb.CheckoutRequestID;
        const now = Date.now();
        // A callback must reference a checkout request WE created. Unknown
        // CheckoutRequestIDs are rejected outright: we never invent a pending
        // record with a null amount that would bypass the amount check.
        const existing = payments.get(checkoutId);
        if (!existing) {
          return sendJson(res, 404, { ok: false, error: 'Unknown M-Pesa checkout id' });
        }
        // Once terminal, a callback is an idempotent replay: never flip
        // success -> failed or overwrite a settled result.
        if (existing.status === 'success' || existing.status === 'failed') {
          return sendJson(res, 200, { ok: true, status: existing.status, receipt: existing.receipt });
        }
        // The amount we requested must be a known integer; a null amount is
        // corrupt state and must not skip the amount check.
        if (!Number.isInteger(existing.amountKes) || existing.amountKes < 1) {
          return sendJson(res, 400, { ok: false, error: 'Corrupt checkout state: no request amount' });
        }
        const resultCode = Number(cb.ResultCode);
        const meta = {};
        const items = Array.isArray(cb.CallbackMetadata?.Item) ? cb.CallbackMetadata.Item : [];
        for (const item of items) {
          if (item && typeof item.Name === 'string') meta[item.Name] = item.Value;
        }

        const receipt = String(meta.MpesaReceiptNumber ?? '').trim().toUpperCase();
        const callbackAmount = Number(meta.Amount);
        const amountOk = Number.isInteger(callbackAmount) && callbackAmount === existing.amountKes;

        if (resultCode !== 0) {
          // Explicit failure from Safaricom: report the reason, regardless of
          // whether receipt metadata happened to be present.
          existing.status = 'failed';
          existing.resultDesc = String(cb.ResultDesc ?? `Payment failed (ResultCode ${resultCode})`);
        } else if (receipt && amountOk) {
          existing.status = 'success';
          existing.receipt = receipt;
          existing.resultDesc = String(cb.ResultDesc ?? 'Payment received');
        } else {
          existing.status = 'failed';
          if (!receipt) existing.resultDesc = 'Payment callback had no receipt code';
          else existing.resultDesc = `Amount mismatch: requested ${existing.amountKes} KES, callback said ${Number.isInteger(callbackAmount) ? callbackAmount : 'missing'} KES`;
        }
        payments.set(checkoutId, existing);
        prunePayments(payments, now);
        // Safaricom only needs a 200 with ResultCode 0 to stop retrying.
        return sendJson(res, 200, { ResultCode: 0, ResultDesc: 'Accepted' });
      }

      // Everything below is a till request and needs the API token.
      const c = readConfig();
      if (!tokenMatches(req.headers['x-mpesa-token'], c.apiToken)) {
        return sendJson(res, c.apiToken ? 401 : 503, {
          ok: false,
          error: c.apiToken ? 'Invalid or missing M-Pesa API token' : 'MPESA_API_TOKEN is not set on the server',
        });
      }

      if (req.method === 'POST' && route === '/stk-push') {
        if (!darajaConfigured(c)) {
          return sendJson(res, 503, { ok: false, error: 'M-Pesa Daraja service is not configured on the server' });
        }
        const body = await readJsonBody(req);
        const phone = normalizeKenyanPhone(body?.phone);
        if (!phone) {
          return sendJson(res, 400, { ok: false, error: 'Enter a valid Kenyan phone number (07…, 01… or 2547…)' });
        }
        const amountKes = Number(body?.amountKes);
        if (!Number.isInteger(amountKes) || amountKes < 1 || amountKes > MAX_AMOUNT_KES) {
          return sendJson(res, 400, { ok: false, error: `Amount must be a whole number of KES from 1 to ${MAX_AMOUNT_KES}` });
        }
        const accountRef = String(body?.accountRef ?? 'Wakulima').trim().slice(0, 12) || 'Wakulima';
        const description = String(body?.description ?? 'Wakulima sale').trim().slice(0, 40) || 'Wakulima sale';
        const timestamp = nairobiTimestamp();
        const payload = {
          BusinessShortCode: c.shortcode,
          Password: stkPassword(c.shortcode, c.passkey, timestamp),
          Timestamp: timestamp,
          TransactionType: c.transactionType,
          Amount: amountKes,
          PartyA: phone,
          PartyB: c.shortcode,
          PhoneNumber: phone,
          CallBackURL: callbackUrlWithSecret(c.callbackUrl, c.callbackSecret),
          AccountReference: accountRef,
          TransactionDesc: description,
        };

        const result = await darajaPost(c, fetchImpl, tokenCache, '/mpesa/stkpush/v1/processrequest', payload);
        if (String(result.ResponseCode ?? '') !== '0' || typeof result.CheckoutRequestID !== 'string') {
          return sendJson(res, 502, {
            ok: false,
            error: result.errorMessage || result.ResponseDescription || 'Safaricom rejected the STK push',
          });
        }
        payments.set(result.CheckoutRequestID, {
          status: 'pending',
          receipt: null,
          amountKes,
          phone,
          resultDesc: '',
          createdAt: Date.now(),
        });
        prunePayments(payments);
        return sendJson(res, 200, {
          ok: true,
          checkoutRequestId: result.CheckoutRequestID,
          merchantRequestId: result.MerchantRequestID ?? null,
          customerMessage: result.CustomerMessage ?? 'Enter your M-Pesa PIN on your phone to complete payment',
        });
      }

      if (req.method === 'GET' && route.startsWith('/status/')) {
        const checkoutId = decodeURIComponent(route.slice('/status/'.length));
        if (!checkoutId) return sendJson(res, 400, { ok: false, error: 'Missing checkout request id' });
        let rec = payments.get(checkoutId);
        if (!rec) {
          // Unknown id: do not call Daraja, just report unknown.
          return sendJson(res, 404, { ok: false, error: 'Unknown M-Pesa checkout id' });
        }
        if (rec.status === 'pending' && darajaConfigured(c)) {
          // Callback may be delayed or lost (e.g. callback URL unreachable).
          // Query Daraja to detect an explicit failure; a success still waits
          // for the callback because only the callback carries the receipt code.
          try {
            const timestamp = nairobiTimestamp();
            const query = await darajaPost(c, fetchImpl, tokenCache, '/mpesa/stkpushquery/v1/query', {
              BusinessShortCode: c.shortcode,
              Password: stkPassword(c.shortcode, c.passkey, timestamp),
              Timestamp: timestamp,
              CheckoutRequestID: checkoutId,
            });
            const processing = query?.errorCode === '500.001.1001' ||
              /being processed/i.test(String(query?.errorMessage ?? ''));
            if (!processing && query && query.ResultCode !== undefined && String(query.ResultCode) !== '0') {
              rec.status = 'failed';
              rec.resultDesc = String(query.ResultDesc ?? query.errorMessage ?? 'Payment failed');
              payments.set(checkoutId, rec);
            }
          } catch {
            // Query is best-effort; leave the payment pending for the callback.
          }
        }
        return sendJson(res, 200, {
          ok: true,
          checkoutRequestId: checkoutId,
          status: rec.status,
          receipt: rec.receipt,
          amountKes: rec.amountKes,
          phone: rec.phone,
          resultDesc: rec.resultDesc,
        });
      }

      return sendJson(res, 404, { ok: false, error: `No route: ${req.method} ${url.pathname}` });
    } catch (err) {
      const status = err?.status ?? 500;
      if (status >= 500) console.error('mpesa service error:', err?.message ?? err);
      return sendJson(res, status, { ok: false, error: String((err && err.message) || err) });
    }
  });

  return new Promise(resolve => {
    server.listen(port, '0.0.0.0', () => {
      const actual = server.address().port;
      if (typeof process.env.WAKULIMA_SERVER_QUIET === 'undefined') {
        const c = readConfig();
        console.log(
          `Wakulima M-Pesa Daraja service: http://0.0.0.0:${actual} ` +
            `(env: ${c.env}, configured: ${darajaConfigured(c) && Boolean(c.apiToken)})`
        );
      }
      resolve({ server, port: actual });
    });
  });
}

// CLI entry: `node server/mpesa/daraja-server.mjs` (tests import startMpesaServer).
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  const port = Number(process.env.PORT ?? 8789);
  const { server } = await startMpesaServer({ port });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
