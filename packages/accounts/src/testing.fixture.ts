import { PGlite } from '@electric-sql/pglite';
import type { PostgresPool } from '@runcell/postgres-credentials';
import type { CredentialPool } from 'runcell';
import {
  createAccounts,
  type Accounts,
  type AccountsOptions,
} from './accounts.js';
import type { AccountsEvent } from './events.js';
import {
  LoginRejectedError,
  type AccountProvider,
  type LoginPoll,
  type OAuthCredential,
  type QuotaReading,
} from './provider.js';

/** Starting PGlite is slow, so the tests of a file share one database. */
const sql = new PGlite();
let setups = 0;

/** Queries run and rows returned since the last `reset()`. */
export interface QueryCounts {
  queries: number;
  rows: number;
  reset(): void;
}

/**
 * A pool with one connection, so a nested checkout deadlocks the test. It
 * counts its queries, so a test can see how many an operation runs.
 */
function createPool(): { pool: PostgresPool; counts: QueryCounts } {
  let tail: Promise<void> = Promise.resolve();
  const counts: QueryCounts = {
    queries: 0,
    rows: 0,
    reset() {
      counts.queries = 0;
      counts.rows = 0;
    },
  };
  const pool: PostgresPool = {
    async connect() {
      const previous = tail;
      let release: () => void = () => undefined;
      tail = new Promise(resolve => (release = resolve));
      await previous;
      return {
        query: async (text, params) => {
          counts.queries += 1;
          const { rows } = await sql.query<Record<string, unknown>>(text, [
            ...(params ?? []),
          ]);
          counts.rows += rows.length;
          return { rows };
        },
        release,
      };
    },
  };
  return { pool, counts };
}

/** A pool and tables that no other test uses. */
export function createDatabase() {
  setups += 1;
  const { pool, counts } = createPool();
  return {
    pool,
    counts,
    table: `accounts_${setups}`,
    credentialsTable: `credentials_${setups}`,
    concurrencyTablePrefix: `concurrency_${setups}`,
  };
}

/** `pool`, except that a query fails when `fail` returns an error for it. */
export function faultyPool(
  pool: PostgresPool,
  fail: (sql: string) => Error | undefined,
): PostgresPool {
  return {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql, params) => {
          const error = fail(sql);
          return error ? Promise.reject(error) : client.query(sql, params);
        },
        release: () => {
          client.release();
        },
      };
    },
  };
}

export function poolOf(
  accounts: Accounts,
  options?: { workload?: string },
): CredentialPool {
  const source = accounts.credentials(options);
  if (typeof source === 'string' || source.type !== 'pool') {
    throw new Error('expected a pool');
  }
  return source.pool;
}

export const HOUR = 3_600_000;

/** The accounts table as @runcell/accounts 0.1.0 creates it. */
export const accountsSql010 = (table: string) => `CREATE TABLE "${table}" (
  id text PRIMARY KEY,
  provider text NOT NULL,
  name text NOT NULL,
  identity text NOT NULL,
  plan text,
  quota_used_percent double precision,
  quota_starts_at timestamptz,
  quota_resets_at timestamptz,
  exhausted_until timestamptz,
  paused_until timestamptz,
  next_request_at timestamptz,
  last_turn_at timestamptz,
  login_lost_at timestamptz,
  login_version integer NOT NULL DEFAULT 1,
  unreadable_at timestamptz,
  disabled_at timestamptz,
  disabled_reason text,
  announced text NOT NULL DEFAULT 'ready',
  refreshed_at timestamptz,
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, identity)
)`;

