import crypto from 'node:crypto';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;

const rateBuckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start > windowMs) { b = { start: now, count: 0 }; rateBuckets.set(key, b); }
  b.count += 1;
  return b.count <= max;
}

function sha256(v) { return crypto.createHash('sha256').update(String(v)).digest('hex'); }
function randomToken() { return crypto.randomBytes(32).toString('base64url'); }

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => err ? reject(err) : resolve(key));
  });
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, saltB64, keyB64] = stored.split('$');
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(keyB64, 'base64');
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => err ? reject(err) : resolve(key));
  });
  return crypto.timingSafeEqual(derived, expected);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (!k) continue;
    try { out[k] = decodeURIComponent(v.join('=')); } catch { out[k] = v.join('='); }
  }
  return out;
}

function setSessionCookie(res, token, secure) {
  const parts = [`wakulima_session=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`];
  if (secure) parts.push('Secure');
  res.setHeader('set-cookie', parts.join('; '));
}

function clearSessionCookie(res, secure) {
  const parts = ['wakulima_session=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  res.setHeader('set-cookie', parts.join('; '));
}

async function getSession(req, pool) {
  const cookies = parseCookies(req);
  const token = cookies.wakulima_session;
  if (!token) return null;
  const { rows } = await pool.query(
    `select s.id as session_id, s.user_id, s.shop_id, s.expires_at, s.revoked_at,
            u.email, u.full_name, u.role, u.status, sh.name as shop_name
     from sessions s join users u on u.id=s.user_id join shops sh on sh.id=s.shop_id
     where s.token_hash=$1`,
    [sha256(token)]
  );
  const r = rows[0];
  if (!r || r.revoked_at || new Date(r.expires_at) <= new Date() || r.status !== 'active') return null;
  await pool.query('update sessions set last_seen_at=now() where id=$1', [r.session_id]);
  return {
    session_id: r.session_id,
    user: { id: r.user_id, email: r.email, full_name: r.full_name, role: r.role },
    shop: { id: r.shop_id, name: r.shop_name },
  };
}

function requireSession(sess, sendJson) {
  if (!sess) { sendJson(401, { ok: false, error: 'Not signed in' }); return false; }
  return true;
}

function requireRole(sess, roles, sendJson) {
  if (!requireSession(sess, sendJson)) return false;
  if (!roles.includes(sess.user.role)) { sendJson(403, { ok: false, error: 'Insufficient role' }); return false; }
  return true;
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => { size += c.length; if (size > 1_000_000) { reject(new Error('Body too large')); return; } chunks.push(c); });
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Invalid JSON')); } });
    req.on('error', reject);
  });
}

