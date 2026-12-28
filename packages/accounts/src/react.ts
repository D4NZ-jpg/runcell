'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Account,
  AccountPool,
  AccountQuotaWindow,
  AccountsAction,
  AccountsSnapshot,
  AccountStats,
  DeviceLogin,
  LoginFailure,
  LoginProgress,
  LoginTarget,
} from './protocol.js';

export type * from './protocol.js';

/** The handler answered with an error status. */
export class AccountsRequestError extends Error {
  constructor(readonly status: number) {
    super(`The accounts request failed (${status}).`);
    this.name = 'AccountsRequestError';
  }
}

export interface UseAccountsOptions {
  /** URL of the route that serves `accounts.handler()`. */
  endpoint: string;
  /** Defaults to 30 seconds. `0` turns the automatic refresh off. */
  refreshIntervalMs?: number;
  /** Load `stats` with every refresh. Defaults to `false`. */
  withStats?: boolean;
}

export interface UseAccountsResult {
  /** `error` means that nothing could be loaded yet. */
  status: 'loading' | 'ready' | 'error';
  accounts: Account[];
  pool: AccountPool;
  /** With `withStats`, from a server that has them. */
  stats: AccountStats[];
  /** The last refresh failed, so the data may be old. */
  isStale: boolean;
  refresh: () => Promise<void>;
  /** All reject with {@link AccountsRequestError} when the server refuses. */
  actions: {
    disable: (accountId: string, reason: string) => Promise<void>;
    enable: (accountId: string) => Promise<void>;
    rename: (accountId: string, name: string) => Promise<void>;
    /** Check the account now. Rejects when the provider cannot be reached. */
    refresh: (accountId: string) => Promise<void>;
    pause: (accountId: string, until: Date) => Promise<void>;
    resume: (accountId: string) => Promise<void>;
    /**
     * `confirm` must be the name of the account. Rejects with status 409
     * while runs use the account and it is not disabled.
     */
    remove: (accountId: string, confirm: string) => Promise<void>;
  };
}

type Loaded = AccountsSnapshot & { stats: AccountStats[] };

const EMPTY: Loaded = {
  accounts: [],
  pool: { usable: 0, total: 0, nextResetAt: null, lastCheckedAt: null },
  stats: [],
};

export function useAccounts({
  endpoint,
  refreshIntervalMs = 30_000,
  withStats = false,
}: UseAccountsOptions): UseAccountsResult {
  const [snapshot, setSnapshot] = useState<Loaded>();
  const [hasFailed, setHasFailed] = useState(false);
  const latest = useRef(0);
  const active = useRef(endpoint);

  const refresh = useCallback(async () => {
    // An action that ends after a change of endpoint must not load the old one.
    if (active.current !== endpoint) return;
    const turn = ++latest.current;
    try {
      const [next, stats] = await Promise.all([
        request<AccountsSnapshot>(endpoint),
        withStats
          ? request<AccountStats[] | AccountsSnapshot>(statsUrl(endpoint))
          : [],
      ]);
      // A slower, older answer must not replace a newer one.
      if (turn !== latest.current) return;
      setSnapshot({
        ...next,
        accounts: next.accounts.map(fromServer),
        // A server on 0.1.0 answers with the accounts instead.
        stats: Array.isArray(stats) ? stats : [],
      });
      setHasFailed(false);
    } catch {
      if (turn === latest.current) setHasFailed(true);
    }
  }, [endpoint, withStats]);

  useEffect(() => {
    active.current = endpoint;
    void refresh();
    const timer =
      refreshIntervalMs > 0
        ? setInterval(() => void refresh(), refreshIntervalMs)
        : undefined;
    return () => {
      clearInterval(timer);
      latest.current += 1;
    };
  }, [endpoint, refresh, refreshIntervalMs]);

  const actions = useMemo(() => {
    const act = async (action: AccountsAction) => {
      try {
        await send(endpoint, action);
      } finally {
        await refresh();
      }
    };
    return {
      disable: (accountId: string, reason: string) =>
        act({ action: 'disable', accountId, reason }),
      enable: (accountId: string) => act({ action: 'enable', accountId }),
      rename: (accountId: string, name: string) =>
        act({ action: 'rename', accountId, name }),
      refresh: (accountId: string) => act({ action: 'refresh', accountId }),
      pause: (accountId: string, until: Date) =>
        act({ action: 'pause', accountId, until: until.toISOString() }),
      resume: (accountId: string) => act({ action: 'resume', accountId }),
      remove: (accountId: string, confirm: string) =>
        act({ action: 'remove', accountId, confirm }),
    };
  }, [endpoint, refresh]);

  return {
    status: snapshot ? 'ready' : hasFailed ? 'error' : 'loading',
    ...(snapshot ?? EMPTY),
    isStale: hasFailed,
    refresh,
    actions,
  };
}

