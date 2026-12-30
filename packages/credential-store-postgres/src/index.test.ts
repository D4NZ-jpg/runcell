/* eslint-disable @typescript-eslint/require-await --
 * `CredentialStore.withLock` callbacks must return a Promise, so async
 * arrows without awaits are inherent to exercising the contract. */
import { createDecipheriv, scrypt, scryptSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialError, type AuthBlob, type CredentialStore } from 'runcell';
import {
  createPostgresCredentialStore,
  CredentialDecryptError,
  postgresCredentialStoreSql,
  type PostgresClient,
  type PostgresPool,
} from './index.js';

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, scrypt: vi.fn(actual.scrypt) };
});

interface FakeDb {
  pool: PostgresPool;
  /** Every query issued, in order, across all clients. */
  queries: { sql: string; params?: readonly unknown[] }[];
  /** Rows persisted per key (parsed blobs). */
  rows: Map<string, AuthBlob | null>;
  /** Clients handed out and not released yet. */
  checkedOut: number;
  /** When set, `pool.connect` rejects with this error. */
  connectError?: Error & { code?: string };
  /** How long `pool.connect` takes to reject with `connectError`. */
  connectDelayMs?: number;
  /**
   * Fail the next `times` transactions at this statement. A failed `COMMIT`
   * with `applied` keeps the write, like a lost acknowledgement.
   */
  failure?: {
    at: 'INSERT' | 'UPDATE' | 'COMMIT' | 'WITH';
    code: string;
    times: number;
    applied?: boolean;
  };
}

/**
 * `max` is the pool size: like pg-pool, `connect` waits for a release once
 * that many clients are checked out, and a client cannot be released twice.
 */
function createFakeDb(max = Infinity): FakeDb {
  const waiting: (() => void)[] = [];
  const db: FakeDb = {
    queries: [],
    rows: new Map(),
    checkedOut: 0,
    pool: {
      async connect(): Promise<PostgresClient> {
        if (db.connectError) {
          await new Promise(resolve => setTimeout(resolve, db.connectDelayMs));
          throw db.connectError;
        }
        if (db.checkedOut >= max) {
          await new Promise<void>(resolve => waiting.push(resolve));
        }
        db.checkedOut += 1;
        let released = false;
        let write: { key: string; blob: AuthBlob } | undefined;
        const commit = () => {
          if (write) db.rows.set(write.key, write.blob);
          write = undefined;
        };
        return {
          async query(sql, params) {
            db.queries.push({ sql, ...(params ? { params } : {}) });
            const { failure } = db;
            if (failure && failure.times > 0 && sql.startsWith(failure.at)) {
              failure.times -= 1;
              if (failure.applied) commit();
              throw Object.assign(new Error('connection lost'), {
                code: failure.code,
              });
            }
            if (sql === 'COMMIT') commit();
            if (sql === 'ROLLBACK') write = undefined;
            if (sql.startsWith('INSERT INTO')) {
              const key = params?.[0] as string;
              if (!db.rows.has(key)) db.rows.set(key, null);
              return { rows: [] };
            }
            if (sql.startsWith('SELECT blob') || sql.startsWith('WITH')) {
              const key = params?.[0] as string;
              const blob = db.rows.get(key) ?? null;
              return { rows: db.rows.has(key) ? [{ blob }] : [] };
            }
            if (sql.startsWith('UPDATE')) {
              const [key, json] = params as [string, string];
              write = { key, blob: JSON.parse(json) as AuthBlob };
              return { rows: [] };
            }
            return { rows: [] };
          },
          release() {
            if (released) throw new Error('Client released twice.');
            released = true;
            db.checkedOut -= 1;
            waiting.shift()?.();
          },
        };
      },
    },
  };
  return db;
}

const blobA: AuthBlob = {
  anthropic: { type: 'oauth', access: 'a1', refresh: 'r1', expires: 1 },
};
const blobB: AuthBlob = {
  anthropic: { type: 'oauth', access: 'a2', refresh: 'r2', expires: 2 },
};

/** `readShared` is optional in the contract; this store always has it. */
async function read(store: CredentialStore, key = 'k') {
  if (!store.readShared) throw new Error('The store has no "readShared".');
  return store.readShared(key);
}

/** An OAuth provider that refuses a refresh token it has already seen. */
function createProvider() {
  const sent: string[] = [];
  const blob = (turn: number): AuthBlob => ({
    anthropic: {
      type: 'oauth',
      access: `a${turn}`,
      refresh: `r${turn}`,
      expires: turn,
    },
  });
  return {
    sent,
    initial: blob(0),
    refresh: async (current: AuthBlob | undefined) => {
      const { refresh } = current?.anthropic as { refresh: string };
      if (sent.includes(refresh)) throw new Error('refresh_token_reused');
      sent.push(refresh);
      return { result: undefined, next: blob(sent.length) };
    },
  };
}