/** A provider that accepts only the newest token of each account. */
export function createProvider(id = 'fake') {
  const live = new Map<string, OAuthCredential>();
  const quota = new Map<string, QuotaReading>();
  const calls = { refresh: 0, poll: 0 };
  let nextPoll: LoginPoll | Error = { status: 'pending' };
  let turn = 0;

  const issue = (identity: string, lifetimeMs = 240 * HOUR) => {
    turn += 1;
    const credential: OAuthCredential = {
      type: 'oauth',
      access: `access-${identity}-${turn}`,
      refresh: `refresh-${identity}-${turn}`,
      expires: Date.now() + lifetimeMs,
      accountId: identity,
    };
    live.set(identity, credential);
    return credential;
  };

  const provider: AccountProvider = {
    id,
    refreshBeforeMs: 48 * HOUR,
    startLogin: () =>
      Promise.resolve({
        userCode: 'CODE',
        verificationUrl: 'https://provider.test/device',
        pollIntervalMs: 0,
        expiresAt: new Date(Date.now() + HOUR),
        state: { device: 'secret-device-id' },
      }),
    pollLogin: () => {
      calls.poll += 1;
      return nextPoll instanceof Error
        ? Promise.reject(nextPoll)
        : Promise.resolve(nextPoll);
    },
    refresh: credential => {
      calls.refresh += 1;
      const identity = String(credential.accountId);
      return live.get(identity)?.refresh === credential.refresh
        ? Promise.resolve(issue(identity))
        : Promise.reject(new LoginRejectedError('refresh_token_reused'));
    },
    readQuota: credential => {
      const identity = String(credential.accountId);
      return live.get(identity)?.access === credential.access
        ? Promise.resolve(quota.get(identity))
        : Promise.reject(new LoginRejectedError('bad access token'));
    },
    quotaFromHeaders: headers =>
      headers['x-used'] === undefined
        ? undefined
        : { usedPercent: Number(headers['x-used']), resetsAt: null },
    classifyFailure: message =>
      message.includes('usage limit')
        ? { kind: 'exhausted', resetsAt: new Date(Date.now() + HOUR) }
        : message.includes('refused')
          ? { kind: 'login_lost' }
          : message.includes('slow down')
            ? { kind: 'paused' }
            : undefined,
    identityOf: ({ accountId }) =>
      typeof accountId === 'string' && accountId !== '' ? accountId : undefined,
  };

  return {
    provider,
    calls,
    quota,
    issue,
    /** The provider forgets the login, as after a logout. */
    revoke: (identity: string) => live.delete(identity),
    approve: (identity: string, lifetimeMs?: number) => {
      nextPoll = {
        status: 'complete',
        credential: issue(identity, lifetimeMs),
        identity,
        label: `${identity}@example.com`,
        plan: 'pro',
      };
    },
    answerPoll: (poll: LoginPoll | Error) => (nextPoll = poll),
  };
}

export function setup(options: Partial<AccountsOptions> = {}) {
  const { counts, ...database } = createDatabase();
  const fake = createProvider();
  const events: AccountsEvent[] = [];
  const base: AccountsOptions = {
    ...database,
    encryptionKey: 'secret',
    providers: [fake.provider],
    onEvent: event => {
      events.push(event);
    },
    ...options,
  };
  const accounts = createAccounts(base);
  const actor = 'dan';
  return {
    accounts,
    actor,
    counts,
    events,
    fake,
    pool: database.pool,
    sql,
    tables: database,
    /** Another process on the same database. */
    another: (overrides: Partial<AccountsOptions> = {}) =>
      createAccounts({ ...base, ...overrides }),
    eventTypes: () => events.splice(0).map(event => event.type),
    add: async (identity: string, lifetimeMs?: number) => {
      fake.approve(identity, lifetimeMs);
      const { loginId } = await accounts.startLogin(
        { name: identity },
        { actor },
      );
      const progress = await accounts.pollLogin(loginId, { actor });
      if (progress.status !== 'connected') {
        throw new Error(`Login ended as ${JSON.stringify(progress)}`);
      }
      return progress.account;
    },
    /** Add many accounts with live logins at once, straight into the tables. */
    seed: async (count: number) => {
      await accounts.list(); // Create the tables.
      const logins = Array.from({ length: count }, (_, index) => {
        const identity = `seed-${index + 1}`;
        return { identity, blob: { fake: fake.issue(identity) } };
      });
      await sql.query(
        `INSERT INTO ${database.table} (id, provider, name, identity, plan, refreshed_at)
         SELECT 'account-' || identity, 'fake', identity, identity, 'pro', now()
         FROM jsonb_array_elements_text($1::jsonb) AS identity`,
        [JSON.stringify(logins.map(({ identity }) => identity))],
      );
      await sql.query(
        `INSERT INTO ${database.credentialsTable} (key, blob)
         SELECT 'account:account-' || (login ->> 'identity'), login -> 'blob'
         FROM jsonb_array_elements($1::jsonb) AS login`,
        [JSON.stringify(logins)],
      );
    },
    statuses: async () => {
      const { accounts: all } = await accounts.list();
      return Object.fromEntries(all.map(({ name, status }) => [name, status]));
    },
  };
}
