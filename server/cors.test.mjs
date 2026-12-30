import { describe, it, expect, afterEach } from 'vitest';
import { applyCors } from './cors.mjs';

/**
 * Regression tests for the deployment bug found when the full stack first ran
 * with ALLOWED_ORIGINS set (as the cloud runbook requires): /health checks and
 * other non-browser calls carry no Origin header and were rejected, so the
 * backup-receiver container went permanently unhealthy.
 */

function fakeRes() {
  const headers = {};
  return {
    headers,
    setHeader: (k, v) => { headers[k.toLowerCase()] = v; },
  };
}

const saved = process.env.ALLOWED_ORIGINS;
afterEach(() => {
  if (saved === undefined) delete process.env.ALLOWED_ORIGINS;
  else process.env.ALLOWED_ORIGINS = saved;
});

describe('applyCors', () => {
  it('allows non-browser requests with no Origin even when an allow-list is set', () => {
    process.env.ALLOWED_ORIGINS = 'https://shop.example';
    const res = fakeRes();
    expect(applyCors({ headers: {} }, res)).toBe(true);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows a listed browser Origin and sets the CORS header', () => {
    process.env.ALLOWED_ORIGINS = 'https://shop.example, http://localhost:8080';
    const res = fakeRes();
    expect(applyCors({ headers: { origin: 'https://shop.example' } }, res)).toBe(true);
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.example');
  });

  it('rejects an unlisted browser Origin without CORS headers', () => {
    process.env.ALLOWED_ORIGINS = 'https://shop.example';
    const res = fakeRes();
    expect(applyCors({ headers: { origin: 'https://evil.example' } }, res)).toBe(false);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows any Origin when the allow-list is unset or *', () => {
    delete process.env.ALLOWED_ORIGINS;
    const res1 = fakeRes();
    expect(applyCors({ headers: { origin: 'http://192.168.1.20:8080' } }, res1)).toBe(true);
    expect(res1.headers['access-control-allow-origin']).toBe('http://192.168.1.20:8080');

    process.env.ALLOWED_ORIGINS = '*';
    const res2 = fakeRes();
    expect(applyCors({ headers: { origin: 'http://192.168.1.20:8080' } }, res2)).toBe(true);
    expect(res2.headers['access-control-allow-origin']).toBe('http://192.168.1.20:8080');
  });
});
