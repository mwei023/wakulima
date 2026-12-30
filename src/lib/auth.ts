import { newId } from '@/lib/ids';
import type { LocalUser } from '@/lib/backend';
import { createPinHash, isValidPin, verifyPinHash } from '@/lib/pinHash';
import { db } from '@/lib/db';

/**
 * Local till users and session.
 *
 * Users live in localStorage on this till (not synced): the PIN is a local
 * safeguard for admin actions, while the sync server keeps its own device
 * tokens. A replacement till restores business data from backup and creates
 * its admin PIN again.
 */

export interface StoredUser extends LocalUser {
  pin_hash: string;
  created_at: string;
  // Brute-force protection
  failed_attempts: number;
  locked_until: string | null;
}

const USERS_KEY = 'wakulima-users-v1';
const SESSION_KEY = 'wakulima-session';

function isStoredUser(u: unknown): u is StoredUser {
  const user = u as Partial<StoredUser> | null;
  return Boolean(
    user && typeof user.id === 'string' && typeof user.email === 'string' &&
    typeof user.full_name === 'string' && (user.role === 'admin' || user.role === 'cashier') &&
    typeof user.pin_hash === 'string'
    // failed_attempts / locked_until are defaulted by readUsers when absent,
    // so legacy users and older backups remain importable.
  );
}

function readUsers(): StoredUser[] {
  try {
    const raw = localStorage.getItem(USERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Backward-compat: legacy users lack failed_attempts/locked_until.
    return parsed.filter(isStoredUser).map(u => ({
      ...u,
      failed_attempts: u.failed_attempts ?? 0,
      locked_until: u.locked_until ?? null,
    }));
  } catch {
    return [];
  }
}

function writeUsers(users: StoredUser[]): void {
  localStorage.setItem(USERS_KEY, JSON.stringify(users));
}

function publicUser(user: StoredUser): LocalUser {
  return { id: user.id, email: user.email, full_name: user.full_name, role: user.role };
}

export function hasLocalUsers(): boolean {
  return readUsers().length > 0;
}

export function listLocalUsers(): LocalUser[] {
  return readUsers().map(publicUser);
}

/**
 * Users for the backup snapshot (hashed PINs only — never plaintext).
 * A replacement device restores them so the same profiles and PINs can log in.
 */
export function exportLocalUsersForBackup(): StoredUser[] {
  return readUsers();
}

/**
 * Replace this device's users from a trusted backup snapshot. This is only
 * called by the restore paths (already authorized) and by the fresh-device
 * recovery flow. It never signs anyone in: a PIN is still required.
 */
export function importLocalUsersFromBackup(users: unknown): number {
  if (!Array.isArray(users)) return 0;
  const valid = users.filter(isStoredUser).map(u => ({
    id: u.id,
    email: u.email,
    full_name: u.full_name,
    role: u.role,
    pin_hash: u.pin_hash,
    created_at: typeof u.created_at === 'string' ? u.created_at : new Date().toISOString(),
    failed_attempts: u.failed_attempts,
    locked_until: u.locked_until,
  }));
  if (valid.length === 0) return 0;
  if (!valid.some(u => u.role === 'admin')) {
    throw new Error('The backup users have no admin account — refusing to restore a shop without an admin');
  }
  writeUsers(valid);
  setSession(null);
  return valid.length;
}

export function getSession(): LocalUser | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { id?: unknown };
    if (!parsed || typeof parsed.id !== 'string') return null;
    const found = readUsers().find(u => u.id === parsed.id);
    return found ? publicUser(found) : null;
  } catch {
    return null;
  }
}

export function setSession(user: LocalUser | null): void {
  if (user) localStorage.setItem(SESSION_KEY, JSON.stringify({ id: user.id }));
  else localStorage.removeItem(SESSION_KEY);
}

export function getCurrentUser(): LocalUser | null {
  return getSession();
}

export function requireSignedIn(): LocalUser {
  const user = getSession();
  if (!user) throw new Error('Not signed in');
  return user;
}

export function requireRole(role: LocalUser['role']): LocalUser {
  const user = requireSignedIn();
  if (user.role !== role) {
    throw new Error(`${role === 'admin' ? 'Admin' : role} role required`);
  }
  return user;
}

export interface CreateUserInput {
  full_name: string;
  email: string;
  role: LocalUser['role'];
  pin: string;
}

export function createLocalUser(input: CreateUserInput): LocalUser {
  const users = readUsers();
  const name = input.full_name.trim();
  const email = input.email.trim().toLowerCase();
  if (!name) throw new Error('Name is required');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('A valid email is required');
  if (input.role !== 'admin' && input.role !== 'cashier') throw new Error('Invalid role');
  if (!isValidPin(input.pin)) throw new Error('PIN must be 4-8 digits');

  if (users.length === 0) {
    // The first account on a fresh till is always the admin.
    if (input.role !== 'admin') throw new Error('The first user must be an admin');
  } else {
    requireRole('admin');
  }
  if (users.some(u => u.email === email)) throw new Error('A user with that email already exists');

  const stored: StoredUser = {
    id: newId(),
    email,
    full_name: name,
    role: input.role,
    pin_hash: createPinHash(input.pin),
    created_at: new Date().toISOString(),
    failed_attempts: 0,
    locked_until: null,
  };
  users.push(stored);
  writeUsers(users);
  return publicUser(stored);
}

