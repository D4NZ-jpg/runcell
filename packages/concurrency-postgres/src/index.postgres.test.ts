/**
 * Runs the limiter against a real PostgreSQL server on parallel connections
 * in one process, so a test can hold a lock or pause a worker's transaction
 * at an exact point. Separate worker processes are covered by
 * multiworker.test.ts.
 *
 * Run with:
 *   RUNCELL_PG_TEST_URL=postgres://user:pass@localhost:5432/db npm test
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConcurrencyConfigError,
  ConcurrencyTimeoutError,
  type ConcurrencyRequest,
} from 'runcell';
import {
  createPostgresConcurrencyLimiter,
  type PostgresPool,
} from './index.js';

const pgUrl = process.env.RUNCELL_PG_TEST_URL;

let requestCounter = 0;
function request(
  timeoutMs?: number,
  signal = new AbortController().signal,
): ConcurrencyRequest<'default'> {
  requestCounter += 1;
  return {
    workload: undefined,
    runId: `run-${requestCounter}`,
    rootRunId: `run-${requestCounter}`,
    parentRunId: undefined,
    requestId: `req-${requestCounter}`,
    metadata: {},
    timeoutMs,
    signal,
  };
}

/** A pool whose clients await `beforeQuery` before each statement. */
function observed(
  pool: PostgresPool,
  beforeQuery: (sql: string) => Promise<void> | void,
): PostgresPool {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        async query(sql, params) {
          await beforeQuery(sql);
          return client.query(sql, params);
        },
        release: error => {
          client.release(error);
        },
      };
    },
  };
}

/** Only the check of the waiting requests skips a locked limiter row. */
const isCheck = (sql: string) => /_limiters" .*SKIP LOCKED/.test(sql);