describe('createPostgresCredentialStore', () => {
  it('reads the current blob under a row lock and returns the result', async () => {
    const db = createFakeDb();
    db.rows.set('agent-1', blobA);
    const store = createPostgresCredentialStore({ pool: db.pool });

    const seen: (AuthBlob | undefined)[] = [];
    const result = await store.withLock('agent-1', async current => {
      seen.push(current);
      return { result: 'ok' };
    });

    expect(result).toBe('ok');
    expect(seen).toEqual([blobA]);
    const sql = db.queries.map(q => q.sql);
    expect(sql[0]).toBe('BEGIN');
    expect(sql[1]).toContain('pg_advisory_xact_lock');
    expect(sql[2]).toContain('CREATE TABLE IF NOT EXISTS');
    expect(sql[3]).toBe('COMMIT');
    expect(sql[4]).toBe('BEGIN');
    expect(sql[5]).toContain('ON CONFLICT (key) DO NOTHING');
    expect(sql[6]).toContain('FOR UPDATE');
    expect(sql[7]).toBe('COMMIT');
  });

  it('persists next inside the transaction and skips the write otherwise', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });

    await store.withLock('agent-1', async () => ({
      result: undefined,
      next: blobA,
    }));
    expect(db.rows.get('agent-1')).toEqual(blobA);

    const writesBefore = db.queries.filter(q =>
      q.sql.startsWith('UPDATE'),
    ).length;
    await store.withLock('agent-1', async () => ({ result: undefined }));
    const writesAfter = db.queries.filter(q =>
      q.sql.startsWith('UPDATE'),
    ).length;
    expect(writesAfter).toBe(writesBefore);
  });

  it('a later lock holder sees the previous holder\u2019s committed rotation', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });

    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));
    const seen = await store.withLock('agent-1', async current => ({
      result: current,
      next: blobB,
    }));

    expect(seen).toEqual(blobA);
    expect(db.rows.get('agent-1')).toEqual(blobB);
  });

  it('rolls back and rethrows when fn fails', async () => {
    const db = createFakeDb();
    db.rows.set('agent-1', blobA);
    const store = createPostgresCredentialStore({
      pool: db.pool,
      ensureTable: false,
    });

    await expect(
      store.withLock('agent-1', async () => {
        throw new Error('refresh failed');
      }),
    ).rejects.toThrow('refresh failed');

    const sql = db.queries.map(q => q.sql);
    expect(sql).toContain('ROLLBACK');
    expect(sql).not.toContain('COMMIT');
  });

  it('creates the table once across calls', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });

    await store.withLock('a', async () => ({ result: 0 }));
    await store.withLock('b', async () => ({ result: 0 }));

    const creates = db.queries.filter(q =>
      q.sql.startsWith('CREATE TABLE'),
    ).length;
    expect(creates).toBe(1);
  });

  it('skips DDL when ensureTable is false', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      ensureTable: false,
    });

    await store.withLock('a', async () => ({ result: 0 }));
    expect(db.queries.some(q => q.sql.startsWith('CREATE TABLE'))).toBe(false);
  });

  it('applies a positive lockTimeoutMs via SET LOCAL', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      lockTimeoutMs: 5000,
    });

    await store.withLock('a', async () => ({ result: 0 }));
    expect(
      db.queries.some(q => q.sql === "SET LOCAL lock_timeout = '5000ms'"),
    ).toBe(true);
  });

  it('applies lockTimeoutMs to a wait on a call in this process', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      lockTimeoutMs: 50,
    });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const held = store.withLock('k', async () => {
      order.push('holder-in');
      await gate;
      order.push('holder-out');
      return { result: 0 };
    });

    const timedOut = store.withLock('k', async () => {
      order.push('waiter-in');
      return { result: 0 };
    });
    await expect(timedOut).rejects.toMatchObject({ code: '55P03' });

    // A call that arrives after the timeout still waits for the holder.
    const later = store.withLock('k', async () => {
      order.push('later-in');
      return { result: 0 };
    });
    release();
    await Promise.all([held, later]);
    expect(order).toEqual(['holder-in', 'holder-out', 'later-in']);
  });

  it('serves the last-known blob when the store is unreachable', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });

    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    db.connectError = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });
    const seen = await store.withLock('agent-1', async current => ({
      result: current,
      next: blobB,
    }));
    expect(seen).toEqual(blobA);

    // The outage rotation stays visible in-process...
    const seenNext = await store.withLock('agent-1', async current => ({
      result: current,
    }));
    expect(seenNext).toEqual(blobB);

    // ...and the next healthy call saves it.
    db.connectError = undefined;
    expect(db.rows.get('agent-1')).toEqual(blobA);
    await store.withLock('agent-1', async () => ({ result: 0 }));
    expect(db.rows.get('agent-1')).toEqual(blobB);
  });

  it('drops an outage update when another writer changed the row', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });
    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    db.connectError = Object.assign(new Error('down'), {
      code: 'ECONNREFUSED',
    });
    await store.withLock('agent-1', async () => ({ result: 0, next: blobB }));
    db.connectError = undefined;
    const other: AuthBlob = { openai: { type: 'api_key', key: 'new' } };
    db.rows.set('agent-1', other);

    const seen = await store.withLock('agent-1', async current => ({
      result: current,
    }));
    expect(seen).toEqual(other);
    expect(db.rows.get('agent-1')).toEqual(other);
  });

  it('runs concurrent calls one at a time during an outage', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });
    const provider = createProvider();
    await store.withLock('agent-1', async () => ({
      result: 0,
      next: provider.initial,
    }));

    db.connectError = Object.assign(new Error('down'), {
      code: 'ECONNREFUSED',
    });
    await Promise.all([
      store.withLock('agent-1', provider.refresh),
      store.withLock('agent-1', provider.refresh),
    ]);
    expect(provider.sent).toEqual(['r0', 'r1']);
  });

  it('connects for concurrent calls at once during an outage', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      lockTimeoutMs: 150,
    });
    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    db.connectError = Object.assign(new Error('down'), {
      code: 'ECONNREFUSED',
    });
    db.connectDelayMs = 100;
    const startedAt = Date.now();
    // Every call waits for its own connection to fail, not for the others'.
    const seen = await Promise.all(
      Array.from({ length: 5 }, () =>
        store.withLock('agent-1', async current => ({ result: current })),
      ),
    );
    expect(seen).toEqual(Array<AuthBlob>(5).fill(blobA));
    expect(Date.now() - startedAt).toBeLessThan(300);
  });

  it.each(['before', 'after'])(
    'waits for a healthy same-key call before refreshing offline (outage %s it queues)',
    async outage => {
      const db = createFakeDb();
      const store = createPostgresCredentialStore({ pool: db.pool });
      const provider = createProvider();
      await store.withLock('agent-1', async () => ({
        result: 0,
        next: provider.initial,
      }));

      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let started!: () => void;
      const inCallback = new Promise<void>(resolve => {
        started = resolve;
      });
      const healthy = store.withLock('agent-1', async current => {
        started();
        await gate;
        return provider.refresh(current);
      });
      await inCallback;

      const goDown = () => {
        db.connectError = Object.assign(new Error('down'), {
          code: 'ECONNREFUSED',
        });
      };
      const connect = vi.spyOn(db.pool, 'connect');
      if (outage === 'before') goDown();
      const failed = store.withLock('agent-1', provider.refresh);
      await new Promise(resolve => setTimeout(resolve, 10));
      goDown();
      release();

      await Promise.all([healthy, failed]);
      expect(provider.sent).toEqual(['r0', 'r1']);
      // A call that gets no connection does not wait for a second one.
      expect(connect).toHaveBeenCalledTimes(outage === 'before' ? 1 : 2);
    },
  );

  it.each([
    { at: 'UPDATE', code: 'ECONNRESET' },
    { at: 'UPDATE', code: 'CONNECTION_CLOSED' },
    { at: 'COMMIT', code: 'ECONNRESET' },
    { at: 'COMMIT', code: 'ECONNRESET', applied: true },
  ] as const)(
    'never sends a refresh token twice when the save fails: %o',
    async failure => {
      const db = createFakeDb();
      const store = createPostgresCredentialStore({
        pool: db.pool,
        encryptionKey: 'secret',
        cacheFallback: false,
      });
      const provider = createProvider();
      await store.withLock('agent-1', async () => ({
        result: 0,
        next: provider.initial,
      }));

      db.failure = { ...failure, times: 1 };
      await store.withLock('agent-1', provider.refresh);
      expect(provider.sent).toEqual(['r0']);

      // Another process reads the rotated token from the database.
      const other = createPostgresCredentialStore({
        pool: db.pool,
        encryptionKey: 'secret',
      });
      await other.withLock('agent-1', provider.refresh);
      expect(provider.sent).toEqual(['r0', 'r1']);
    },
  );

  it.each([
    { max: 1, callers: 1 },
    { max: 2, callers: 2 },
  ])(
    'saves again after a failed commit with the pool full: %o',
    async ({ max, callers }) => {
      const db = createFakeDb(max);
      const store = createPostgresCredentialStore({ pool: db.pool });
      const provider = createProvider();
      await store.withLock('agent-1', async () => ({
        result: 0,
        next: provider.initial,
      }));

      // The retry needs a connection while every same-key call is pending.
      db.failure = { at: 'COMMIT', code: 'ECONNRESET', times: 1 };
      await Promise.all(
        Array.from({ length: callers }, () =>
          store.withLock('agent-1', provider.refresh),
        ),
      );
      expect(provider.sent).toEqual(
        Array.from({ length: callers }, (_, i) => `r${i}`),
      );
      expect(db.rows.get('agent-1')).toMatchObject({
        anthropic: { refresh: `r${callers}` },
      });
      expect(db.checkedOut).toBe(0);
    },
  );

  it('holds no connection while waiting for a call in this process', async () => {
    const db = createFakeDb(2);
    const store = createPostgresCredentialStore({ pool: db.pool });
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const held = store.withLock('k', async () => {
      await gate;
      return { result: 0 };
    });
    const waited = store.withLock('k', async () => ({ result: 1 }));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(db.checkedOut).toBe(1);

    release();
    expect(await Promise.all([held, waited])).toEqual([0, 1]);
    expect(db.checkedOut).toBe(0);
  });

  it('keeps a rotated blob until a later call can save it', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      cacheFallback: false,
    });
    const provider = createProvider();
    await store.withLock('agent-1', async () => ({
      result: 0,
      next: provider.initial,
    }));

    db.failure = { at: 'UPDATE', code: 'ECONNRESET', times: Infinity };
    await expect(store.withLock('agent-1', provider.refresh)).rejects.toThrow(
      'connection lost',
    );
    delete db.failure;

    await store.withLock('agent-1', provider.refresh);
    expect(provider.sent).toEqual(['r0', 'r1']);
  });

  it('does not run fn again when fn itself fails with a network error', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });
    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    const fn = vi.fn(async () => {
      throw Object.assign(new Error('provider reset'), { code: 'ECONNRESET' });
    });
    await expect(store.withLock('agent-1', fn)).rejects.toThrow(
      'provider reset',
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { times: 1, sees: 'the row', expected: blobB },
    { times: 2, sees: 'the cached blob', expected: blobA },
  ])(
    'sees $sees after losing $times connections before the callback',
    async ({ times, expected }) => {
      const db = createFakeDb();
      const store = createPostgresCredentialStore({ pool: db.pool });
      await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));
      // Another process saved a new login.
      db.rows.set('agent-1', blobB);

      db.failure = { at: 'INSERT', code: '57P01', times: Infinity };
      await expect(store.replace('agent-1', blobA)).rejects.toThrow(
        'connection lost',
      );

      db.failure.times = times;
      const fn = vi.fn(async (current: AuthBlob | undefined) => ({
        result: current,
      }));
      expect(await store.withLock('agent-1', fn)).toEqual(expected);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(db.checkedOut).toBe(0);
    },
  );

  it('releases a client with the error that broke it, and only then', async () => {
    const db = createFakeDb();
    const lost = new Error('Connection terminated unexpectedly');
    const released: unknown[] = [];
    const listeners = new Set<(error: Error) => void>();
    let rollbackFails = false;
    const store = createPostgresCredentialStore({
      pool: {
        connect: async () => {
          const client = await db.pool.connect();
          return {
            query: (sql, params) =>
              rollbackFails && sql === 'ROLLBACK'
                ? Promise.reject(lost)
                : client.query(sql, params),
            release: error => {
              released.push(error);
              client.release();
            },
            on: (_event, listener) => listeners.add(listener),
            removeListener: (_event, listener) => listeners.delete(listener),
          };
        },
      },
    });
    const fail = () => Promise.reject(new Error('no login'));

    await expect(store.withLock('k', fail)).rejects.toThrow('no login');
    expect(released.at(-1)).toBeUndefined();

    await store.withLock('k', async () => {
      for (const listener of listeners) listener(lost);
      return { result: 0 };
    });
    expect(released.at(-1)).toBe(lost);

    rollbackFails = true;
    released.length = 0;
    await expect(store.withLock('k', fail)).rejects.toThrow('no login');
    expect(released.at(-1)).toBe(lost);
    expect(listeners.size).toBe(0);
  });

  it('replaces the stored blob', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });
    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    await store.replace('agent-1', blobB);
    expect(db.rows.get('agent-1')).toEqual(blobB);
  });

  it('replaces an unreadable row only when asked to', async () => {
    const db = createFakeDb();
    const old = createPostgresCredentialStore({
      pool: db.pool,
      encryptionKey: 'old-key',
    });
    await old.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    const store = createPostgresCredentialStore({
      pool: db.pool,
      encryptionKey: 'new-key',
    });
    await expect(store.replace('agent-1', blobB)).rejects.toBeInstanceOf(
      CredentialDecryptError,
    );

    await store.replace('agent-1', blobB, { overwriteUnreadable: true });
    const seen = await store.withLock('agent-1', async current => ({
      result: current,
    }));
    expect(seen).toEqual(blobB);
  });

  it('never replaces an encrypted row with plaintext', async () => {
    const db = createFakeDb();
    const encrypted = createPostgresCredentialStore({
      pool: db.pool,
      encryptionKey: 'secret',
    });
    await encrypted.withLock('agent-1', async () => ({
      result: 0,
      next: blobA,
    }));

    const plain = createPostgresCredentialStore({ pool: db.pool });
    await expect(
      plain.replace('agent-1', blobB, { overwriteUnreadable: true }),
    ).rejects.toBeInstanceOf(CredentialDecryptError);
  });

  it('rethrows unavailable errors when there is no cached blob', async () => {
    const db = createFakeDb();
    db.connectError = Object.assign(new Error('down'), {
      code: 'ECONNREFUSED',
    });
    const store = createPostgresCredentialStore({ pool: db.pool });

    await expect(
      store.withLock('agent-1', async () => ({ result: 0 })),
    ).rejects.toThrow('down');
  });

  it('rethrows non-connection errors even with a cached blob', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });
    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    db.connectError = Object.assign(new Error('permission denied'), {
      code: '42501',
    });
    await expect(
      store.withLock('agent-1', async () => ({ result: 0 })),
    ).rejects.toThrow('permission denied');
  });

  it.each([
    'Connection terminated due to connection timeout',
    'Connection terminated unexpectedly',
    'Client has encountered a connection error and is not queryable',
  ])('treats the uncoded pg error "%s" as an outage', async message => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });
    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    db.connectError = new Error(message);
    const seen = await store.withLock('agent-1', async current => ({
      result: current,
    }));
    expect(seen).toEqual(blobA);

    const strict = createPostgresCredentialStore({
      pool: db.pool,
      cacheFallback: false,
    });
    db.connectError = undefined;
    await strict.withLock('agent-1', async () => ({ result: 0 }));
    db.connectError = new Error(message);
    await expect(
      strict.withLock('agent-1', async () => ({ result: 0 })),
    ).rejects.toThrow(message);
  });

  it.each([
    'Cannot use a pool after calling end on the pool',
    // pg-pool's wait for a free client: this process holds every connection.
    'timeout exceeded when trying to connect',
  ])(
    'rethrows the uncoded error "%s" even with a cached blob',
    async message => {
      const db = createFakeDb();
      const store = createPostgresCredentialStore({ pool: db.pool });
      await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

      db.connectError = new Error(message);
      await expect(
        store.withLock('agent-1', async () => ({ result: 0 })),
      ).rejects.toThrow(message);
    },
  );

  it('honors cacheFallback: false', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      cacheFallback: false,
    });
    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    db.connectError = Object.assign(new Error('down'), {
      code: 'ECONNREFUSED',
    });
    await expect(
      store.withLock('agent-1', async () => ({ result: 0 })),
    ).rejects.toThrow('down');
  });

  it('encrypts blobs at rest and round-trips them transparently', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      encryptionKey: 'correct horse battery staple',
    });

    await store.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    // At rest: an envelope, with no token material in the stored JSON.
    const stored = db.rows.get('agent-1') as Record<string, unknown>;
    expect(stored.__runcell_encrypted).toBe(1);
    expect(JSON.stringify(stored)).not.toContain('"a1"');
    expect(JSON.stringify(stored)).not.toContain('"r1"');

    // Through the store: the plaintext blob.
    const seen = await store.withLock('agent-1', async current => ({
      result: current,
    }));
    expect(seen).toEqual(blobA);
  });

  it('fails clearly with the wrong encryption key', async () => {
    const db = createFakeDb();
    const writer = createPostgresCredentialStore({
      pool: db.pool,
      encryptionKey: 'right-key',
    });
    await writer.withLock('agent-1', async () => ({ result: 0, next: blobA }));

    const wrong = createPostgresCredentialStore({
      pool: db.pool,
      encryptionKey: 'wrong-key',
    });
    await expect(
      wrong.withLock('agent-1', async () => ({ result: 0 })),
    ).rejects.toThrow('Failed to decrypt');
    await expect(
      wrong.withLock('agent-1', async () => ({ result: 0 })),
    ).rejects.toBeInstanceOf(CredentialError);

    const missing = createPostgresCredentialStore({ pool: db.pool });
    await expect(
      missing.withLock('agent-1', async () => ({ result: 0 })),
    ).rejects.toThrow('pass "encryptionKey"');
  });

  it('reads pre-encryption plaintext rows and encrypts them on write', async () => {
    const db = createFakeDb();
    db.rows.set('agent-1', blobA); // legacy plaintext row
    const store = createPostgresCredentialStore({
      pool: db.pool,
      encryptionKey: 'secret',
    });

    const seen = await store.withLock('agent-1', async current => ({
      result: current,
      next: blobB,
    }));
    expect(seen).toEqual(blobA);

    const stored = db.rows.get('agent-1') as Record<string, unknown>;
    expect(stored.__runcell_encrypted).toBe(1);
  });

  it('bounds the derived-key cache and keeps the current row cached', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      encryptionKey: 'secret',
    });
    const derive = vi.mocked(scrypt).mockImplementation(((
      _password: string,
      salt: Buffer,
      keylen: number,
      callback: (err: Error | null, key: Buffer) => void,
    ) => {
      callback(null, Buffer.alloc(keylen, salt));
    }) as typeof scrypt);

    // Writes of one store share a salt, so each write comes from its own
    // store, and `store` caches the salt when it reads the row.
    const writeAndRead = async (next: AuthBlob) => {
      await createPostgresCredentialStore({
        pool: db.pool,
        encryptionKey: 'secret',
      }).withLock('agent-1', async () => ({ result: 0, next }));
      await store.withLock('agent-1', async () => ({ result: 0 }));
    };

    try {
      await writeAndRead(blobA);
      const first = db.rows.get('agent-1') ?? null;
      for (let i = 0; i < 1024; i++) await writeAndRead(blobB);

      derive.mockClear();
      const seen = await store.withLock('agent-1', async current => ({
        result: current,
      }));
      expect(seen).toEqual(blobB);
      expect(derive).not.toHaveBeenCalled();

      db.rows.set('agent-1', first);
      await store.withLock('agent-1', async () => ({ result: 0 }));
      expect(derive).toHaveBeenCalledTimes(1);
    } finally {
      derive.mockRestore();
    }
  });

  it('rejects an empty encryption key', () => {
    expect(() =>
      createPostgresCredentialStore({
        pool: createFakeDb().pool,
        encryptionKey: '',
      }),
    ).toThrow('non-empty');
  });

  it('rejects unsafe table names', () => {
    expect(() =>
      createPostgresCredentialStore({
        pool: createFakeDb().pool,
        table: 'creds; DROP TABLE users',
      }),
    ).toThrow('Invalid table name');
  });

  it('accepts a schema-qualified table name', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({
      pool: db.pool,
      table: 'auth.runcell_credentials',
    });

    await store.withLock('a', async () => ({ result: 0 }));
    expect(
      db.queries.some(q => q.sql.includes('"auth"."runcell_credentials"')),
    ).toBe(true);
  });
});

