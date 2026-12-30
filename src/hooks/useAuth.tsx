import { useState, useEffect, createContext, useContext } from 'react';
import {
  getSession,
  setSession,
  signInWithPin,
  hasLocalUsers,
  touchSessionIdle,
  refreshSessionIdle,
} from '@/lib/auth';
import type { LocalUser } from '@/lib/backend';

interface AuthContextType {
  user: LocalUser | null;
  loading: boolean;
  /** True on a fresh till until the first admin account is created. */
  needsSetup: boolean;
  signIn: (userId: string, pin: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<LocalUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);

  useEffect(() => {
    // Never auto-authenticate: a fresh till must create its admin account.
    const existing = getSession();
    setUser(existing);
    setNeedsSetup(!hasLocalUsers());
    setLoading(false);

    // Idle auto-lock: 30 minutes of inactivity clears the session.
    const IDLE_MS = 30 * 60 * 1000;
    const onActivity = () => touchSessionIdle();
    window.addEventListener('mousemove', onActivity);
    window.addEventListener('keydown', onActivity);
    window.addEventListener('click', onActivity);
    const tick = setInterval(() => {
      if (!refreshSessionIdle(IDLE_MS)) {
        setSession(null);
        setUser(null);
      }
    }, 60_000);
    return () => {
      window.removeEventListener('mousemove', onActivity);
      window.removeEventListener('keydown', onActivity);
      window.removeEventListener('click', onActivity);
      clearInterval(tick);
    };
  }, []);

  const signIn = async (userId: string, pin: string) => {
    const found = signInWithPin(userId, pin);
    if (!found) return { ok: false as const, error: 'Incorrect PIN' };
    setUser(found);
    setNeedsSetup(false);
    return { ok: true as const };
  };

  const signOut = async () => {
    setSession(null);
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, loading, needsSetup, signIn, signOut }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