describe.runIf(Boolean(pgUrl))(
  'postgres limiter on parallel connections',
  () => {
    let db: import('pg').Pool;
    const prefixes: string[] = [];
    const freshPrefix = () => {
      const prefix = `pc_${process.pid}_${prefixes.length + 1}`;
      prefixes.push(prefix);
      return prefix;
    };

    beforeAll(async () => {
      const { default: pg } = await import('pg');
      db = new pg.Pool({ connectionString: pgUrl, max: 8 });
    });

    afterAll(async () => {
      for (const prefix of prefixes) {
        await db.query(
          `DROP TABLE IF EXISTS "${prefix}_entries", "${prefix}_limiters"`,
        );
      }
      await db.end();
    });

    it('keeps the limit when the database defaults to REPEATABLE READ', async () => {
      const { default: pg } = await import('pg');
      const repeatableRead = new pg.Pool({
        connectionString: pgUrl,
        max: 4,
        options: '-c default_transaction_isolation=repeatable\\ read',
      });
      try {
        const tablePrefix = freshPrefix();
        let holdCommit = false;
        let reachedCommit!: () => void;
        const commitReached = new Promise<void>(resolve => {
          reachedCommit = resolve;
        });
        let releaseCommit!: () => void;
        const commitReleased = new Promise<void>(resolve => {
          releaseCommit = resolve;
        });
        let requestedLock!: () => void;
        const lockRequested = new Promise<void>(resolve => {
          requestedLock = resolve;
        });
        const options = { name: 'shared', tablePrefix, maxConcurrent: 1 };
        const a = createPostgresConcurrencyLimiter({
          ...options,
          db: observed(repeatableRead, sql => {
            if (holdCommit && sql === 'COMMIT') {
              reachedCommit();
              return commitReleased;
            }
          }),
        });
        const b = createPostgresConcurrencyLimiter({
          ...options,
          db: observed(repeatableRead, sql => {
            if (sql.includes('FOR UPDATE')) requestedLock();
          }),
        });
        // The tables and the limiter row exist before the race.
        await a.release(await a.acquire(request()));
        await b.stats();

        // A is granted the only slot but has not committed yet. B's
        // transaction starts (taking its snapshot) and then waits for A's
        // row lock.
        holdCommit = true;
        const first = a.acquire(request());
        await commitReached;
        const second = b.acquire(request(500));
        await lockRequested;
        releaseCommit();

        const lease = await first;
        await expect(second).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
        await a.release(lease);
      } finally {
        await repeatableRead.end();
      }
    }, 30_000);

    it('does not return a slot that expired while waiting for the row lock', async () => {
      const tablePrefix = freshPrefix();
      const worker = createPostgresConcurrencyLimiter({
        db,
        name: 'shared',
        tablePrefix,
        maxConcurrent: 1,
        leaseTtlMs: 1_000,
        pollIntervalMs: 20,
      });
      await worker.release(await worker.acquire(request()));

      const blocker = await db.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" WHERE limiter = 'shared' FOR UPDATE`,
        );
        const pending = worker.acquire(request());
        const lockWaiters = async () =>
          (
            await db.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
               WHERE wait_event_type = 'Lock' AND query LIKE $1`,
              [`%"${tablePrefix}_limiters"%FOR UPDATE%`],
            )
          ).rows[0]?.n;
        await expect
          .poll(lockWaiters, { timeout: 10_000, interval: 20 })
          .toBe(1);
        // Hold the lock for longer than the lease TTL.
        await new Promise(resolve => setTimeout(resolve, 1_200));
        await blocker.query('COMMIT');

        const lease = await pending;
        expect(lease.ttlMs).toBeGreaterThan(500);
        const { rows } = await db.query<{ valid: boolean }>(
          `SELECT lease_expires_at > now() AS valid FROM "${tablePrefix}_entries" WHERE id = $1`,
          [lease.id],
        );
        expect(rows[0]?.valid).toBe(true);
        await expect(worker.acquire(request(200))).rejects.toBeInstanceOf(
          ConcurrencyTimeoutError,
        );
        await worker.release(lease);
      } finally {
        blocker.release(true);
      }
    }, 30_000);

    /** A full limiter with `count` requests that wait on one limiter object. */
    async function startWaiters(
      count: number,
      pool: PostgresPool,
      options: { pollIntervalMs?: number; queueEntryTtlMs?: number } = {},
      signal?: AbortSignal,
    ) {
      const tablePrefix = freshPrefix();
      const shared = { name: 'shared', tablePrefix, maxConcurrent: 1 };
      // The holder is another limiter object, so its release does not hand
      // the slot to the waiting requests directly.
      const other = createPostgresConcurrencyLimiter({ ...shared, db });
      const held = await other.acquire(request());
      const worker = createPostgresConcurrencyLimiter({
        ...shared,
        db: pool,
        pollIntervalMs: 20,
        ...options,
      });
      const granted: number[] = [];
      const results = Promise.allSettled(
        Array.from({ length: count }, async (_, i) => {
          const lease = await worker.acquire(request(undefined, signal));
          granted.push(i);
          await worker.release(lease);
        }),
      );
      await expect
        .poll(async () => (await other.stats()).queued, { timeout: 20_000 })
        .toBe(count);
      return {
        tablePrefix,
        worker,
        other,
        granted,
        results,
        free: () => other.release(held),
        rejections: async () =>
          (await results).flatMap(result =>
            result.status === 'rejected' ? [result.reason as unknown] : [],
          ),
      };
    }

    it('checks all waiting requests with one transaction per interval', async () => {
      let commits = 0;
      const { free, rejections } = await startWaiters(
        40,
        observed(db, sql => {
          if (sql === 'COMMIT') commits += 1;
        }),
        { pollIntervalMs: 100 },
      );
      const before = commits;
      await new Promise(resolve => setTimeout(resolve, 1_000));
      // The interval is at least 75 ms, so at most 14 checks fit in 1 s.
      expect(commits - before).toBeGreaterThan(0);
      expect(commits - before).toBeLessThanOrEqual(14);
      await free();
      expect(await rejections()).toEqual([]);
    }, 30_000);

    it('gives a released slot to a request of the same limiter without a check', async () => {
      const worker = createPostgresConcurrencyLimiter({
        db,
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 1,
        pollIntervalMs: 5_000,
      });
      const held = await worker.acquire(request());
      const pending = worker.acquire(request());
      await expect.poll(async () => (await worker.stats()).queued).toBe(1);
      const releasedAt = performance.now();
      await worker.release(held);
      const lease = await pending;
      expect(performance.now() - releasedAt).toBeLessThan(2_000);
      expect(lease.ttlMs).toBeGreaterThan(20_000);
      expect(lease.ttlMs).toBeLessThanOrEqual(30_000);
      await worker.release(lease);
    }, 30_000);

    it('keeps every waiting request when one check loses its connection', async () => {
      let failures = 0;
      let failNext = false;
      const { free, granted, rejections } = await startWaiters(
        20,
        observed(db, sql => {
          if (failNext && isCheck(sql)) {
            failNext = false;
            failures += 1;
            throw new Error('connection lost');
          }
        }),
      );
      failNext = true;
      await expect.poll(() => failures).toBe(1);
      await free();
      expect(await rejections()).toEqual([]);
      expect(granted).toHaveLength(20);
    }, 30_000);

    it('rejects every waiting request when two checks in a row fail', async () => {
      let isDown = false;
      const { tablePrefix, other, free, rejections } = await startWaiters(
        20,
        observed(db, sql => {
          if (isDown && isCheck(sql)) {
            throw new Error('database down');
          }
        }),
      );
      isDown = true;
      const errors = await rejections();
      expect(errors).toHaveLength(20);
      for (const error of errors) {
        expect(error).toMatchObject({ message: 'database down' });
      }
      await free();
      expect(await other.stats()).toMatchObject({ active: 0, queued: 0 });
      const { rows } = await db.query(
        `SELECT id FROM "${tablePrefix}_entries"`,
      );
      expect(rows).toEqual([]);
    }, 30_000);

    it('keeps checking when one check hangs', async () => {
      let hangNext = false;
      let endHang!: () => void;
      const hang = new Promise<void>(resolve => {
        endHang = resolve;
      });
      let hung = 0;
      const { free, granted, rejections } = await startWaiters(
        5,
        observed(db, sql => {
          if (hangNext && sql.startsWith('BEGIN')) {
            hangNext = false;
            hung += 1;
            return hang;
          }
        }),
        { queueEntryTtlMs: 1_500 },
      );
      hangNext = true;
      await expect.poll(() => hung).toBe(1);
      await free();
      try {
        await expect.poll(() => granted.length, { timeout: 5_000 }).toBe(5);
      } finally {
        endHang();
      }
      expect(await rejections()).toEqual([]);
    }, 30_000);

    it('ends the checks when all requests leave, and starts them again', async () => {
      let checks = 0;
      const controller = new AbortController();
      const { worker, other, free, rejections } = await startWaiters(
        200,
        observed(db, sql => {
          if (isCheck(sql)) checks += 1;
        }),
        {},
        controller.signal,
      );
      controller.abort(new Error('cancel'));
      const errors = await rejections();
      expect(errors).toHaveLength(200);
      expect(new Set(errors)).toEqual(new Set([controller.signal.reason]));
      expect(await other.stats()).toMatchObject({ active: 1, queued: 0 });
      const after = checks;
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(checks).toBe(after);

      const pending = worker.acquire(request());
      await expect.poll(async () => (await other.stats()).queued).toBe(1);
      await free();
      await worker.release(await pending);
    }, 30_000);

    it('finds a request that starts to wait while a check is in flight', async () => {
      let holdNext = false;
      let isHeld = false;
      let endHold!: () => void;
      const hold = new Promise<void>(resolve => {
        endHold = resolve;
      });
      const { tablePrefix, worker, other, free, rejections } =
        await startWaiters(
          1,
          observed(db, sql => {
            if (holdNext && sql === 'COMMIT') {
              holdNext = false;
              isHeld = true;
              return hold;
            }
          }),
        );
      // Hold a check that skipped the allocation, so it blocks no worker.
      const blocker = await db.connect();
      let late;
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        // A check that started before the lock may still hold it.
        await new Promise(resolve => setTimeout(resolve, 100));
        holdNext = true;
        await expect.poll(() => isHeld).toBe(true);
        await blocker.query('COMMIT');
        late = worker.acquire(request());
        await expect.poll(async () => (await other.stats()).queued).toBe(2);
      } finally {
        endHold();
        blocker.release();
      }
      await free();
      await worker.release(await late);
      expect(await rejections()).toEqual([]);
    }, 30_000);

    it('keeps a live queue entry for the whole TTL after a check', async () => {
      const { tablePrefix, free, rejections } = await startWaiters(3, db, {
        queueEntryTtlMs: 2_000,
      });
      let least = Infinity;
      for (let i = 0; i < 50; i += 1) {
        const { rows } = await db.query<{ left: number }>(
          `SELECT min(extract(epoch from (heartbeat_expires_at - now())) * 1000)::float8 AS left
           FROM "${tablePrefix}_entries" WHERE state = 'waiting'`,
        );
        least = Math.min(least, rows[0]?.left ?? 0);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      // Without the margin, entries would drop well below the TTL.
      expect(least).toBeGreaterThan(1_800);
      await free();
      expect(await rejections()).toEqual([]);
    }, 30_000);

    it('fails all waiting requests at the next check after replaced limits', async () => {
      const { tablePrefix, granted, free, rejections } = await startWaiters(
        10,
        db,
      );
      const current = createPostgresConcurrencyLimiter({
        db,
        name: 'shared',
        tablePrefix,
        maxConcurrent: 2,
        onConflict: 'replace',
      });
      await current.release(await current.acquire(request()));
      const errors = await rejections();
      // The new limit has one more slot, which the first request can get.
      expect(granted.length).toBeLessThanOrEqual(1);
      expect(errors).toHaveLength(10 - granted.length);
      for (const error of errors) {
        expect(error).toBeInstanceOf(ConcurrencyConfigError);
      }
      await free();
      expect(await current.stats()).toMatchObject({ active: 0, queued: 0 });
    }, 30_000);
  },
);