/** Verify a profile's PIN and return the public user on success. */
export function signInWithPin(userId: string, pin: string): LocalUser | null {
  const users = readUsers();
  const found = users.find(u => u.id === userId);
  const now = new Date().toISOString();

  // Lockout: reject before even checking the PIN if the account is locked.
  if (found && found.locked_until && new Date(found.locked_until) > new Date(now)) {
    // Still record the attempt audit but do not consume the hash comparison.
    void db.localAudit.add({
      id: newId(),
      user_id: userId,
      action: 'login_failed_locked',
      table_name: 'users',
      record_id: userId,
      old_values: null,
      new_values: { reason: 'account_locked', locked_until: found.locked_until },
      created_at: now,
    });
    return null;
  }
  if (!found || !verifyPinHash(pin, found.pin_hash)) {
    // Increment failure count and lock out after 5 failed attempts.
    if (found) {
      const attempts = (found.failed_attempts ?? 0) + 1;
      const locked_until = attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
      const updated = { ...found, failed_attempts: attempts, locked_until };
      const idx = users.findIndex(u => u.id === userId);
      if (idx >= 0) {
        users[idx] = updated;
        writeUsers(users);
      }
    }
    void db.localAudit.add({
      id: newId(),
      user_id: userId,
      action: 'login_failed',
      table_name: 'users',
      record_id: userId,
      old_values: null,
      new_values: { reason: found ? 'bad_pin' : 'unknown_user', attempts: found ? (found.failed_attempts ?? 0) + 1 : 0 },
      created_at: now,
    });
    return null;
  }

  // Success: reset failure counter and clear lockout.
  if ((found.failed_attempts ?? 0) > 0 || found.locked_until) {
    const updated = { ...found, failed_attempts: 0, locked_until: null };
    const idx = users.findIndex(u => u.id === userId);
    if (idx >= 0) {
      users[idx] = updated;
      writeUsers(users);
    }
  }
  void db.localAudit.add({
    id: newId(),
    user_id: found.id,
    action: 'login_success',
    table_name: 'users',
    record_id: found.id,
    old_values: null,
    new_values: { role: found.role },
    created_at: now,
  });
  const user = publicUser(found);
  setSession(user);
  return user;
}

/** Change the signed-in user's own PIN (self-service). */
export function changeLocalPin(userId: string, oldPin: string, newPin: string): void {
  const user = signInWithPin(userId, oldPin);
  if (!user) throw new Error('Current PIN is incorrect');
  if (!isValidPin(newPin)) throw new Error('PIN must be 4-8 digits');
  const users = readUsers();
  const target = users.find(u => u.id === userId);
  if (!target) throw new Error('User not found');
  target.pin_hash = createPinHash(newPin);
  target.failed_attempts = 0;
  target.locked_until = null;
  writeUsers(users);
  const now = new Date().toISOString();
  void db.localAudit.add({
    id: newId(),
    user_id: userId,
    action: 'pin_changed',
    table_name: 'users',
    record_id: userId,
    old_values: null,
    new_values: {},
    created_at: now,
  });
}

/** Idle auto-lock: clear the session if it has been idle longer than maxIdleMs. */
export function refreshSessionIdle(maxIdleMs: number): boolean {
  const user = getSession();
  if (!user) return false;
  const raw = localStorage.getItem('wakulima-session-idle-at');
  const lastActivity = raw ? new Date(raw).getTime() : 0;
  if (Date.now() - lastActivity > maxIdleMs) {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem('wakulima-session-idle-at');
    return false; // session expired
  }
  return true;
}

/** Record user activity to extend the idle session. */
export function touchSessionIdle(): void {
  localStorage.setItem('wakulima-session-idle-at', Date.now().toString());
}

export function resetLocalPin(userId: string, newPin: string): void {
  requireRole('admin');
  if (!isValidPin(newPin)) throw new Error('PIN must be 4-8 digits');
  const users = readUsers();
  const target = users.find(u => u.id === userId);
  if (!target) throw new Error('User not found');
  target.pin_hash = createPinHash(newPin);
  writeUsers(users);
}

export function deleteLocalUser(userId: string): void {
  const actor = requireRole('admin');
  if (actor.id === userId) throw new Error('You cannot delete your own account');
  const users = readUsers();
  const target = users.find(u => u.id === userId);
  if (!target) throw new Error('User not found');
  const remaining = users.filter(u => u.id !== userId);
  if (remaining.length === 0 || !remaining.some(u => u.role === 'admin')) {
    throw new Error('At least one admin account is required');
  }
  writeUsers(remaining);
}
