/**
 * Shared CORS + preflight handling for the two LAN services.
 *
 * Both services are called from a BROWSER on a different origin (the till is a
 * PWA served from the dev server or a static host, the services live on the
 * shop PC). Every call carries JSON + a custom auth header, so it is a
 * non-simple request and the browser sends an OPTIONS preflight first. Without
 * these headers the fetch is blocked before it is ever sent — Node-based tests
 * cannot see that, which is why this file exists.
 *
 * ALLOWED_ORIGINS: comma-separated allow-list. Unset = allow any origin
 * (typical shop LAN). `*` also means any. When set, an unknown Origin is
 * rejected WITHOUT CORS headers, so the browser blocks it.
 *
 * Requests with NO Origin are always allowed: only browsers send Origin on
 * cross-origin calls, and they always send it when it matters. Server-side
 * callers (healthchecks, curl, recovery probes) have no Origin and must keep
 * working when an allow-list is set. Tokens — not CORS — guard the data.
 */

const DEFAULT_ALLOW_HEADERS = 'content-type, x-backup-token, x-device-token, x-admin-token, x-mpesa-token';
const DEFAULT_ALLOW_METHODS = 'GET, POST, OPTIONS';

function allowList() {
  const raw = (process.env.ALLOWED_ORIGINS ?? '').trim();
  if (!raw || raw === '*') return null; // null = any origin
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

/** Headers for any response; returns false when the origin is not allowed. */
export function applyCors(req, res) {
  const origin = req.headers.origin;
  const list = allowList();
  const allowed = !list || !origin || list.includes(origin);
  if (origin) {
    res.setHeader('vary', 'Origin');
    if (allowed) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('access-control-allow-credentials', 'true');
      res.setHeader('access-control-expose-headers', 'x-server-time');
    }
  } else if (!list) {
    // Non-browser clients (curl, Node tests) need no CORS, but advertising it
    // keeps probes honest about what the browser would receive.
    res.setHeader('access-control-allow-origin', '*');
  }
  // Chrome Private Network Access: a public HTTPS page calling a private
  // (192.168.x.x) address must be granted this explicitly.
  if (req.headers['access-control-request-private-network'] === 'true' && allowed) {
    res.setHeader('access-control-allow-private-network', 'true');
  }
  return allowed;
}

/** Answers an OPTIONS preflight. Returns true when the request was handled. */
export function handlePreflight(req, res) {
  if (req.method !== 'OPTIONS') return false;
  const allowed = applyCors(req, res);
  if (!allowed) {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Origin not allowed' }));
    return true;
  }
  res.writeHead(204, {
    'access-control-allow-methods': DEFAULT_ALLOW_METHODS,
    'access-control-allow-headers': DEFAULT_ALLOW_HEADERS,
    'access-control-allow-credentials': 'true',
    'access-control-max-age': '600',
  });
  res.end();
  return true;
}