function statsUrl(endpoint: string): string {
  return `${endpoint}${endpoint.includes('?') ? '&' : '?'}view=stats`;
}

/**
 * A server on 0.1.0 sends `quota` and no `quotas`; one before this version
 * no `limits`, no `lastCheckFailure` and no `pausedUntil`.
 */
function fromServer(account: Account): Account {
  const { quota, quotas, status, limits, lastCheckFailure, pausedUntil } =
    account as Omit<Account, 'quotas'> & { quotas?: AccountQuotaWindow[] };
  const known = {
    ...account,
    limits: limits ?? { maxConcurrent: null, requestsPerMinute: null },
    lastCheckFailure: lastCheckFailure ?? null,
    pausedUntil: pausedUntil ?? null,
  };
  if (quotas) return known;
  return {
    ...known,
    quotas: quota
      ? [{ ...quota, windowSeconds: null, isBlocking: status === 'exhausted' }]
      : [],
  };
}

export type ConnectState =
  | { step: 'idle' }
  | { step: 'starting' }
  | {
      step: 'waiting';
      userCode: string;
      verificationUrl: string;
      expiresAt: string;
    }
  | { step: 'connected'; account: Account }
  | { step: 'failed'; reason: LoginFailure };

export interface UseConnectAccountOptions {
  endpoint: string;
  /** Called once the account is connected. An error it throws rejects `start`. */
  onConnected?: (account: Account) => void;
}

export interface UseConnectAccountResult {
  state: ConnectState;
  /**
   * Get a code and wait for the approval. Replaces a login in progress.
   * Rejects only when `onConnected` throws; a failed login is in `state`.
   */
  start: (target: LoginTarget) => Promise<void>;
  /** Stop waiting and go back to `idle`. */
  cancel: () => void;
}

/** Device login, to add an account or to reconnect one. */
export function useConnectAccount({
  endpoint,
  onConnected,
}: UseConnectAccountOptions): UseConnectAccountResult {
  const [state, setState] = useState<ConnectState>({ step: 'idle' });
  const active = useRef<AbortController>(undefined);
  const listener = useRef(onConnected);
  useEffect(() => {
    listener.current = onConnected;
  });
  useEffect(() => () => active.current?.abort(), []);

  const start = useCallback(
    async (target: LoginTarget) => {
      active.current?.abort();
      const { signal } = (active.current = new AbortController());
      const update = (next: ConnectState) => {
        if (!signal.aborted) setState(next);
      };
      update({ step: 'starting' });
      let outcome: Exclude<LoginProgress, { status: 'waiting' }>;
      try {
        const login = await send<DeviceLogin>(
          endpoint,
          { action: 'start_login', target },
          signal,
        );
        const { userCode, verificationUrl, expiresAt } = login;
        update({ step: 'waiting', userCode, verificationUrl, expiresAt });
        outcome = await waitForLogin(endpoint, login, signal);
      } catch {
        update({ step: 'failed', reason: 'unknown' });
        return;
      }
      if (outcome.status === 'failed') {
        update({ step: 'failed', reason: outcome.reason });
      } else if (!signal.aborted) {
        const account = fromServer(outcome.account);
        update({ step: 'connected', account });
        // Outside the catch: a failing listener is not a failed login.
        listener.current?.(account);
      }
    },
    [endpoint],
  );

  const cancel = useCallback(() => {
    active.current?.abort();
    setState({ step: 'idle' });
  }, []);

  return { state, start, cancel };
}

async function waitForLogin(
  endpoint: string,
  { loginId, expiresAt, expiresInMs, pollIntervalMs }: DeviceLogin,
  signal: AbortSignal,
): Promise<Exclude<LoginProgress, { status: 'waiting' }>> {
  // The server decides when the code expires. The monotonic clock only
  // bounds the polling while the server cannot be reached.
  const deadline =
    performance.now() + (expiresInMs ?? Date.parse(expiresAt) - Date.now());
  let delayMs = pollIntervalMs;
  while (performance.now() < deadline) {
    await sleep(delayMs, signal);
    try {
      const progress = await send<LoginProgress>(
        endpoint,
        { action: 'poll_login', loginId },
        signal,
      );
      if (progress.status !== 'waiting') return progress;
      delayMs = progress.pollIntervalMs;
    } catch (error) {
      const isRefused =
        error instanceof AccountsRequestError && error.status < 500;
      // The approval may still arrive after a network or server error.
      if (signal.aborted || isRefused) throw error;
    }
  }
  return { status: 'failed', reason: 'expired' };
}

function send<T>(
  endpoint: string,
  action: AccountsAction,
  signal?: AbortSignal,
): Promise<T> {
  return request<T>(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(action),
    ...(signal ? { signal } : {}),
  });
}

async function request<T>(endpoint: string, init?: RequestInit): Promise<T> {
  const response = await fetch(endpoint, init);
  if (!response.ok) throw new AccountsRequestError(response.status);
  return (await response.json()) as T;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}
