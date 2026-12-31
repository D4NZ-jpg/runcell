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
 * transaction. All pools share this queue: statements of one worker must
 * never run inside another worker's transaction.
 */
let connectionTail = Promise.resolve();

const connect: PostgresPool['connect'] = async () => {
  let release!: () => void;
  const previous = connectionTail;
  connectionTail = new Promise<void>(resolve => {
    release = resolve;
  });
  await previous;
  return {
    async query(sql, params) {
      const result = await pg.query<Record<string, unknown>>(
        sql,
        params ? [...params] : [],
      );
      return { rows: result.rows };
    },
    release,
  };
};

/** A pool whose clients wait `delayMs` before each COMMIT. */
function slowCommitPool(delayMs: number): PostgresPool {
  return {
    async connect() {
      const client = await connect();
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
    db: { connect },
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

describe.each(['arrival', 'started-first'] as const)(
  'postgres limiter conformance, order %s',
  queueOrder => {
    for (const testCase of concurrencyConformanceCases({
      leaseTtlMs: 400,
      queueOrder,
      createLimiter: ({ capacity, leaseTtlMs }) =>
        limiter(
          { maxConcurrent: capacity, queueOrder },
          { tablePrefix: freshPrefix(), leaseTtlMs },
        ),
    })) {
      it(testCase.name, () => testCase.run(), 30_000);
    }
  },
);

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

  it('counts the slots of started runs across workers that each serve one request', async () => {
    const tablePrefix = freshPrefix();
    const worker = () =>
      limiter(
        { maxConcurrent: 1, queueOrder: 'started-first' },
        { tablePrefix },
      );
    let slot = await worker().acquire(request(undefined));
    const newRun = worker()
      .acquire(request(undefined))
      .then(lease => ({ lease, isNewRun: true }));
    await expect.poll(async () => (await worker().stats()).queued).toBe(1);
    let served = 0;
    while (served < 25) {
      const next = worker()
        .acquire(request(undefined, { rootRunStarted: true }))
        .then(lease => ({ lease, isNewRun: false }));
      await expect.poll(async () => (await worker().stats()).queued).toBe(2);
      await worker().release(slot);
      const { lease, isNewRun } = await Promise.race([next, newRun]);
      if (isNewRun) {
        await worker().release(lease);
        await worker().release((await next).lease);
        break;
      }
      slot = lease;
      served += 1;
    }
    expect(served).toBe(9);
    const { rows } = await pg.query(
      `SELECT limiter, fingerprint FROM "${tablePrefix}_limiters" WHERE limiter <> 'shared'`,
    );
    expect(rows).toEqual([
      {
        limiter: 'runcell:started-in-a-row:shared',
        fingerprint: '{"default": 1}',
      },
    ]);
  }, 60_000);

  it('keeps the arrival order of started runs when the database clock goes back', async () => {
    const worker = limiter(
      { maxConcurrent: 1, queueOrder: 'started-first' },
      { tablePrefix: freshPrefix(), leaseTtlMs: 7_200_000 },
    );
    const holder = await worker.acquire(request(undefined));
    const order: string[] = [];
    const track = async (label: string) => {
      const lease = await worker.acquire(
        request(undefined, { rootRunStarted: true }),
      );
      order.push(label);
      await worker.release(lease);
    };
    const queued = async () => (await worker.stats()).queued;
    const pending = [track('first')];
    await expect.poll(queued).toBe(1);
    // As after a failover to a server whose clock is a minute behind.
    await pg.exec(`CREATE SCHEMA late;
      CREATE FUNCTION late.clock_timestamp() RETURNS timestamptz LANGUAGE sql
        AS $$ SELECT pg_catalog.clock_timestamp() - interval '1 minute' $$;
      CREATE FUNCTION late.statement_timestamp() RETURNS timestamptz LANGUAGE sql
        AS $$ SELECT pg_catalog.statement_timestamp() - interval '1 minute' $$;
      SET search_path = late, pg_catalog, public;`);
    try {
      pending.push(track('second'));
      await expect.poll(queued).toBe(2);
      await worker.release(holder);
      await Promise.all(pending);
    } finally {
      await pg.exec('SET search_path TO DEFAULT; DROP SCHEMA late CASCADE');
    }
    expect(order).toEqual(['first', 'second']);
  }, 30_000);

  it('drops the last arrival of a batch, also when it is a started run', async () => {
    const worker = limiter(
      { maxConcurrent: 1, maxQueued: 2, queueOrder: 'started-first' },
      { tablePrefix: freshPrefix() },
    );
    const holder = await worker.acquire(request(undefined));
    // The first request is sent at once, and the other two together after it.
    const results = Promise.allSettled(
      [false, false, true].map(async rootRunStarted => {
        await worker.release(
          await worker.acquire(request(undefined, { rootRunStarted })),
        );
      }),
    );
    await expect.poll(async () => (await worker.stats()).queued).toBe(2);
    await worker.release(holder);
    expect((await results).map(({ status }) => status)).toEqual([
      'fulfilled',
      'fulfilled',
      'rejected',
    ]);
  });

  it('serves the entries of workers that do not know the order after started runs', async () => {
    const tablePrefix = freshPrefix();
    const old = limiter({ maxConcurrent: 1 }, { tablePrefix });
    const current = limiter(
      { maxConcurrent: 1, queueOrder: 'started-first' },
      { tablePrefix },
    );
    const holder = await old.acquire(request(undefined));
    const order: string[] = [];
    const track = async (
      worker: typeof old,
      label: string,
      rootRunStarted: boolean,
    ) => {
      const lease = await worker.acquire(
        request(undefined, { rootRunStarted }),
      );
      order.push(label);
      await worker.release(lease);
    };
    const pending: Promise<void>[] = [];
    for (const [worker, label, started] of [
      [old, 'old-new', false],
      [old, 'old-started', true],
      [current, 'new', false],
      [current, 'started', true],
    ] as const) {
      pending.push(track(worker, label, started));
      await expect
        .poll(async () => (await old.stats()).queued)
        .toBe(pending.length);
    }
    // The old worker makes this allocation, with its own `ORDER BY seq`.
    await old.release(holder);
    await Promise.all(pending);
    expect(order).toEqual(['started', 'old-new', 'old-started', 'new']);
  }, 30_000);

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

  it('removes a crashed worker’s queue entry instead of granting it', async () => {
    const tablePrefix = freshPrefix();
    const worker = limiter({ maxConcurrent: 1 }, { tablePrefix });
    const holder = await worker.acquire(request(undefined));
    // A queued entry at the head whose worker died: no more heartbeats.
    const entries = `"${tablePrefix}_entries"`;
    await pg.query(
      `INSERT INTO ${entries} (id, limiter, workload, state, heartbeat_expires_at, request_id, run_id, root_run_id)
       VALUES ('ghost', 'shared', 'default', 'waiting', now(), 'r', 'r', 'r')`,
    );
    await worker.release(holder);
    const { rows } = await pg.query(
      `SELECT id FROM ${entries} WHERE id = 'ghost'`,
    );
    expect(rows).toHaveLength(0);
  });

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
    const db: PostgresPool = {
      connect: () => Promise.reject(new Error('connection refused')),
    };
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
    // The second name is the key of the row in which the limiter "a" counts.
    for (const name of ['', 'runcell:started-in-a-row:a']) {
      expect(() => limiter({ maxConcurrent: 1 }, { name })).toThrow(
        ConcurrencyConfigError,
      );
    }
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
