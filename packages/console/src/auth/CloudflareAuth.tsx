import React, { createContext, useContext, useState, useEffect } from 'react';
import type { AuthUser } from '../api/types.js';
import { ACT_AS_KEY, type Whoami } from './access-gate.js';

interface AuthContextType {
  user: AuthUser;
  activeRole: 'viewer' | 'operator' | 'approver' | 'admin';
  setActiveRole: (role: 'viewer' | 'operator' | 'approver' | 'admin') => void;
  isLoading: boolean;
  hasRole: (required: 'viewer' | 'operator' | 'approver' | 'admin') => boolean;
  /** S9: the factory's own whoami answer; undefined until it arrives or when signed out. */
  whoami?: Whoami;
  actAs: string | null;
  setActAs: (principal: string | null) => void;
}

// S9: no anonymous viewer. Until the control plane confirms who the caller is (/api/auth/me → /api/v1/whoami) the
// person holds no role; with no grant they see the no-access screen. The control plane enforces every call (§6.12 A2).
const ANONYMOUS: AuthUser = {
  email: '',
  name: 'Not signed in',
  roles: [],
  provider: 'none',
};

export const AuthContext = createContext<AuthContextType>({
  user: ANONYMOUS,
  activeRole: 'viewer',
  setActiveRole: () => {},
  isLoading: false,
  hasRole: () => false,
  actAs: null,
  setActAs: () => {},
});

export type ConsoleRole = 'viewer' | 'operator' | 'approver' | 'admin';

export function resolveActiveRole(
  roles: readonly string[],
  prev: ConsoleRole,
  preserveExisting: boolean,
): ConsoleRole {
  const first = roles[0];
  const fallback: ConsoleRole = roles.includes('admin')
    ? 'admin'
    : first === 'operator' || first === 'approver' || first === 'admin'
      ? first
      : 'viewer';
  if (!preserveExisting) return fallback;
  if (roles.includes('admin')) return prev;
  if (roles.includes(prev) || (prev === 'viewer' && roles.length > 0)) return prev;
  return fallback;
}

export interface IdentityApplyTarget {
  onIdentity: (user: AuthUser, whoami: Whoami, roles: string[]) => void;
  onCleared: () => void;
  onSettled: () => void;
  onError?: (err: unknown) => void;
}

/** Monotonic, abortable loader for `/api/auth/me`: clears state on 401/403/404, keeps prior state on 5xx/network blips. */
export function createIdentityLoader(
  fetchImpl: typeof fetch,
  getActAs: () => string | null,
  target: IdentityApplyTarget,
) {
  let disposed = false;
  let seq = 0;
  let activeAbort: AbortController | null = null;

  async function load(): Promise<void> {
    if (disposed) return;
    const mySeq = ++seq;
    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    try {
      const asWho = getActAs();
      const res = await fetchImpl('/api/auth/me', {
        ...(asWho ? { headers: { 'x-factory-act-as': asWho } } : {}),
        signal: controller.signal,
      });
      if (disposed || mySeq !== seq) return;
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        target.onCleared();
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (disposed || mySeq !== seq || !data || !data.user) return;
      const nextWho: Whoami = data.whoami ?? { actor: data.user.actor, roles: data.user.roles };
      const roles: string[] = Array.isArray(nextWho.roles) ? nextWho.roles : data.user.roles ?? [];
      target.onIdentity({ ...data.user, roles }, nextWho, roles);
    } catch (err) {
      if (disposed || mySeq !== seq) return;
      if (err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError') return;
      target.onError?.(err);
    } finally {
      if (!disposed && mySeq === seq) {
        activeAbort = null;
        target.onSettled();
      }
    }
  }

  function dispose(): void {
    disposed = true;
    seq += 1;
    activeAbort?.abort();
    activeAbort = null;
  }

  return { load, dispose };
}

export const CloudflareAuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthUser>(ANONYMOUS);
  const [activeRole, setActiveRole] = useState<ConsoleRole>('viewer');
  const [isLoading, setIsLoading] = useState(true);
  const [whoami, setWhoami] = useState<Whoami | undefined>(undefined);
  const [actAs, setActAsState] = useState<string | null>(() => (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(ACT_AS_KEY) : null));
  const setActAs = (p: string | null) => {
    if (p) sessionStorage.setItem(ACT_AS_KEY, p);
    else sessionStorage.removeItem(ACT_AS_KEY);
    setActAsState(p);
    window.location.reload(); // every view reloads as the chosen person
  };

  useEffect(() => {
    let hasLoaded = false;
    const loader = createIdentityLoader(
      fetch,
      () => sessionStorage.getItem(ACT_AS_KEY),
      {
        onIdentity: (nextUser, nextWho, roles) => {
          setUser(nextUser);
          setWhoami(nextWho);
          setActiveRole((prev) => resolveActiveRole(roles, prev, hasLoaded));
          hasLoaded = true;
        },
        onCleared: () => {
          hasLoaded = false;
          setUser(ANONYMOUS);
          setWhoami(undefined);
          setActiveRole('viewer');
        },
        onSettled: () => setIsLoading(false),
        onError: (err) => console.warn('Could not fetch /api/auth/me; showing nothing until the factory answers:', err),
      },
    );
    void loader.load();
    const onStale = () => {
      void loader.load();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void loader.load();
    };
    window.addEventListener('factory-grants-stale', onStale);
    document.addEventListener('visibilitychange', onVisible);
    const interval = window.setInterval(onVisible, 60_000);
    return () => {
      loader.dispose();
      window.removeEventListener('factory-grants-stale', onStale);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(interval);
    };
  }, []);

  const hasRole = (required: 'viewer' | 'operator' | 'approver' | 'admin') => {
    if (!user.roles.length) return false; // S9: no role, no button
    if (activeRole === 'admin') return true;
    if (required === 'viewer') return true;
    if (required === 'operator') return activeRole === 'operator';
    if (required === 'approver') return activeRole === 'approver';
    return (activeRole as string) === required;
  };

  return (
    <AuthContext.Provider value={{ user, activeRole, setActiveRole, isLoading, hasRole, whoami, actAs, setActAs }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
