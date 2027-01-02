import { useState, useEffect, createContext, useContext } from 'react';
import { login as apiLogin, logout as apiLogout, getSession as apiGetSession } from '@/lib/auth-api';
import type { AuthUser } from '@/lib/auth-api';
import type { LocalUser } from '@/lib/backend';
import {
  getSession,
  setServerSessionUser,
  setSession,
  signInWithPin,
} from '@/lib/auth';

interface AuthContextType {
  user: LocalUser | null;
  loading: boolean;
  needsSetup: boolean;
  signIn: (email: string, password: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  signInWithPin: (userId: string, pin: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function toLocalUser(u: AuthUser): LocalUser {
  return { id: u.id, email: u.email, full_name: u.full_name, role: u.role as LocalUser['role'] };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<LocalUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await apiGetSession();
      if (cancelled) return;
      if (session?.user) {
        const signedInUser = toLocalUser(session.user);
        setServerSessionUser(signedInUser);
        setUser(signedInUser);
        setNeedsSetup(false);
      } else {
        const localUser = getSession();
        setServerSessionUser(null);
        setUser(localUser);
        setNeedsSetup(false);
      }
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, []);

  const signIn = async (email: string, password: string) => {
    try {
      const session = await apiLogin(email, password);
      const signedInUser = toLocalUser(session.user);
      setServerSessionUser(signedInUser);
      setUser(signedInUser);
      setNeedsSetup(false);
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Sign in failed' };
    }
  };

  const signInWithLocalPin = async (userId: string, pin: string) => {
    const localUser = signInWithPin(userId, pin);
    if (!localUser) {
      return { ok: false as const, error: 'Incorrect PIN or account locked' };
    }
    setServerSessionUser(null);
    setUser(localUser);
    setNeedsSetup(false);
    return { ok: true as const };
  };

  const signOut = async () => {
    try { await apiLogout(); } catch { /* ignore */ }
    setSession(null);
    setServerSessionUser(null);
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{
      user,
      loading,
      needsSetup,
      signIn,
      signInWithPin: signInWithLocalPin,
      signOut,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) throw new Error('useAuth must be used within an AuthProvider');
  return context;
}
