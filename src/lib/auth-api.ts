const AUTH_URL_KEY = 'wakulima-auth-url';

export function getAuthUrl(): string {
  try {
    const v = localStorage.getItem(AUTH_URL_KEY);
    if (v) return v.trim().replace(/\/+$/, '');
  } catch {
    // ignore
  }
  try {
    // Fall back to the configured sync server, then same origin.
    const syncRaw = localStorage.getItem('wakulima-sync-url');
    if (syncRaw) return syncRaw.trim().replace(/\/+$/, '');
  } catch {
    // ignore
  }
  return typeof window !== 'undefined' ? window.location.origin : '';
}

export function configureAuth(url: string): void {
  localStorage.setItem(AUTH_URL_KEY, url.trim().replace(/\/+$/, ''));
}

export interface AuthUser {
  id: string;
  email: string;
  full_name: string;
  role: string;
}

export interface AuthShop {
  id: string;
  name: string;
}

export interface AuthSession {
  user: AuthUser;
  shop: AuthShop;
}

async function request(path: string, options: RequestInit = {}): Promise<any> {
  const base = getAuthUrl();
  const res = await fetch(`${base}${path}`, {
    ...options,
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

export async function login(email: string, password: string): Promise<AuthSession> {
  const data = await request('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
  return { user: data.user, shop: data.shop };
}

export async function logout(): Promise<void> {
  await request('/auth/logout', { method: 'POST' });
}

export async function getSession(): Promise<AuthSession | null> {
  try {
    const data = await request('/auth/me', { method: 'GET' });
    if (!data?.user || !data?.shop) return null;
    return { user: data.user, shop: data.shop };
  } catch {
    return null;
  }
}

export async function bootstrap(input: { bootstrap_token: string; shop_name: string; email: string; full_name: string; password: string }): Promise<AuthSession> {
  const data = await request('/auth/bootstrap', { method: 'POST', body: JSON.stringify(input) });
  return { user: data.user, shop: data.shop };
}

export async function createInvite(input: { email: string; role: string }): Promise<{ email: string; role: string; link: string }> {
  const data = await request('/auth/invites', { method: 'POST', body: JSON.stringify(input) });
  return data.invite;
}

export async function acceptInvite(input: { token: string; password: string; full_name?: string }): Promise<AuthSession> {
  const data = await request('/auth/invites/accept', { method: 'POST', body: JSON.stringify(input) });
  return { user: data.user, shop: data.shop };
}

export async function changePassword(current_password: string, new_password: string): Promise<void> {
  await request('/auth/change-password', { method: 'POST', body: JSON.stringify({ current_password, new_password }) });
}

export async function requestPasswordReset(user_id: string): Promise<{ link: string }> {
  const data = await request('/auth/password-reset/request', { method: 'POST', body: JSON.stringify({ user_id }) });
  return { link: data.reset.link };
}

export async function confirmPasswordReset(token: string, password: string): Promise<void> {
  await request('/auth/password-reset/confirm', { method: 'POST', body: JSON.stringify({ token, password }) });
}
