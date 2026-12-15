import { ROUTES } from '@/app/routes';
import { setTokenGetter, setUnauthorizedHandler } from '@/shared/api/client';

/**
 * The master (platform owner) session, wired into the shared HTTP client.
 *
 * Every protected /master and /hospital-tenants request carries the master
 * token (the backend rejects them without it), and a 401 from one of them ends
 * the session instead of leaving the dashboard behind a stale localStorage flag.
 */

export const MASTER_TOKEN_KEY = 'hms_master_token';
export const MASTER_SESSION_KEYS = [
  'hms_master_auth',
  'hms_master_role',
  'hms_master_name',
  'hms_master_email',
] as const;

/** Served before the backend's auth check: no token needed. */
const PUBLIC_MASTER_PATHS = ['/master/login', '/master/forgot-password', '/master/reset-password'];

function pathOf(url: string | undefined): string {
  if (!url) return '';
  const path = url.split(/[?#]/)[0] ?? '';
  return path.startsWith('/') ? path : `/${path}`;
}

export function isProtectedMasterEndpoint(url: string | undefined): boolean {
  const path = pathOf(url);
  const isMasterApi =
    path === '/master' ||
    path.startsWith('/master/') ||
    path === '/hospital-tenants' ||
    path.startsWith('/hospital-tenants/');
  return isMasterApi && !PUBLIC_MASTER_PATHS.includes(path);
}

/** Expiry (seconds since epoch) of a JWT, or null if it is not a readable JWT. */
function jwtExpiry(token: string): number | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === 'number' ? exp : null;
  } catch {
    return null;
  }
}

let sessionGeneration = 0;
const requestGenerations = new WeakMap<object, number>();

export function setMasterSession(session: {
  token: string;
  role: string;
  name: string;
  email: string;
}): void {
  sessionGeneration += 1;
  if (typeof window === 'undefined') return;
  localStorage.setItem('hms_master_auth', 'true');
  localStorage.setItem(MASTER_TOKEN_KEY, session.token);
  localStorage.setItem('hms_master_role', session.role);
  localStorage.setItem('hms_master_name', session.name);
  localStorage.setItem('hms_master_email', session.email.trim().toLowerCase());
}

export function clearMasterSession(): void {
  sessionGeneration += 1;
  if (typeof window === 'undefined') return;
  [MASTER_TOKEN_KEY, ...MASTER_SESSION_KEYS].forEach((k) => localStorage.removeItem(k));
}

/** The master token, if it is a well-formed, unexpired JWT. A stale one is cleared. */
export function getMasterToken(): string | null {
  if (typeof window === 'undefined') return null;
  const token = localStorage.getItem(MASTER_TOKEN_KEY);
  if (!token) return null;
  const exp = jwtExpiry(token);
  if (exp !== null && exp * 1000 > Date.now()) return token;
  clearMasterSession();
  return null;
}

let registered = false;

/** Call once at startup, before any request is made. */
export function registerMasterSession(): void {
  if (registered) return;
  registered = true;

  setTokenGetter((config) => {
    if (!isProtectedMasterEndpoint(config.url)) return null;
    const token = getMasterToken();
    requestGenerations.set(config, sessionGeneration);
    return token;
  });

  setUnauthorizedHandler((url, sentToken, config) => {
    if (!isProtectedMasterEndpoint(url)) return;

    const requestGen = config ? requestGenerations.get(config) : undefined;
    if (requestGen !== undefined && requestGen !== sessionGeneration) {
      return;
    }

    const activeToken =
      typeof window !== 'undefined' ? localStorage.getItem(MASTER_TOKEN_KEY) : null;
    if (sentToken !== activeToken) {
      return;
    }

    clearMasterSession();
    if (typeof window !== 'undefined' && window.location.pathname !== ROUTES.masterLogin) {
      window.location.assign(ROUTES.masterLogin);
    }
  });
}
