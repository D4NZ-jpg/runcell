/**
 * Runs the limiter against PGlite (in-process PostgreSQL). PGlite has a
 * single connection, so the test pools hand it to one client at a time,
 * across all pools: transactions from independent limiter instances
 * ("workers") run one after another. Parallel connections are covered by
 * multiworker.test.ts against a real PostgreSQL server.
 */
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConcurrencyConfigError,
  ConcurrencyQueueFullError,
  ConcurrencyTimeoutError,
  type ConcurrencyLease,
  type ConcurrencyLimiter,
  type ConcurrencyLimits,
  type ConcurrencyRequest,
} from 'runcell';
import { concurrencyConformanceCases } from 'runcell/concurrency';
import {
  createPostgresConcurrencyLimiter,
  postgresConcurrencySchemaSql,
  type PostgresConcurrencyLimiterOptions,
  type PostgresPool,
} from './index.js';

let pg: PGlite;
let prefixCounter = 0;

/*
 * PGlite has one connection, so a client must own it for a whole
 * transaction. The queue is per PGlite instance, not per pool: several
 * pools (one per simulated worker) share the connection, and statements of
 * one worker must never run inside another worker's transaction.
 */
const connectionQueues = new WeakMap<PGlite, { tail: Promise<void> }>();

function pglitePool(instance: PGlite): PostgresPool & { failConnect?: Error } {
  let queue = connectionQueues.get(instance);
  if (!queue) {
    queue = { tail: Promise.resolve() };
    connectionQueues.set(instance, queue);
  }
  const shared = queue;
  const pool: PostgresPool & { failConnect?: Error } = {
    async connect() {
      if (pool.failConnect) throw pool.failConnect;
      let unlock!: () => void;
      const previous = shared.tail;
      shared.tail = new Promise<void>(resolve => {
        unlock = resolve;
      });
      await previous;
      let released = false;
      return {
        async query(sql, params) {
          const result = await instance.query<Record<string, unknown>>(
            sql,
            params ? [...params] : [],
          );
          return { rows: result.rows };
        },
        release() {
          if (!released) {
            released = true;
            unlock();
          }
        },
      };
    },
  };
  return pool;
}

/** A pool whose clients wait `delayMs` before each COMMIT. */
function slowCommitPool(delayMs: number): PostgresPool {
  const inner = pglitePool(pg);
  return {
    async connect() {
      const client = await inner.connect();
      return {
        async query(sql, params) {
          if (sql === 'COMMIT') {
            await new Promise(resolve => setTimeout(resolve, delayMs));
          }
          return client.query(sql, params);
        },
        release: error => {
          client.release(error);
        },
      };
    },
  };
}

beforeAll(async () => {
  pg = await PGlite.create();
}, 60_000);

afterAll(async () => {
  await pg.close();
});

const freshPrefix = () => `cc_${(prefixCounter += 1)}`;

async function secondaryIndexes(table: string): Promise<string[]> {
  const { rows } = await pg.query<{ relname: string }>(
    `SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = '"${table}"'::regclass AND NOT i.indisprimary`,
  );
  return rows.map(row => row.relname);
}

function limiter<W extends string = 'default'>(
  limits: ConcurrencyLimits<W>,
  extra: Partial<PostgresConcurrencyLimiterOptions<W>> = {},
) {
  return createPostgresConcurrencyLimiter<W>({
    db: pglitePool(pg),
    name: 'shared',
    pollIntervalMs: 10,
    queueEntryTtlMs: 2_000,
    ...limits,
    ...extra,
  });
}

let requestCounter = 0;
// `W` comes from the limiter the request is passed to.
function request<W extends string>(
  workload: NoInfer<W> | undefined,
  extra: Partial<ConcurrencyRequest<W>> = {},
): ConcurrencyRequest<W> {
  requestCounter += 1;
  return {
    workload,
    runId: `run-${requestCounter}`,
    rootRunId: `run-${requestCounter}`,
    parentRunId: undefined,
    requestId: `req-${requestCounter}`,
    metadata: {},
    timeoutMs: undefined,
    signal: new AbortController().signal,
    ...extra,
  };
}

