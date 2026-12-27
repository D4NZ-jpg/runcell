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
import { ConcurrencyTimeoutError, type ConcurrencyRequest } from 'runcell';
import {
  createPostgresConcurrencyLimiter,
  type PostgresPool,
} from './index.js';

const pgUrl = process.env.RUNCELL_PG_TEST_URL;

let requestCounter = 0;
function request(timeoutMs?: number): ConcurrencyRequest<'default'> {
  requestCounter += 1;
  return {
    workload: undefined,
    runId: `run-${requestCounter}`,
    rootRunId: `run-${requestCounter}`,
    parentRunId: undefined,
    requestId: `req-${requestCounter}`,
    metadata: {},
    timeoutMs,
    signal: new AbortController().signal,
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
  },
);