interface Envelope {
  __runcell_encrypted: number;
  v: number;
  kdf: string;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

/** `blobA` as version 0.3.0 stored it with the secret `secret`. */
const ROW_FROM_0_3_0: Envelope = {
  __runcell_encrypted: 1,
  v: 1,
  kdf: 'scrypt',
  salt: 'BlTyP6PioUmerPqQFrjmtQ==',
  iv: 'SiBN9Li4Fn/e5Utq',
  tag: 'LVBlZ5Vr2FSDmzn6hpwYNQ==',
  data: 'mWoHbGt86COdYrY+PYR0oaxH7FpLXrMMU/n5/qvg+z/T3EWJaw/yMUm33GIlBL3eltPkAbBDQVE8lJrfeOEi1QqAB7fzhtc=',
};

type ScryptCallback = (err: Error | null, key: Buffer) => void;

describe('derived key reuse', () => {
  const derive = vi.mocked(scrypt);
  const realScrypt = derive.getMockImplementation() as typeof scrypt;

  /** Replaces scrypt with a cheap function of the secret and the salt. */
  const deriveCheaply = () =>
    derive.mockImplementation(((
      secret: string,
      salt: Buffer,
      keylen: number,
      callback: ScryptCallback,
    ) => {
      callback(null, Buffer.alloc(keylen, `${secret}${salt.toString('hex')}`));
    }) as typeof scrypt);

  afterEach(() => {
    derive.mockReset();
    derive.mockImplementation(realScrypt);
  });

  const open = (db: FakeDb, encryptionKey = 'secret') =>
    createPostgresCredentialStore({ pool: db.pool, encryptionKey });
  const save = (
    store: ReturnType<typeof open>,
    key: string,
    blob: AuthBlob = blobA,
  ) => store.withLock(key, async () => ({ result: 0, next: blob }));
  const load = (store: ReturnType<typeof open>, key: string) =>
    store.withLock(key, async current => ({ result: current }));
  const envelopeOf = (db: FakeDb, key: string) =>
    db.rows.get(key) as unknown as Envelope;

  it('derives one key for concurrent first writes and later reads', async () => {
    derive.mockClear();
    const db = createFakeDb();
    const store = open(db);
    const keys = Array.from({ length: 50 }, (_, i) => `agent-${i}`);

    await Promise.all(keys.map(key => save(store, key)));
    for (const key of keys) expect(await load(store, key)).toEqual(blobA);

    expect(derive).toHaveBeenCalledTimes(1);
  });

  it('uses a fresh IV for every write and replaces the salt after 10,000', async () => {
    deriveCheaply();
    const db = createFakeDb();
    const store = open(db);
    const ivs = new Set<string>();
    const writesPerSalt = new Map<string, number>();

    for (let i = 0; i < 10_001; i++) {
      await save(store, 'agent-1');
      const { iv, salt } = envelopeOf(db, 'agent-1');
      ivs.add(iv);
      writesPerSalt.set(salt, (writesPerSalt.get(salt) ?? 0) + 1);
      db.queries.length = 0;
    }

    expect(ivs.size).toBe(10_001);
    expect([...writesPerSalt.values()]).toEqual([10_000, 1]);
  }, 30_000);

  it('keeps the stored format that earlier versions read', async () => {
    const db = createFakeDb();
    const store = open(db);
    await save(store, 'agent-1');
    await save(store, 'agent-2', blobB);

    // What 0.3.0 does with a row: derive from the salt stored in it.
    for (const [key, blob] of [
      ['agent-1', blobA],
      ['agent-2', blobB],
    ] as const) {
      const envelope = envelopeOf(db, key);
      expect(Object.keys(envelope).sort()).toEqual(
        ['__runcell_encrypted', 'data', 'iv', 'kdf', 'salt', 'tag', 'v'].sort(),
      );
      expect(envelope).toMatchObject({
        __runcell_encrypted: 1,
        v: 1,
        kdf: 'scrypt',
      });
      expect(Buffer.from(envelope.iv, 'base64')).toHaveLength(12);
      const salt = Buffer.from(envelope.salt, 'base64');
      expect(salt).toHaveLength(16);
      const decipher = createDecipheriv(
        'aes-256-gcm',
        scryptSync('secret', salt, 32),
        Buffer.from(envelope.iv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const plain =
        decipher.update(envelope.data, 'base64', 'utf8') +
        decipher.final('utf8');
      expect(JSON.parse(plain)).toEqual(blob);
    }
  });

  it('reads a row that version 0.3.0 wrote', async () => {
    const db = createFakeDb();
    db.rows.set('agent-1', ROW_FROM_0_3_0 as unknown as AuthBlob);
    const store = open(db);
    await save(store, 'agent-2', blobB);

    expect(await load(store, 'agent-1')).toEqual(blobA);
  });

  it('never shares a key between stores or secrets', async () => {
    const db = createFakeDb();
    const first = open(db, 'secret-1');
    const second = open(db, 'secret-2');
    const sameSecret = open(db, 'secret-1');
    await save(first, 'first');
    await save(second, 'second');
    await save(sameSecret, 'same-secret');

    const salts = ['first', 'second', 'same-secret'].map(
      key => envelopeOf(db, key).salt,
    );
    expect(new Set(salts).size).toBe(3);

    // The salt is stored in the row, so only the secret keeps it closed.
    expect(await load(sameSecret, 'first')).toEqual(blobA);
    await expect(load(second, 'first')).rejects.toBeInstanceOf(
      CredentialDecryptError,
    );
    await expect(load(first, 'second')).rejects.toBeInstanceOf(
      CredentialDecryptError,
    );
  });

  it.each(['data', 'tag', 'iv', 'salt'] as const)(
    'rejects a row with a tampered %s while the key is cached',
    async field => {
      const db = createFakeDb();
      const store = open(db);
      await save(store, 'agent-1');
      const envelope = envelopeOf(db, 'agent-1');
      const bytes = Buffer.from(envelope[field], 'base64');
      bytes.writeUInt8(bytes.readUInt8(0) ^ 1, 0);
      db.rows.set('agent-1', {
        ...envelope,
        [field]: bytes.toString('base64'),
      } as unknown as AuthBlob);

      await expect(load(store, 'agent-1')).rejects.toBeInstanceOf(
        CredentialDecryptError,
      );
    },
  );

  it('retries a failed derivation on the next write', async () => {
    const db = createFakeDb();
    const store = open(db);
    derive.mockImplementationOnce(((
      _secret: string,
      _salt: Buffer,
      _keylen: number,
      callback: ScryptCallback,
    ) => {
      callback(new Error('scrypt failed'), Buffer.alloc(0));
    }) as typeof scrypt);

    await expect(store.replace('agent-1', blobA)).rejects.toThrow(
      'scrypt failed',
    );
    await store.replace('agent-1', blobA);

    expect(await load(store, 'agent-1')).toEqual(blobA);
  });

  it('bounds the derived-key cache and drops the least recently used', async () => {
    deriveCheaply();
    const db = createFakeDb();
    // One store per row, so every row has its own salt.
    for (let i = 0; i < 1025; i++) await save(open(db), `agent-${i}`);
    const reader = open(db);
    for (let i = 0; i < 1024; i++) await load(reader, `agent-${i}`);
    await load(reader, 'agent-0');

    derive.mockClear();
    await load(reader, 'agent-1024'); // Drops agent-1.
    await load(reader, 'agent-0');
    expect(derive).toHaveBeenCalledTimes(1);
    await load(reader, 'agent-1');
    expect(derive).toHaveBeenCalledTimes(2);
  }, 30_000);
});

describe('readShared', () => {
  /** Holds every shared read until the test releases it, in call order. */
  function createGatedDb() {
    const db = createFakeDb();
    const gates: (() => void)[] = [];
    const pool: PostgresPool = {
      async connect() {
        const client = await db.pool.connect();
        return {
          async query(sql, params) {
            const answer = await client.query(sql, params);
            if (sql.startsWith('WITH')) {
              await new Promise<void>(resolve => gates.push(resolve));
            }
            return answer;
          },
          release: () => {
            client.release();
          },
        };
      },
    };
    const release = async () => {
      await vi.waitFor(() => {
        expect(gates.length).toBeGreaterThan(0);
      });
      gates.shift()?.();
    };
    return { db, pool, release };
  }
  const sharedReads = (db: FakeDb) =>
    db.queries.filter(({ sql }) => sql.startsWith('WITH')).length;

  it('takes a shared row lock in one statement', async () => {
    const db = createFakeDb();
    db.rows.set('k', blobA);
    const store = createPostgresCredentialStore({
      pool: db.pool,
      ensureTable: false,
      lockTimeoutMs: 1500,
    });

    await expect(read(store)).resolves.toEqual(blobA);
    expect(db.queries).toHaveLength(1);
    const { sql, params } = db.queries[0];
    expect(sql).toContain('FOR KEY SHARE OF c');
    expect(sql).toContain(`set_config('lock_timeout', '1500ms', true)`);
    // Keeps the lock short, so that readers cannot starve a refresh.
    expect(sql).toContain(`set_config('synchronous_commit', 'off', true)`);
    expect(params).toEqual(['k']);
    expect(db.checkedOut).toBe(0);
  });

  it('keeps the lock timeout of the database when none is set', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });
    await read(store);
    expect(db.queries.at(-1)?.sql).not.toContain('lock_timeout');
  });

  it('shares a query only between callers that asked before it started', async () => {
    const { db, pool, release } = createGatedDb();
    db.rows.set('k', blobA);
    const store = createPostgresCredentialStore({ pool, ensureTable: false });

    const first = read(store);
    await vi.waitFor(() => {
      expect(sharedReads(db)).toBe(1);
    });
    // Another process refreshes while the first query is on its way back.
    db.rows.set('k', blobB);
    const later = Promise.all(Array.from({ length: 50 }, () => read(store)));
    await release();
    await expect(first).resolves.toEqual(blobA);
    await release();
    await expect(later).resolves.toEqual(
      Array.from({ length: 50 }, () => blobB),
    );
    expect(sharedReads(db)).toBe(2);
  });

  it('waits for a refresh in this process and returns its login', async () => {
    const db = createFakeDb();
    db.rows.set('k', blobA);
    const store = createPostgresCredentialStore({ pool: db.pool });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => (finish = resolve));
    const refresh = store.withLock('k', async () => {
      await gate;
      return { result: undefined, next: blobB };
    });
    const pending = read(store);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sharedReads(db)).toBe(0);
    finish();
    await refresh;
    await expect(pending).resolves.toEqual(blobB);
  });

  it('gives each caller of a shared read its own lock timeout', async () => {
    const db = createFakeDb();
    db.rows.set('k', blobA);
    const store = createPostgresCredentialStore({
      pool: db.pool,
      lockTimeoutMs: 200,
    });
    const holder = store.withLock('k', async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      return { result: undefined };
    });
    const early = read(store).catch((error: unknown) => error);
    await new Promise(resolve => setTimeout(resolve, 150));
    const late = read(store);
    await expect(early).resolves.toMatchObject({ code: '55P03' });
    await expect(late).resolves.toEqual(blobA);
    await holder;
  });

  it('returns undefined for a missing row and does not create it', async () => {
    const db = createFakeDb();
    const store = createPostgresCredentialStore({ pool: db.pool });
    await expect(read(store)).resolves.toBeUndefined();
    expect(db.rows.has('k')).toBe(false);
  });

  it('saves a rotated blob whose save failed', async () => {
    const db = createFakeDb();
    db.rows.set('k', blobA);
    const store = createPostgresCredentialStore({
      pool: db.pool,
      ensureTable: false,
    });
    await read(store);
    db.connectError = Object.assign(new Error('refused'), {
      code: 'ECONNREFUSED',
    });
    await store.withLock('k', async () => ({ result: 0, next: blobB }));
    await expect(read(store)).resolves.toEqual(blobB);
    expect(db.rows.get('k')).toEqual(blobA);

    db.connectError = undefined;
    await expect(read(store)).resolves.toEqual(blobB);
    expect(db.rows.get('k')).toEqual(blobB);
  });

  it.each(['connect', 'query'] as const)(
    'serves the cache when the database fails at %s',
    async at => {
      const db = createFakeDb();
      db.rows.set('k', blobA);
      const options = { pool: db.pool, ensureTable: false };
      const store = createPostgresCredentialStore(options);
      const strict = createPostgresCredentialStore({
        ...options,
        cacheFallback: false,
      });
      await read(store);
      await read(strict);
      if (at === 'connect') {
        db.connectError = Object.assign(new Error('refused'), {
          code: 'ECONNREFUSED',
        });
      } else {
        db.failure = { at: 'WITH', code: '57P01', times: 2 };
      }

      await expect(read(store)).resolves.toEqual(blobA);
      await expect(read(strict)).rejects.toMatchObject({
        code: at === 'connect' ? 'ECONNREFUSED' : '57P01',
      });
      expect(db.checkedOut).toBe(0);
    },
  );

  it.each([
    { times: 1, outcome: 'repeats a read' },
    { times: 2, outcome: 'gives up on a read' },
  ])('$outcome that fails with 40001 $times time(s)', async ({ times }) => {
    const db = createFakeDb();
    db.rows.set('k', blobA);
    db.failure = { at: 'WITH', code: '40001', times };
    const store = createPostgresCredentialStore({
      pool: db.pool,
      ensureTable: false,
    });
    const reads = Promise.all([read(store), read(store), read(store)]);
    if (times === 1) {
      await expect(reads).resolves.toEqual([blobA, blobA, blobA]);
    } else {
      await expect(reads).rejects.toMatchObject({ code: '40001' });
    }
    expect(sharedReads(db)).toBe(2);
    expect(db.checkedOut).toBe(0);
  });

  it('fails parallel reads together during an outage', async () => {
    const db = createFakeDb();
    db.rows.set('k', blobA);
    const store = createPostgresCredentialStore({
      pool: db.pool,
      lockTimeoutMs: 50,
    });
    await read(store);
    db.connectError = Object.assign(new Error('timeout'), {
      code: 'ETIMEDOUT',
    });
    // Longer than the lock timeout: the wait for a connection is no lock.
    db.connectDelayMs = 100;
    const reads = Array.from({ length: 10 }, () => read(store));
    await expect(Promise.all(reads)).resolves.toEqual(
      Array.from({ length: 10 }, () => blobA),
    );
  });

  it('does not put an older blob in the cache than replace left there', async () => {
    const { db, pool, release } = createGatedDb();
    db.rows.set('k', blobA);
    const store = createPostgresCredentialStore({ pool, ensureTable: false });
    const pending = read(store);
    await vi.waitFor(() => {
      expect(sharedReads(db)).toBe(1);
    });
    await store.replace('k', blobB);
    await release();
    await expect(pending).resolves.toEqual(blobA);

    db.connectError = Object.assign(new Error('refused'), {
      code: 'ECONNREFUSED',
    });
    await expect(read(store)).resolves.toEqual(blobB);
  });
});