const sharedModel: ConcurrencyLimits<'interactive' | 'background'> = {
  maxConcurrent: 8,
  maxQueued: 200,
  workloads: {
    interactive: { reserved: 2, priority: 10, maxWaitMs: 60_000 },
    background: { maxConcurrent: 6, maxWaitMs: 300_000 },
  },
};

describe('postgres limiter conformance', () => {
  for (const testCase of concurrencyConformanceCases({
    leaseTtlMs: 400,
    createLimiter: ({ capacity, leaseTtlMs }) =>
      limiter(
        { maxConcurrent: capacity },
        { tablePrefix: freshPrefix(), leaseTtlMs },
      ),
  })) {
    it(testCase.name, () => testCase.run(), 30_000);
  }
});

describe('createPostgresConcurrencyLimiter', () => {
  it('enforces the limit and workload ceilings across independent workers', async () => {
    const tablePrefix = freshPrefix();
    const workers = [1, 2, 3].map(() => limiter(sharedModel, { tablePrefix }));
    let active = 0;
    let peak = 0;
    let background = 0;
    let peakBackground = 0;
    const run = async (
      index: number,
      workload: 'interactive' | 'background',
    ) => {
      const worker = workers[index % workers.length];
      if (!worker) throw new Error('no worker');
      const lease = await worker.acquire(request(workload));
      active += 1;
      if (workload === 'background') background += 1;
      peak = Math.max(peak, active);
      peakBackground = Math.max(peakBackground, background);
      await new Promise(resolve => setTimeout(resolve, 15));
      active -= 1;
      if (workload === 'background') background -= 1;
      await worker.release(lease);
    };
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        run(i, i % 3 === 0 ? 'interactive' : 'background'),
      ),
    );
    expect(peak).toBeLessThanOrEqual(8);
    expect(peakBackground).toBeLessThanOrEqual(6);
    expect(await workers[0]?.stats()).toMatchObject({ active: 0, queued: 0 });
  }, 30_000);

  it('serves interactive requests from reserved slots under a background backlog', async () => {
    const tablePrefix = freshPrefix();
    const a = limiter(sharedModel, { tablePrefix });
    const b = limiter(sharedModel, { tablePrefix });
    const backlog: Promise<ConcurrencyLease<'interactive' | 'background'>>[] =
      [];
    for (let i = 0; i < 10; i += 1) {
      backlog.push((i % 2 ? a : b).acquire(request('background')));
    }
    await expect
      .poll(async () => (await a.stats()).workloads.background)
      .toEqual({ active: 6, queued: 4 });

    const startedAt = Date.now();
    const interactive = await Promise.all([
      a.acquire(request('interactive')),
      b.acquire(request('interactive')),
    ]);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    const stats = await a.stats();
    expect(stats.active).toBe(8);
    expect(stats.workloads.background.active).toBe(6);

    for (const lease of interactive) await a.release(lease);
    // Grant order follows queue order, not push order: release each
    // background lease as soon as it is granted.
    await Promise.all(
      backlog.map(pending => pending.then(lease => a.release(lease))),
    );
    expect(await a.stats()).toMatchObject({ active: 0, queued: 0 });
  }, 30_000);

  it('grants by priority across workloads and FIFO within one', async () => {
    const worker = limiter(
      { maxConcurrent: 1, workloads: { lo: {}, hi: { priority: 5 } } },
      { tablePrefix: freshPrefix() },
    );
    const holder = await worker.acquire(request('lo'));
    const order: string[] = [];
    const track = (label: string, workload: 'lo' | 'hi') =>
      worker.acquire(request(workload)).then(async lease => {
        order.push(label);
        await worker.release(lease);
      });
    const pending = [track('lo-1', 'lo')];
    await expect.poll(async () => (await worker.stats()).queued).toBe(1);
    pending.push(track('hi-1', 'hi'));
    await expect.poll(async () => (await worker.stats()).queued).toBe(2);
    pending.push(track('hi-2', 'hi'));
    await expect.poll(async () => (await worker.stats()).queued).toBe(3);
    await worker.release(holder);
    await Promise.all(pending);
    expect(order).toEqual(['hi-1', 'hi-2', 'lo-1']);
  }, 30_000);

  it('rejects requests beyond the queue limit', async () => {
    const worker = limiter(
      { maxConcurrent: 1, maxQueued: 1 },
      { tablePrefix: freshPrefix() },
    );
    const holder = await worker.acquire(request(undefined));
    const controller = new AbortController();
    const queued = worker.acquire(
      request(undefined, { signal: controller.signal }),
    );
    await expect.poll(async () => (await worker.stats()).queued).toBe(1);
    await expect(worker.acquire(request(undefined))).rejects.toBeInstanceOf(
      ConcurrencyQueueFullError,
    );
    controller.abort(new Error('done'));
    await expect(queued).rejects.toThrow('done');
    await worker.release(holder);
    expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('removes a waiting request at its database-time deadline', async () => {
    const worker = limiter(
      { maxConcurrent: 1 },
      { tablePrefix: freshPrefix() },
    );
    const holder = await worker.acquire(request(undefined));
    await expect(
      worker.acquire(request(undefined, { timeoutMs: 50 })),
    ).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
    expect((await worker.stats()).queued).toBe(0);
    await worker.release(holder);
  });

  it('leaks no slot when grants race cancellation', async () => {
    const worker = limiter(
      { maxConcurrent: 2 },
      { tablePrefix: freshPrefix() },
    );
    await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const controller = new AbortController();
        const pending = worker.acquire(
          request(undefined, { signal: controller.signal }),
        );
        setTimeout(() => {
          controller.abort(new Error('cancel'));
        }, i % 5);
        try {
          await worker.release(await pending);
        } catch {
          // Cancelled before or after the grant.
        }
      }),
    );
    expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
    const a = await worker.acquire(request(undefined));
    const b = await worker.acquire(request(undefined));
    await worker.release(a);
    await worker.release(b);
  }, 30_000);

  it('reclaims a crashed worker’s queue entries and slots', async () => {
    const tablePrefix = freshPrefix();
    const worker = limiter(
      { maxConcurrent: 1 },
      { tablePrefix, leaseTtlMs: 200 },
    );
    // A slot whose worker died without releasing it.
    await worker.acquire(request(undefined));
    // A queued entry at the head whose worker died: no more heartbeats.
    const entries = `"${tablePrefix}_entries"`;
    await pg.query(
      `INSERT INTO ${entries} (id, limiter, workload, state, heartbeat_expires_at, request_id, run_id, root_run_id)
       VALUES ('ghost', 'shared', 'default', 'waiting', now() + interval '100 milliseconds', 'r', 'r', 'r')`,
    );
    const lease = await worker.acquire(request(undefined));
    expect(lease.id).not.toBe('ghost');
    const { rows } = await pg.query(
      `SELECT id FROM ${entries} WHERE id = 'ghost'`,
    );
    expect(rows).toHaveLength(0);
    await worker.release(lease);
  }, 30_000);

  it('fails closed instead of returning a slot that expired before it was returned', async () => {
    const tablePrefix = freshPrefix();
    const slow = limiter(
      { maxConcurrent: 1 },
      { db: slowCommitPool(100), tablePrefix, leaseTtlMs: 50 },
    );
    await expect(slow.acquire(request(undefined))).rejects.toThrow(/expired/);
    expect(await slow.stats()).toMatchObject({ active: 0, queued: 0 });

    // The same for a slot granted while polling. The granting worker sets
    // the TTL.
    const fast = limiter({ maxConcurrent: 1 }, { tablePrefix, leaseTtlMs: 50 });
    const held = await fast.acquire(request(undefined));
    const polled = slow.acquire(request(undefined));
    await fast.release(held);
    await expect(polled).rejects.toThrow(/expired/);
    expect(await fast.stats()).toMatchObject({ active: 0, queued: 0 });

    // And for a renewal.
    const long = limiter({ maxConcurrent: 1 }, { tablePrefix });
    const lease = await long.acquire(request(undefined));
    expect(
      await slow.renew(lease, { signal: new AbortController().signal }),
    ).toBeUndefined();
    await long.release(lease);

    // A round trip within the TTL only shortens the lease.
    const within = limiter(
      { maxConcurrent: 1 },
      { db: slowCommitPool(100), tablePrefix, leaseTtlMs: 1_000 },
    );
    const shortened = await within.acquire(request(undefined));
    expect(shortened.ttlMs).toBeGreaterThan(0);
    expect(shortened.ttlMs).toBeLessThanOrEqual(900);
    await within.release(shortened);
  }, 30_000);

  it('rejects workers that share a name with different limits', async () => {
    const tablePrefix = freshPrefix();
    const a = limiter({ maxConcurrent: 2 }, { tablePrefix });
    const b = limiter({ maxConcurrent: 3 }, { tablePrefix });
    await a.release(await a.acquire(request(undefined)));
    await expect(b.acquire(request(undefined))).rejects.toBeInstanceOf(
      ConcurrencyConfigError,
    );
    const c = limiter(
      { maxConcurrent: 3 },
      { tablePrefix, onConflict: 'replace' },
    );
    await c.release(await c.acquire(request(undefined)));
    await expect(a.acquire(request(undefined))).rejects.toBeInstanceOf(
      ConcurrencyConfigError,
    );
    // Different names are independent capacities.
    const other = limiter({ maxConcurrent: 5 }, { tablePrefix, name: 'other' });
    await other.release(await other.acquire(request(undefined)));
  });

  it('lets workers with replaced limits release their slots and leave the queue', async () => {
    const tablePrefix = freshPrefix();
    const old = limiter({ maxConcurrent: 2 }, { tablePrefix });
    // Polls far apart, so the test aborts it before its next check.
    const oldSlowPoll = limiter(
      { maxConcurrent: 2 },
      { tablePrefix, pollIntervalMs: 2_000, queueEntryTtlMs: 5_000 },
    );
    const held = await Promise.all([
      old.acquire(request(undefined)),
      old.acquire(request(undefined)),
    ]);
    const polling = old.acquire(request(undefined));
    const controller = new AbortController();
    const cancelled = oldSlowPoll.acquire(
      request(undefined, { signal: controller.signal }),
    );
    await expect.poll(async () => (await old.stats()).queued).toBe(2);

    const current = limiter(
      { maxConcurrent: 1 },
      { tablePrefix, onConflict: 'replace' },
    );
    const pending = current.acquire(request(undefined));
    await expect.poll(async () => (await current.stats()).queued).toBe(3);
    // Old waiting requests fail at their next check and leave the queue.
    await expect(polling).rejects.toBeInstanceOf(ConcurrencyConfigError);
    controller.abort(new Error('cancel'));
    await expect(cancelled).rejects.toThrow('cancel');
    expect((await current.stats()).queued).toBe(1);
    // Old running requests still release, without applying the old limit.
    await old.release(held[0]);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(await current.stats()).toMatchObject({ active: 1, queued: 1 });
    await old.release(held[1]);
    await current.release(await pending);
    expect(await current.stats()).toMatchObject({ active: 0, queued: 0 });
  }, 30_000);

  it('surfaces database failures', async () => {
    const db = pglitePool(pg);
    db.failConnect = new Error('connection refused');
    const worker = limiter(
      { maxConcurrent: 1 },
      { db, tablePrefix: freshPrefix() },
    );
    await expect(worker.acquire(request(undefined))).rejects.toThrow(
      'connection refused',
    );
  });

  it('rejects unknown workloads and invalid options', async () => {
    const worker = limiter(sharedModel, { tablePrefix: freshPrefix() });
    // Untyped callers (plain JavaScript) are still checked at runtime.
    const untyped = worker as ConcurrencyLimiter;
    await expect(
      untyped.acquire(request<string>('batch')),
    ).rejects.toBeInstanceOf(ConcurrencyConfigError);
    expect(() => {
      worker.validateWorkload(undefined);
    }).toThrow(/no default workload/);
    expect(() =>
      limiter({ maxConcurrent: 1 }, { tablePrefix: 'bad-name' }),
    ).toThrow(ConcurrencyConfigError);
    expect(() => limiter({ maxConcurrent: 1 }, { name: '' })).toThrow(
      ConcurrencyConfigError,
    );
    expect(() =>
      limiter(
        { maxConcurrent: 1 },
        { pollIntervalMs: 1_000, queueEntryTtlMs: 1_500 },
      ),
    ).toThrow(ConcurrencyConfigError);
  });

  it('rejects table prefixes whose table names would be truncated', async () => {
    // PostgreSQL truncates identifiers to 63 characters. One more character
    // would truncate `<prefix>_limiters` and cut the index name down to
    // `<prefix>_entries`.
    const longest = 'p'.repeat(54);
    const worker = limiter({ maxConcurrent: 1 }, { tablePrefix: longest });
    await worker.release(await worker.acquire(request(undefined)));
    expect(await secondaryIndexes(`${longest}_entries`)).toEqual([
      `${longest}_entries_`,
    ]);
    expect(() =>
      limiter({ maxConcurrent: 1 }, { tablePrefix: `${longest}p` }),
    ).toThrow(ConcurrencyConfigError);
    expect(() => postgresConcurrencySchemaSql(`${longest}p`)).toThrow(
      /at most 54 characters/,
    );
    expect(() =>
      postgresConcurrencySchemaSql(`${'s'.repeat(63)}.${longest}`),
    ).not.toThrow();
    expect(() =>
      postgresConcurrencySchemaSql(`${'s'.repeat(64)}.${longest}`),
    ).toThrow(ConcurrencyConfigError);
  });

  it('keeps the tables that 0.1.0 created for a long prefix', async () => {
    // 0.1.0 named the index without shortening it and let PostgreSQL
    // truncate the name.
    const tablePrefix = 'tenant_acme_prod_runcell_concurrency_v2';
    for (const statement of postgresConcurrencySchemaSql(tablePrefix)) {
      await pg.query(
        statement.replace(
          /CREATE INDEX IF NOT EXISTS "[^"]+"/,
          `CREATE INDEX IF NOT EXISTS "${tablePrefix}_entries_limiter_state_seq"`,
        ),
      );
    }
    const a = limiter({ maxConcurrent: 1 }, { tablePrefix });
    const b = limiter({ maxConcurrent: 1 }, { tablePrefix });
    const held = await a.acquire(request(undefined));
    await expect(
      b.acquire(request(undefined, { timeoutMs: 50 })),
    ).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
    await a.release(held);
    expect(await secondaryIndexes(`${tablePrefix}_entries`)).toEqual([
      `${tablePrefix}_entries_limiter_state_seq`.slice(0, 63),
    ]);
  });

  it('exposes an idempotent schema migration', async () => {
    const statements = postgresConcurrencySchemaSql('migrated.concurrency');
    await pg.query('CREATE SCHEMA IF NOT EXISTS migrated');
    for (const statement of [...statements, ...statements]) {
      await pg.query(statement);
    }
    const worker = limiter(
      { maxConcurrent: 1 },
      { tablePrefix: 'migrated.concurrency', ensureSchema: false },
    );
    await worker.release(await worker.acquire(request(undefined)));
  });
});
