import axios, { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ROUTES } from '@/app/routes';
import {
  clearMasterSession,
  MASTER_SESSION_KEYS,
  MASTER_TOKEN_KEY,
  registerMasterSession,
  setMasterSession,
} from '@/features/master/masterSession';
import { apiClient } from '@/shared/api/client';

function makeJwt(sub: string): string {
  const payload = btoa(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).replace(
    /=+$/,
    '',
  );
  return `e30.${payload}.sig-${sub}`;
}

function make401Error(config: InternalAxiosRequestConfig): AxiosError {
  return new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, null, {
    status: 401,
    statusText: 'Unauthorized',
    headers: {},
    config,
    data: { error: 'Unauthorized' },
  } as AxiosResponse);
}

describe('masterSession stale 401 protection', () => {
  const originalAdapter = apiClient.defaults.adapter;
  let assignMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    registerMasterSession();
    assignMock = vi.fn();
    Object.defineProperty(window, 'location', {
      value: {
        ...window.location,
        pathname: ROUTES.masterDashboard,
        assign: assignMock,
      },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    if (originalAdapter === undefined) delete apiClient.defaults.adapter;
    else apiClient.defaults.adapter = originalAdapter;
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('does not allow a delayed 401 from session A to clear a newer session B login', async () => {
    const tokenA = makeJwt('master-a');
    const tokenB = makeJwt('master-b');

    setMasterSession({
      token: tokenA,
      role: 'MASTER_ADMIN',
      name: 'User A',
      email: 'a@example.com',
    });

    let rejectRequestA!: (err: unknown) => void;
    apiClient.defaults.adapter = vi.fn(
      (config: InternalAxiosRequestConfig) =>
        new Promise<AxiosResponse>((_resolve, reject) => {
          rejectRequestA = () => reject(make401Error(config));
        }),
    );

    const requestAPromise = apiClient.get('/master/tenants').catch((err: unknown) => err);

    // Wait for request A to reach the adapter with tokenA before switching to session B.
    await vi.waitFor(() => expect(apiClient.defaults.adapter).toHaveBeenCalledTimes(1));

    // User A logs out and User B logs in while request A is still in flight.
    clearMasterSession();
    setMasterSession({
      token: tokenB,
      role: 'MASTER_ADMIN',
      name: 'User B',
      email: 'b@example.com',
    });

    rejectRequestA(undefined);
    await requestAPromise;

    expect(localStorage.getItem(MASTER_TOKEN_KEY)).toBe(tokenB);
    expect(localStorage.getItem('hms_master_auth')).toBe('true');
    expect(localStorage.getItem('hms_master_email')).toBe('b@example.com');
    expect(assignMock).not.toHaveBeenCalled();
  });

  it('ignores a delayed 401 when localStorage token changed directly even without setMasterSession', async () => {
    const tokenA = makeJwt('direct-a');
    const tokenB = makeJwt('direct-b');

    localStorage.setItem(MASTER_TOKEN_KEY, tokenA);
    localStorage.setItem('hms_master_auth', 'true');

    let rejectRequestA!: () => void;
    apiClient.defaults.adapter = vi.fn(
      (config: InternalAxiosRequestConfig) =>
        new Promise<AxiosResponse>((_resolve, reject) => {
          rejectRequestA = () => reject(make401Error(config));
        }),
    );

    const requestAPromise = apiClient.get('/hospital-tenants').catch((err: unknown) => err);
    await vi.waitFor(() => expect(apiClient.defaults.adapter).toHaveBeenCalledTimes(1));

    localStorage.setItem(MASTER_TOKEN_KEY, tokenB);

    rejectRequestA();
    await requestAPromise;

    expect(localStorage.getItem(MASTER_TOKEN_KEY)).toBe(tokenB);
    expect(localStorage.getItem('hms_master_auth')).toBe('true');
    expect(assignMock).not.toHaveBeenCalled();
  });

  it('ignores a delayed 401 across logout and re-login even when the token string is identical', async () => {
    const sharedToken = makeJwt('same-user');

    setMasterSession({
      token: sharedToken,
      role: 'MASTER_ADMIN',
      name: 'Master',
      email: 'master@example.com',
    });

    let rejectFirstRequest!: () => void;
    apiClient.defaults.adapter = vi.fn(
      (config: InternalAxiosRequestConfig) =>
        new Promise<AxiosResponse>((_resolve, reject) => {
          rejectFirstRequest = () => reject(make401Error(config));
        }),
    );

    const firstPromise = apiClient.get('/master/tenants').catch((err: unknown) => err);
    await vi.waitFor(() => expect(apiClient.defaults.adapter).toHaveBeenCalledTimes(1));

    clearMasterSession();
    setMasterSession({
      token: sharedToken,
      role: 'MASTER_ADMIN',
      name: 'Master',
      email: 'master@example.com',
    });

    rejectFirstRequest();
    await firstPromise;

    expect(localStorage.getItem(MASTER_TOKEN_KEY)).toBe(sharedToken);
    expect(localStorage.getItem('hms_master_auth')).toBe('true');
    expect(assignMock).not.toHaveBeenCalled();
  });

  it('clears the active session and redirects when the current session B receives a 401', async () => {
    const tokenB = makeJwt('master-b-current');

    setMasterSession({
      token: tokenB,
      role: 'MASTER_ADMIN',
      name: 'User B',
      email: 'b@example.com',
    });

    apiClient.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) =>
      Promise.reject(make401Error(config)),
    );

    await expect(apiClient.get('/master/tenants')).rejects.toSatisfy((err) =>
      axios.isAxiosError(err),
    );

    expect(localStorage.getItem(MASTER_TOKEN_KEY)).toBeNull();
    for (const key of MASTER_SESSION_KEYS) {
      expect(localStorage.getItem(key)).toBeNull();
    }
    expect(assignMock).toHaveBeenCalledWith(ROUTES.masterLogin);
  });

  it('keeps public login failures non-destructive even if a session exists', async () => {
    const tokenB = makeJwt('master-b-safe');

    setMasterSession({
      token: tokenB,
      role: 'MASTER_ADMIN',
      name: 'User B',
      email: 'b@example.com',
    });

    apiClient.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) =>
      Promise.reject(make401Error(config)),
    );

    await expect(
      apiClient.post('/master/login', { email: 'wrong@example.com', password: 'bad' }),
    ).rejects.toSatisfy((err) => axios.isAxiosError(err));

    expect(localStorage.getItem(MASTER_TOKEN_KEY)).toBe(tokenB);
    expect(localStorage.getItem('hms_master_auth')).toBe('true');
    expect(assignMock).not.toHaveBeenCalled();
  });
});