describe('postgresCredentialStoreSql', () => {
  it('emits the table definition for manual migrations', () => {
    expect(postgresCredentialStoreSql()).toContain(
      'CREATE TABLE IF NOT EXISTS "runcell_credentials"',
    );
    expect(postgresCredentialStoreSql('auth.creds')).toContain(
      '"auth"."creds"',
    );
  });
});

/**
 * Integration suite against a real Postgres. Opt in with:
 *
 *   RUNCELL_PG_TEST_URL=postgres://user:pass@localhost:5432/db npm test
 *
 * This is the suite that actually proves the queueing/refresh-race
 * semantics; the fake above only pins the SQL protocol.
 */
const pgUrl = process.env.RUNCELL_PG_TEST_URL;
describe.runIf(Boolean(pgUrl))('postgres integration', () => {
  it('serializes concurrent refreshes so no rotation is clobbered', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: pgUrl, max: 10 });
    const table = `runcell_credentials_test_${Date.now()}`;
    const store = createPostgresCredentialStore({ pool, table });
    const key = 'race-key';

    try {
      // 20 concurrent "refreshes", each from its own store as if from its
      // own process, increment a counter stored in the token. With correct
      // locking every increment survives.
      await store.withLock(key, async () => ({
        result: 0,
        next: {
          anthropic: { type: 'oauth', access: '0', refresh: 'r', expires: 0 },
        },
      }));

      await Promise.all(
        Array.from({ length: 20 }, () =>
          createPostgresCredentialStore({ pool, table }).withLock(
            key,
            async current => {
              const access = Number(
                (current?.anthropic as { access: string }).access,
              );
              // Yield mid-critical-section to invite interleaving.
              await new Promise(resolve => setTimeout(resolve, 5));
              return {
                result: undefined,
                next: {
                  anthropic: {
                    type: 'oauth',
                    access: String(access + 1),
                    refresh: 'r',
                    expires: 0,
                  },
                },
              };
            },
          ),
        ),
      );

      const final = await store.withLock(key, async current => ({
        result: (current?.anthropic as { access: string }).access,
      }));
      expect(final).toBe('20');
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      await pool.end();
    }
  });

  it('creates the table once when several stores start together', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: pgUrl, max: 10 });
    // Exactly 63 characters: Postgres truncates longer identifiers to it.
    const table = `runcell_credentials_test_ddl_${Date.now()}`.padEnd(63, 'x');
    // All spellings name the same relation and must take the same lock.
    const spellings = [table, `public.${table}`, `${table}x`];
    const stores = Array.from({ length: 9 }, (_, i) =>
      createPostgresCredentialStore({ pool, table: spellings[i % 3] }),
    );

    try {
      const results = await Promise.all(
        stores.map((store, i) =>
          store.withLock('k', async () => ({ result: i })),
        ),
      );
      expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      await pool.end();
    }
  });

  it('saves a rotated token after the server drops the connection', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: pgUrl, max: 10 });
    const table = `runcell_credentials_test_drop_${Date.now()}`;
    const options = { pool, table, encryptionKey: 'secret' };
    const store = createPostgresCredentialStore(options);
    const provider = createProvider();

    try {
      await store.withLock('k', async () => ({
        result: 0,
        next: provider.initial,
      }));
      await store.withLock('k', async current => {
        const update = await provider.refresh(current);
        await pool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE pid <> pg_backend_pid() AND state = 'idle in transaction'
             AND query LIKE $1`,
          [`%${table}%`],
        );
        return update;
      });

      const other = createPostgresCredentialStore(options);
      await other.withLock('k', provider.refresh);
      expect(provider.sent).toEqual(['r0', 'r1']);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      await pool.end();
    }
  });

  // Nobody listens for errors of the pool or of its clients here. An `error`
  // event without a listener would end the process, and fails the test run.
  it('rejects a call whose connection breaks and discards the client', async () => {
    const { default: pg } = await import('pg');
    const application = `runcell_store_break_${Date.now()}`;
    const admin = new pg.Pool({ connectionString: pgUrl, max: 2 });
    const pool = new pg.Pool({
      connectionString: pgUrl,
      max: 1,
      application_name: application,
    });
    const table = application;
    const store = createPostgresCredentialStore({ pool, table });
    const breakWhileWaiting = async (
      lockSql: string,
      call: () => Promise<unknown>,
    ) => {
      const blocker = await admin.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(lockSql);
        const outcome = expect(call()).rejects.toMatchObject({ code: '57P01' });
        await vi.waitFor(
          async () => {
            const { rowCount } = await admin.query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
               WHERE application_name = $1 AND wait_event_type = 'Lock'`,
              [application],
            );
            expect(rowCount).toBe(1);
          },
          { timeout: 5000 },
        );
        await outcome;
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      expect(pool.totalCount).toBe(0);
    };

    try {
      // While the store creates its table.
      await breakWhileWaiting(
        `SELECT pg_advisory_xact_lock(hashtext(
           'runcell-credentials-schema:' || current_schema() || '.${table}'))`,
        () => store.withLock('k', async () => ({ result: 0 })),
      );
      await store.replace('k', {});
      // In the transaction of a write.
      await breakWhileWaiting(`SELECT 1 FROM "${table}" FOR UPDATE`, () =>
        store.replace('k', {}),
      );
      const uncached = createPostgresCredentialStore({
        pool,
        table,
        cacheFallback: false,
      });
      await breakWhileWaiting(`SELECT 1 FROM "${table}" FOR UPDATE`, async () =>
        uncached.readShared?.('k'),
      );
      await store.replace('k', {});
    } finally {
      await admin.query(`DROP TABLE IF EXISTS "${table}"`);
      await pool.end();
      await admin.end();
    }
  });

  it('does not reuse a refresh token when only the connection of a waiting call breaks', async () => {
    const { default: pg } = await import('pg');
    const table = `runcell_store_waiter_${Date.now()}`;
    const admin = new pg.Pool({ connectionString: pgUrl, max: 4 });
    const pool = new pg.Pool({
      connectionString: pgUrl,
      max: 2,
      application_name: table,
    });
    const store = createPostgresCredentialStore({ pool, table });
    const other = createPostgresCredentialStore({ pool: admin, table });
    const provider = createProvider();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    try {
      await store.withLock('k', async () => ({
        result: 0,
        next: provider.initial,
      }));
      let refreshed!: () => void;
      const sentToken = new Promise<void>(resolve => {
        refreshed = resolve;
      });
      // The other process has used the token and not saved the new one yet.
      const held = other.withLock('k', async current => {
        const update = await provider.refresh(current);
        refreshed();
        await gate;
        return update;
      });
      await sentToken;
      const waited = store.withLock('k', provider.refresh);
      await vi.waitFor(
        async () => {
          const { rowCount } = await admin.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
             WHERE application_name = $1 AND wait_event_type = 'Lock'`,
            [table],
          );
          expect(rowCount).toBe(1);
        },
        { timeout: 5000 },
      );
      release();
      await Promise.all([held, waited]);
      expect(provider.sent).toEqual(['r0', 'r1']);
    } finally {
      release();
      await admin.query(`DROP TABLE IF EXISTS "${table}"`);
      await pool.end();
      await admin.end();
    }
  });

  it('leaves no listener behind and keeps those of the application', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: pgUrl, max: 1 });
    const table = `runcell_credentials_test_listen_${Date.now()}`;
    const store = createPostgresCredentialStore({ pool, table });
    const listener = () => undefined;

    try {
      const client = await pool.connect();
      client.on('error', listener);
      client.release();
      await store.replace('k', {});
      const before = client.listeners('error');
      for (let call = 0; call < 12; call += 1) {
        await store.withLock('k', async () => ({ result: call }));
        await expect(
          store.withLock('k', () => Promise.reject(new Error('no login'))),
        ).rejects.toThrow('no login');
      }
      // One listener is of the pool, for as long as the client is idle.
      expect(before).toHaveLength(2);
      expect(client.listeners('error')).toHaveLength(2);
      expect(client.listeners('error')).toContain(listener);
      expect(pool.totalCount).toBe(1);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      await pool.end();
    }
  });

  /** A pool of `max` and a store on a new table that holds `blobA`. */
  async function openLogin(
    name: string,
    max: number,
    config: { options?: string; lockTimeoutMs?: number } = {},
  ) {
    const { default: pg } = await import('pg');
    const { options, lockTimeoutMs = 0 } = config;
    const open = (size: number) =>
      new pg.Pool({ connectionString: pgUrl, max: size, options });
    const table = `runcell_credentials_test_${name}_${Date.now()}`;
    const pools = [open(max), open(10)];
    const [store, other] = pools.map(pool =>
      createPostgresCredentialStore({ pool, table, lockTimeoutMs }),
    );
    await store.replace('k', blobA);
    await store.replace('k2', blobA);
    await read(other);
    /** Another process holds the lock until the returned function is called. */
    const refreshElsewhere = async () => {
      let finish!: () => void;
      const gate = new Promise<void>(resolve => (finish = resolve));
      let started!: () => void;
      const locked = new Promise<void>(resolve => (started = resolve));
      const done = other.withLock('k', async () => {
        started();
        await gate;
        return { result: undefined, next: blobB };
      });
      await locked;
      return async () => {
        finish();
        await done;
      };
    };
    const close = async () => {
      await pools[1].query(`DROP TABLE IF EXISTS "${table}"`);
      await Promise.all(pools.map(pool => pool.end()));
    };
    return { store, other, pool: pools[0], table, refreshElsewhere, close };
  }

  it('reads side by side in several processes', async () => {
    const { store, other, pool, table, close } = await openLogin('side', 4);
    const client = await pool.connect();
    try {
      // A reader that keeps its lock for the whole test.
      await client.query('BEGIN');
      await client.query(`SELECT 1 FROM "${table}" FOR KEY SHARE`);
      await expect(Promise.all([read(store), read(other)])).resolves.toEqual([
        blobA,
        blobA,
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await close();
    }
  });

  it.each([2, 10])(
    'waits for a refresh in another process on one connection of a pool of %i',
    async max => {
      const { store, pool, refreshElsewhere, close } = await openLogin(
        `pool${max}`,
        max,
      );
      try {
        const finish = await refreshElsewhere();
        let answered = 0;
        const reads = Array.from({ length: 50 }, async () => {
          const blob = await read(store);
          answered += 1;
          return blob;
        });
        await new Promise(resolve => setTimeout(resolve, 200));
        // Other logins and the application still get a connection.
        await expect(read(store, 'k2')).resolves.toEqual(blobA);
        await pool.query('SELECT 1');
        expect(pool.totalCount - pool.idleCount).toBe(1);
        expect(answered).toBe(0);

        await finish();
        await expect(Promise.all(reads)).resolves.toEqual(
          Array.from({ length: 50 }, () => blobB),
        );
      } finally {
        await close();
      }
    },
  );

  it('repairs a client that was returned with an aborted transaction', async () => {
    const { store, pool, close } = await openLogin('aborted', 1);
    try {
      const client = await pool.connect();
      await client.query('BEGIN');
      await expect(client.query('SELECT 1 / 0')).rejects.toMatchObject({
        code: '22012',
      });
      client.release();
      await expect(read(store)).rejects.toMatchObject({ code: '25P02' });
      await expect(read(store)).resolves.toEqual(blobA);
    } finally {
      await close();
    }
  });

  it.each(['repeatable read', 'serializable'])(
    'reads the new login after a refresh elsewhere when the default is %s',
    async isolation => {
      const { store, refreshElsewhere, close } = await openLogin(
        isolation.slice(0, 6),
        4,
        {
          options: `-c default_transaction_isolation=${isolation.replace(' ', '\\ ')}`,
        },
      );
      try {
        const finish = await refreshElsewhere();
        const reads = Promise.all(Array.from({ length: 5 }, () => read(store)));
        const settled = reads.catch((error: unknown) => error);
        await new Promise(resolve => setTimeout(resolve, 200));
        await finish();
        await expect(settled).resolves.toEqual(
          Array.from({ length: 5 }, () => blobB),
        );
      } finally {
        await close();
      }
    },
  );

  it('does not hold the lock of a shared read until the commit is on disk', async () => {
    // Every commit that waits for the disk takes at least 100 ms here. Readers
    // that wait for it can keep a refresh out for many seconds.
    const { store, close } = await openLogin('disk', 1, {
      options: '-c commit_delay=100000 -c commit_siblings=0',
    });
    try {
      const startedAt = performance.now();
      for (let i = 0; i < 20; i += 1) await read(store);
      expect(performance.now() - startedAt).toBeLessThan(2000);
    } finally {
      await close();
    }
  });

  it('ends a shared read with 55P03 and keeps the settings of the session', async () => {
    const { store, pool, refreshElsewhere, close } = await openLogin('to', 1, {
      lockTimeoutMs: 100,
    });
    try {
      const settings = async () =>
        (
          await pool.query<{ lock: string; commit: string }>(
            `SELECT current_setting('lock_timeout') AS lock,
               current_setting('synchronous_commit') AS commit`,
          )
        ).rows[0];
      const before = await settings();
      const finish = await refreshElsewhere();
      await expect(read(store)).rejects.toMatchObject({ code: '55P03' });
      await finish();
      await expect(read(store)).resolves.toEqual(blobB);
      await expect(settings()).resolves.toEqual(before);
    } finally {
      await close();
    }
  });

  it.each([
    { limit: 'lockTimeoutMs', config: { lockTimeoutMs: 100 } },
    { limit: 'the session', config: { options: '-c lock_timeout=100' } },
  ])(
    'waits for a lock on the table within the limit of $limit',
    async ({ limit, config }) => {
      const { store, pool, table, close } = await openLogin(
        `table${limit.length}`,
        4,
        config,
      );
      const migration = await pool.connect();
      try {
        await migration.query('BEGIN');
        await migration.query(`LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`);
        const running = read(store).catch((error: unknown) => error);
        await new Promise(resolve => setTimeout(resolve, 300));
        const checkedOut = pool.totalCount - pool.idleCount - 1;
        if (limit === 'the session') {
          expect(checkedOut).toBe(0);
          await expect(running).resolves.toMatchObject({ code: '55P03' });
        } else {
          // PostgreSQL locks the table before the statement sets its timeout.
          expect(checkedOut).toBe(1);
          await expect(read(store)).rejects.toMatchObject({ code: '55P03' });
          await migration.query('COMMIT');
          await expect(running).resolves.toEqual(blobA);
        }
      } finally {
        await migration.query('ROLLBACK');
        migration.release();
        await close();
      }
    },
  );

  it('returns undefined when the row is deleted while a read waits', async () => {
    const { store, pool, table, close } = await openLogin('delete', 4);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM "${table}" WHERE key = 'k'`);
      const pending = read(store);
      await new Promise(resolve => setTimeout(resolve, 50));
      await client.query('COMMIT');
      await expect(pending).resolves.toBeUndefined();
      const { rows } = await client.query(`SELECT key FROM "${table}"`);
      expect(rows).toEqual([{ key: 'k2' }]);
    } finally {
      client.release();
      await close();
    }
  });

  it('queues waiters instead of rejecting while the lock is held', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: pgUrl, max: 10 });
    const table = `runcell_credentials_test_q_${Date.now()}`;
    const store = createPostgresCredentialStore({ pool, table });
    const other = createPostgresCredentialStore({ pool, table });

    try {
      // Seed the row, so the waiter queues on the row lock and not on the
      // holder's uncommitted insert.
      await store.withLock('k', async () => ({ result: 0 }));
      const order: string[] = [];
      const held = store.withLock('k', async () => {
        order.push('holder-in');
        await new Promise(resolve => setTimeout(resolve, 200));
        order.push('holder-out');
        return { result: 0 };
      });
      // Give the holder time to take the lock before the waiter arrives.
      await new Promise(resolve => setTimeout(resolve, 50));
      const waited = other.withLock('k', async () => {
        order.push('waiter-in');
        return { result: 0 };
      });

      await Promise.all([held, waited]);
      expect(order).toEqual(['holder-in', 'holder-out', 'waiter-in']);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      await pool.end();
    }
  });

  it('rejects waiters with 55P03 after lockTimeoutMs, in and across stores', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: pgUrl, max: 10 });
    const table = `runcell_credentials_test_t_${Date.now()}`;
    const options = { pool, table, lockTimeoutMs: 100 };
    const store = createPostgresCredentialStore(options);
    const other = createPostgresCredentialStore(options);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let held: Promise<number> | undefined;

    try {
      await store.withLock('k', async () => ({ result: 0 }));
      held = store.withLock('k', async () => {
        order.push('holder-in');
        await gate;
        return { result: 0 };
      });
      await new Promise(resolve => setTimeout(resolve, 50));

      const waiters = [store, other].map(waiter =>
        waiter.withLock('k', async () => {
          order.push('waiter-in');
          return { result: 0 };
        }),
      );
      for (const waiter of waiters) {
        await expect(waiter).rejects.toMatchObject({ code: '55P03' });
      }
      expect(order).toEqual(['holder-in']);

      release();
      await held;
      for (const later of [store, other]) {
        await later.withLock('k', async () => {
          order.push('later-in');
          return { result: 0 };
        });
      }
      expect(order).toEqual(['holder-in', 'later-in', 'later-in']);
    } finally {
      // The holder's open transaction would block DROP TABLE.
      release();
      await held?.catch(() => undefined);
      try {
        await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      } finally {
        await pool.end();
      }
    }
  });
});