export async function handleAuth(req, res, url, sendJson, pool, config) {
  const secure = !!config.secureCookies;
  const bootstrapToken = config.bootstrapToken;
  const path = url.pathname;

  // POST /auth/bootstrap  (owner creates first shop+user; requires bootstrap token)
  if (req.method === 'POST' && path === '/auth/bootstrap') {
    const body = await readBody(req);
    const provided = typeof body?.bootstrap_token === 'string' ? body.bootstrap_token.trim() : '';
    if (!bootstrapToken || !provided || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(bootstrapToken))) {
      return sendJson(403, { ok: false, error: 'Bootstrap token rejected' });
    }
    const { rows: shopCount } = await pool.query('select count(*)::int as n from shops');
    if (shopCount[0].n > 0) return sendJson(409, { ok: false, error: 'Shop already bootstrapped' });
    const name = String(body?.shop_name ?? 'My Shop').trim() || 'My Shop';
    const email = String(body?.email ?? '').trim().toLowerCase();
    const fullName = String(body?.full_name ?? 'Owner').trim() || 'Owner';
    const password = String(body?.password ?? '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(400, { ok: false, error: 'Valid email required' });
    if (password.length < 8) return sendJson(400, { ok: false, error: 'Password must be at least 8 characters' });
    const { rows: shopRows } = await pool.query('insert into shops (name) values ($1) returning id, name', [name]);
    const shop = shopRows[0];
    const ph = await hashPassword(password);
    const { rows: userRows } = await pool.query(
      `insert into users (shop_id, email, full_name, role, status, password_hash, password_changed_at)
       values ($1,$2,$3,'owner','active',$4,now()) returning id, email, full_name, role`,
      [shop.id, email, fullName, ph]
    );
    const user = userRows[0];
    const token = randomToken();
    await pool.query(
      `insert into sessions (user_id, shop_id, token_hash, expires_at) values ($1,$2,$3,$4)`,
      [user.id, shop.id, sha256(token), new Date(Date.now() + SESSION_TTL_MS)]
    );
    setSessionCookie(res, token, secure);
    return sendJson(201, { ok: true, user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role }, shop: { id: shop.id, name: shop.name } });
  }

  // POST /auth/login
  if (req.method === 'POST' && path === '/auth/login') {
    const body = await readBody(req);
    const email = String(body?.email ?? '').trim().toLowerCase();
    const password = String(body?.password ?? '');
    const ip = req.socket?.remoteAddress ?? 'unknown';
    if (!rateLimit(`login:${ip}:${email}`, 10, 15 * 60 * 1000)) {
      return sendJson(429, { ok: false, error: 'Too many attempts. Try again later.' });
    }
    const { rows } = await pool.query(
      `select u.id, u.shop_id, u.email, u.full_name, u.role, u.status, u.password_hash,
              sh.name as shop_name
       from users u join shops sh on sh.id=u.shop_id
       where u.email=$1`,
      [email]
    );
    const r = rows[0];
    if (!r || r.status !== 'active' || !(await verifyPassword(password, r.password_hash))) {
      return sendJson(401, { ok: false, error: 'Invalid email or password' });
    }
    const token = randomToken();
    await pool.query(
      `insert into sessions (user_id, shop_id, token_hash, expires_at, user_agent, ip)
       values ($1,$2,$3,$4,$5,$6)`,
      [r.id, r.shop_id, sha256(token), new Date(Date.now() + SESSION_TTL_MS), req.headers['user-agent'] ?? null, ip]
    );
    await pool.query('update users set last_login_at=now() where id=$1', [r.id]);
    setSessionCookie(res, token, secure);
    return sendJson(200, { ok: true, user: { id: r.id, email: r.email, full_name: r.full_name, role: r.role }, shop: { id: r.shop_id, name: r.shop_name } });
  }

  // GET /auth/me
  if (req.method === 'GET' && path === '/auth/me') {
    const sess = await getSession(req, pool);
    if (!sess) return sendJson(401, { ok: false, error: 'Not signed in' });
    return sendJson(200, { ok: true, user: sess.user, shop: sess.shop });
  }

  // POST /auth/logout
  if (req.method === 'POST' && path === '/auth/logout') {
    const sess = await getSession(req, pool);
    if (sess) await pool.query('update sessions set revoked_at=now() where id=$1', [sess.session_id]);
    clearSessionCookie(res, secure);
    return sendJson(200, { ok: true });
  }

  // POST /auth/invites  (admin/owner creates an invite)
  if (req.method === 'POST' && path === '/auth/invites') {
    const sess = await getSession(req, pool);
    if (!requireRole(sess, ['owner','admin'], sendJson)) return;
    const body = await readBody(req);
    const email = String(body?.email ?? '').trim().toLowerCase();
    const role = String(body?.role ?? 'cashier');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(400, { ok: false, error: 'Valid email required' });
    if (!['admin','manager','cashier'].includes(role)) return sendJson(400, { ok: false, error: 'Invalid role' });
    const token = randomToken();
    await pool.query(
      `insert into invites (shop_id, email, role, token_hash, created_by, expires_at)
       values ($1,$2,$3,$4,$5,$6)`,
      [sess.shop.id, email, role, sha256(token), sess.user.id, new Date(Date.now() + INVITE_TTL_MS)]
    );
    const link = `${config.appOrigin}/app/invite?token=${encodeURIComponent(token)}`;
    return sendJson(201, { ok: true, invite: { email, role, expires_in_hours: 72, link } });
  }

  // POST /auth/invites/accept
  if (req.method === 'POST' && path === '/auth/invites/accept') {
    const body = await readBody(req);
    const token = String(body?.token ?? '').trim();
    const password = String(body?.password ?? '');
    const fullName = String(body?.full_name ?? '').trim();
    if (!token) return sendJson(400, { ok: false, error: 'Invite token required' });
    if (password.length < 8) return sendJson(400, { ok: false, error: 'Password must be at least 8 characters' });
    const { rows } = await pool.query(
      `select id, shop_id, email, role, expires_at, used_at from invites where token_hash=$1`,
      [sha256(token)]
    );
    const inv = rows[0];
    if (!inv || inv.used_at || new Date(inv.expires_at) <= new Date()) {
      return sendJson(400, { ok: false, error: 'Invite is invalid or expired' });
    }
    const { rows: existing } = await pool.query('select id from users where shop_id=$1 and email=$2', [inv.shop_id, inv.email]);
    if (existing.length) return sendJson(409, { ok: false, error: 'A user with that email already exists' });
    const ph = await hashPassword(password);
    const name = fullName || inv.email.split('@')[0];
    const { rows: userRows } = await pool.query(
      `insert into users (shop_id, email, full_name, role, status, password_hash, password_changed_at)
       values ($1,$2,$3,$4,'active',$5,now()) returning id, email, full_name, role`,
      [inv.shop_id, inv.email, name, inv.role, ph]
    );
    const user = userRows[0];
    await pool.query('update invites set used_at=now() where id=$1', [inv.id]);
    const { rows: shopRows } = await pool.query('select name from shops where id=$1', [inv.shop_id]);
    const sessionToken = randomToken();
    await pool.query(
      `insert into sessions (user_id, shop_id, token_hash, expires_at) values ($1,$2,$3,$4)`,
      [user.id, inv.shop_id, sha256(sessionToken), new Date(Date.now() + SESSION_TTL_MS)]
    );
    setSessionCookie(res, sessionToken, secure);
    return sendJson(201, { ok: true, user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role }, shop: { id: inv.shop_id, name: shopRows[0]?.name } });
  }

  // POST /auth/change-password
  if (req.method === 'POST' && path === '/auth/change-password') {
    const sess = await getSession(req, pool);
    if (!requireSession(sess, sendJson)) return;
    const body = await readBody(req);
    const current = String(body?.current_password ?? '');
    const next = String(body?.new_password ?? '');
    if (next.length < 8) return sendJson(400, { ok: false, error: 'New password must be at least 8 characters' });
    const { rows } = await pool.query('select password_hash from users where id=$1', [sess.user.id]);
    if (!(await verifyPassword(current, rows[0]?.password_hash))) {
      return sendJson(400, { ok: false, error: 'Current password is incorrect' });
    }
    const ph = await hashPassword(next);
    await pool.query('update users set password_hash=$1, password_changed_at=now() where id=$2', [ph, sess.user.id]);
    await pool.query('update sessions set revoked_at=now() where user_id=$1 and id<>$2', [sess.user.id, sess.session_id]);
    return sendJson(200, { ok: true });
  }

  // POST /auth/password-reset/request  (admin issues reset for a user)
  if (req.method === 'POST' && path === '/auth/password-reset/request') {
    const sess = await getSession(req, pool);
    if (!requireRole(sess, ['owner','admin'], sendJson)) return;
    const body = await readBody(req);
    const userId = String(body?.user_id ?? '').trim();
    const { rows } = await pool.query('select id, shop_id, email from users where id=$1 and shop_id=$2', [userId, sess.shop.id]);
    const u = rows[0];
    if (!u) return sendJson(404, { ok: false, error: 'User not found' });
    const token = randomToken();
    await pool.query(
      `insert into password_resets (user_id, token_hash, expires_at) values ($1,$2,$3)`,
      [u.id, sha256(token), new Date(Date.now() + RESET_TTL_MS)]
    );
    const link = `${config.appOrigin}/app/reset-password?token=${encodeURIComponent(token)}`;
    return sendJson(201, { ok: true, reset: { user_id: u.id, email: u.email, expires_in_minutes: 60, link } });
  }

  // POST /auth/password-reset/confirm
  if (req.method === 'POST' && path === '/auth/password-reset/confirm') {
    const body = await readBody(req);
    const token = String(body?.token ?? '').trim();
    const password = String(body?.password ?? '');
    if (!token) return sendJson(400, { ok: false, error: 'Reset token required' });
    if (password.length < 8) return sendJson(400, { ok: false, error: 'Password must be at least 8 characters' });
    const { rows } = await pool.query(
      `select id, user_id, expires_at, used_at from password_resets where token_hash=$1`,
      [sha256(token)]
    );
    const r = rows[0];
    if (!r || r.used_at || new Date(r.expires_at) <= new Date()) {
      return sendJson(400, { ok: false, error: 'Reset token is invalid or expired' });
    }
    const ph = await hashPassword(password);
    await pool.query('update users set password_hash=$1, password_changed_at=now(), status=\'active\' where id=$2', [ph, r.user_id]);
    await pool.query('update password_resets set used_at=now() where id=$1', [r.id]);
    await pool.query('update sessions set revoked_at=now() where user_id=$1', [r.user_id]);
    return sendJson(200, { ok: true });
  }

  return false;
}
