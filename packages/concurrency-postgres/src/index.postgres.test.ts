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
  ConcurrencyQueueFullError,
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

/**
 * A pool that takes one statement per query, as drivers that prepare every
 * statement do. Each statement is then a point where a test can stop.
 */
function oneByOne(pool: PostgresPool): PostgresPool {
  return observed(pool, sql => {
    if (sql.includes(';\n')) {
      throw Object.assign(new Error('cannot insert multiple commands'), {
        code: '42601',
      });
    }
  });
}

/** A pool whose answers wait for `afterQuery`. */
function answering(
  pool: PostgresPool,
  afterQuery: (sql: string) => Promise<void> | void,
): PostgresPool {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        async query(sql, params) {
          const result = await client.query(sql, params);
          await afterQuery(sql);
          return result;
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
          db: observed(oneByOne(repeatableRead), sql => {
            if (holdCommit && sql === 'COMMIT') {
              reachedCommit();
              return commitReleased;
            }
          }),
        });
        const b = createPostgresConcurrencyLimiter({
          ...options,
          db: observed(oneByOne(repeatableRead), sql => {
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

    it('sees the grants that were committed while it waited for the row lock', async () => {
      const { default: pg } = await import('pg');
      const repeatableRead = new pg.Pool({
        connectionString: pgUrl,
        max: 4,
        options: '-c default_transaction_isolation=repeatable\\ read',
      });
      const blocker = await db.connect();
      try {
        const tablePrefix = freshPrefix();
        const worker = createPostgresConcurrencyLimiter({
          db: repeatableRead,
          name: 'shared',
          tablePrefix,
          maxConcurrent: 1,
          pollIntervalMs: 20,
        });
        await worker.release(await worker.acquire(request()));
        // Another worker grants the only slot while this one waits.
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        const pending = Promise.allSettled([worker.acquire(request(500))]);
        await expect
          .poll(
            async () =>
              (
                await db.query(
                  `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
                   WHERE NOT l.granted AND a.query LIKE $1`,
                  [`%"${tablePrefix}_limiters"%`],
                )
              ).rows.length,
            { timeout: 10_000, interval: 20 },
          )
          .toBeGreaterThan(0);
        await blocker.query(
          `INSERT INTO "${tablePrefix}_entries" (id, limiter, workload, state, heartbeat_expires_at, lease_expires_at, request_id, run_id, root_run_id)
           VALUES ('other', 'shared', 'default', 'granted', now(), now() + interval '1 minute', 'r', 'r', 'r')`,
        );
        await blocker.query('COMMIT');
        expect(await pending).toMatchObject([
          { reason: expect.any(ConcurrencyTimeoutError) as unknown },
        ]);
      } finally {
        blocker.release(true);
        await repeatableRead.end();
      }
    }, 30_000);

    /** Counts the messages, and waits `delayMs` for each one. */
    function counting(pool: PostgresPool, delayMs = 0) {
      const messages: string[] = [];
      return {
        messages,
        pool: observed(pool, async sql => {
          messages.push(sql);
          if (delayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
          }
        }),
      };
    }

    const signal = () => new AbortController().signal;

    it('sends one message for each operation', async () => {
      const { messages, pool } = counting(db);
      const worker = createPostgresConcurrencyLimiter({
        db: pool,
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 2,
      });
      await worker.stats(); // Creates the tables.
      const count = async <T>(operation: Promise<T>) => {
        messages.length = 0;
        return [await operation, messages.length] as const;
      };
      const [lease, acquired] = await count(worker.acquire(request()));
      const [, renewed] = await count(
        worker.renew(lease, { signal: signal() }),
      );
      const [, released] = await count(worker.release(lease));
      expect([acquired, renewed, released]).toEqual([1, 1, 1]);
    }, 30_000);

    it.each([1, 2])(
      'loses no slot when more runs than connections use a slow database, pool of %i',
      async max => {
        const { default: pg } = await import('pg');
        // This is about the wait for a connection, not for the disk.
        const small = new pg.Pool({
          connectionString: pgUrl,
          max,
          options: '-c synchronous_commit=off',
        });
        try {
          const worker = createPostgresConcurrencyLimiter({
            db: counting(small, 20).pool,
            name: 'shared',
            tablePrefix: freshPrefix(),
            maxConcurrent: 1_000,
            leaseTtlMs: 8_000,
          });
          const run = async () => {
            let lease = await worker.acquire(request());
            // Longer than the TTL, so every slot needs its renewals.
            const end = performance.now() + 10_000;
            while (performance.now() < end) {
              await new Promise(resolve =>
                setTimeout(resolve, lease.ttlMs / 2),
              );
              const next = await worker.renew(lease, { signal: signal() });
              if (!next) throw new Error('slot lost');
              lease = next;
            }
            await worker.release(lease);
          };
          await Promise.all(Array.from({ length: 100 }, run));
          expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
        } finally {
          await small.end();
        }
      },
      60_000,
    );

    it('finds the slot of a request whose answer was lost after the commit', async () => {
      let loseNext = false;
      const worker = createPostgresConcurrencyLimiter({
        db: answering(db, sql => {
          if (loseNext && sql.includes('INSERT INTO')) {
            loseNext = false;
            throw new Error('connection lost');
          }
        }),
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 3,
      });
      await worker.stats();
      loseNext = true;
      const leases = await Promise.all(
        [1, 2, 3].map(() => worker.acquire(request())),
      );
      expect(loseNext).toBe(false);
      expect(await worker.stats()).toMatchObject({ active: 3, queued: 0 });
      loseNext = true;
      await Promise.all(leases.map(lease => worker.release(lease)));
      expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
    }, 30_000);

    it('fails only the request with a value that PostgreSQL refuses', async () => {
      const worker = createPostgresConcurrencyLimiter({
        db,
        name: `it's a "name" \\ \u{1f680}; --`,
        tablePrefix: freshPrefix(),
        maxConcurrent: 10,
      });
      const results = await Promise.allSettled([
        worker.acquire(request()),
        worker.acquire({ ...request(), runId: 'a\u0000b' }),
        worker.acquire({ ...request(), runId: `'); DROP TABLE x; --\\` }),
      ]);
      expect(results.map(({ status }) => status)).toEqual([
        'fulfilled',
        'rejected',
        'fulfilled',
      ]);
      expect(await worker.stats()).toMatchObject({ active: 2, queued: 0 });
    }, 30_000);

    it('reports a full queue to the newest of several requests', async () => {
      const worker = createPostgresConcurrencyLimiter({
        db,
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 2,
        maxQueued: 3,
      });
      await worker.stats();
      const order: number[] = [];
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, async (_, i) => {
          const lease = await worker.acquire(request());
          order.push(i);
          await worker.release(lease);
        }),
      );
      expect(results.map(({ status }) => status)).toEqual([
        ...Array<string>(5).fill('fulfilled'),
        ...Array<string>(3).fill('rejected'),
      ]);
      expect(results[7]).toMatchObject({
        reason: expect.any(ConcurrencyQueueFullError) as unknown,
      });
      expect(order).toEqual([0, 1, 2, 3, 4]);
    }, 30_000);

    it('does not report a slot as lost while another transaction holds its row', async () => {
      const tablePrefix = freshPrefix();
      const worker = createPostgresConcurrencyLimiter({
        db,
        name: 'shared',
        tablePrefix,
        maxConcurrent: 1,
      });
      const lease = await worker.acquire(request());
      const blocker = await db.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT id FROM "${tablePrefix}_entries" FOR UPDATE`,
        );
        await expect(worker.renew(lease, { signal: signal() })).rejects.toThrow(
          /in use by another transaction/,
        );
        await blocker.query('COMMIT');
      } finally {
        blocker.release(true);
      }
      expect(await worker.renew(lease, { signal: signal() })).toMatchObject({
        id: lease.id,
      });
      await worker.release(lease);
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
      options: {
        pollIntervalMs?: number;
        queueEntryTtlMs?: number;
        leaseTtlMs?: number;
      } = {},
      signal?: AbortSignal | ((i: number) => AbortSignal),
      timeoutMs?: number,
    ) {
      const tablePrefix = freshPrefix();
      const shared = { name: 'shared', tablePrefix, maxConcurrent: 1 };
      // The holder is another limiter object, so its release does not hand
      // the slot to the waiting requests directly.
      const { leaseTtlMs } = options;
      const other = createPostgresConcurrencyLimiter({
        ...shared,
        db,
        ...(leaseTtlMs ? { leaseTtlMs } : {}),
      });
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
          const lease = await worker.acquire(
            request(
              timeoutMs,
              typeof signal === 'function' ? signal(i) : signal,
            ),
          );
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

    /**
     * A pool on which the next message that matches gets no answer until
     * `end`, as on a connection that a firewall dropped. The database never
     * sees the message.
     */
    function silent(pool: PostgresPool, matches: (sql: string) => boolean) {
      let isArmed = false;
      let hung = 0;
      let end!: (error: Error) => void;
      const ended = new Promise<never>((_, reject) => {
        end = reject;
      });
      ended.catch(() => undefined);
      return {
        pool: observed(pool, sql => {
          if (isArmed && matches(sql)) {
            isArmed = false;
            hung += 1;
            return ended;
          }
        }),
        hangNext: () => {
          isArmed = true;
        },
        hung: () => hung,
        end: () => {
          end(new Error('connection lost'));
        },
      };
    }

    const isRenewal = (sql: string) => sql.includes('renewed AS');
    const isAcquire = (sql: string) => sql.includes('jsonb_array_elements(');

    it('keeps every slot when the connection of their renewals hangs', async () => {
      const hang = silent(db, isRenewal);
      const worker = createPostgresConcurrencyLimiter({
        db: hang.pool,
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 50,
        leaseTtlMs: 3_000,
      });
      const leases = await Promise.all(
        Array.from({ length: 50 }, () => worker.acquire(request())),
      );
      hang.hangNext();
      try {
        const renewed = await Promise.race([
          Promise.all(
            leases.map(lease => worker.renew(lease, { signal: signal() })),
          ),
          new Promise(resolve => setTimeout(resolve, 2_500, 'no answer')),
        ]);
        expect(hang.hung()).toBe(1);
        expect(renewed).toHaveLength(50);
        expect(renewed).not.toContain(undefined);
        expect(await worker.stats()).toMatchObject({ active: 50 });
      } finally {
        hang.end();
      }
    }, 30_000);

    it('renews over a pool of one connection after its connection breaks', async () => {
      const { default: pg } = await import('pg');
      const single = new pg.Pool({ connectionString: pgUrl, max: 1 });
      const hang = silent(single, isRenewal);
      try {
        const worker = createPostgresConcurrencyLimiter({
          db: hang.pool,
          name: 'shared',
          tablePrefix: freshPrefix(),
          maxConcurrent: 5,
          leaseTtlMs: 3_000,
        });
        const leases = await Promise.all(
          Array.from({ length: 5 }, () => worker.acquire(request())),
        );
        hang.hangNext();
        const renewed = Promise.all(
          leases.map(lease => worker.renew(lease, { signal: signal() })),
        );
        await expect.poll(hang.hung).toBe(1);
        // The second attempt waits for the only connection.
        await new Promise(resolve => setTimeout(resolve, 1_300));
        hang.end();
        expect(await renewed).not.toContain(undefined);
      } finally {
        hang.end();
        await single.end();
      }
    }, 30_000);

    it('takes and returns slots while the connection of the first message hangs', async () => {
      const hang = silent(
        db,
        sql => isAcquire(sql) || sql.includes("state = 'granted'"),
      );
      const worker = createPostgresConcurrencyLimiter({
        db: hang.pool,
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 20,
        leaseTtlMs: 1_500,
      });
      await worker.stats();
      const within = <T>(work: Promise<T>) =>
        Promise.race([
          work,
          new Promise<'no answer'>(resolve =>
            setTimeout(resolve, 1_400, 'no answer'),
          ),
        ]);
      try {
        hang.hangNext();
        const leases = await within(
          Promise.all(
            Array.from({ length: 20 }, () => worker.acquire(request())),
          ),
        );
        expect(hang.hung()).toBe(1);
        if (leases === 'no answer') throw new Error(leases);
        hang.hangNext();
        const released = await within(
          Promise.all(leases.map(lease => worker.release(lease))),
        );
        expect(hang.hung()).toBe(2);
        expect(released).toHaveLength(20);
        expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
      } finally {
        hang.end();
      }
    }, 30_000);

    it('starts while another worker is in the middle of a transaction', async () => {
      const options = { db, name: 'shared', tablePrefix: freshPrefix() };
      const running = createPostgresConcurrencyLimiter({
        ...options,
        maxConcurrent: 2,
      });
      const held = await running.acquire(request());
      const blocker = await db.connect();
      try {
        // Any open transaction that wrote to the table.
        await blocker.query('BEGIN');
        await blocker.query(
          `UPDATE "${options.tablePrefix}_entries" SET state = state WHERE false`,
        );
        // Creating the index again would wait for that transaction, and the
        // renewals of all workers would wait behind it.
        const started = createPostgresConcurrencyLimiter({
          ...options,
          maxConcurrent: 2,
        });
        const within = <T>(work: Promise<T>) =>
          Promise.race([
            work,
            new Promise<'blocked'>(resolve =>
              setTimeout(resolve, 1_000, 'blocked'),
            ),
          ]);
        const next = started.acquire(request());
        expect(await within(next)).not.toBe('blocked');
        expect(
          await within(running.renew(held, { signal: signal() })),
        ).not.toBe('blocked');
        await blocker.query('COMMIT');
        await started.release(await next);
        await running.release(held);
      } finally {
        blocker.release(true);
      }
    }, 30_000);

    it('creates the index when only another or an unusable one exists', async () => {
      const tablePrefix = freshPrefix();
      const options = { db, name: 'shared', tablePrefix, maxConcurrent: 1 };
      const use = async () => {
        const worker = createPostgresConcurrencyLimiter(options);
        await worker.release(await worker.acquire(request()));
      };
      const index = `${tablePrefix}_entries_limiter_state_seq`;
      const indexes = async () =>
        (
          await db.query<{ indexname: string }>(
            'SELECT indexname FROM pg_indexes WHERE tablename = $1',
            [`${tablePrefix}_entries`],
          )
        ).rows.map(row => row.indexname);
      await use();
      await db.query(`DROP INDEX "${index}"`);
      await db.query(
        `CREATE INDEX "${tablePrefix}_own" ON "${tablePrefix}_entries" (request_id)`,
      );
      await use();
      expect(await indexes()).toContain(index);
    });

    it('finds its index when another schema has one with the same name', async () => {
      const { default: pg } = await import('pg');
      const tablePrefix = freshPrefix();
      const [first, second] = [`${tablePrefix}_a`, `${tablePrefix}_b`];
      await db.query(`CREATE SCHEMA "${first}"; CREATE SCHEMA "${second}"`);
      const pool = new pg.Pool({
        connectionString: pgUrl,
        max: 2,
        options: `-c search_path=${first},${second}`,
      });
      const sent: string[] = [];
      const create = (prefix: string) =>
        createPostgresConcurrencyLimiter({
          db: observed(pool, sql => {
            sent.push(sql);
          }),
          name: 'shared',
          tablePrefix: prefix,
          maxConcurrent: 1,
        });
      try {
        await create(`${second}.${tablePrefix}`).stats();
        expect(sent.join()).toContain('CREATE INDEX');
        await db.query(
          `CREATE TABLE "${first}".other (n int);
           CREATE INDEX "${tablePrefix}_entries_limiter_state_seq" ON "${first}".other (n)`,
        );
        sent.length = 0;
        await create(tablePrefix).stats();
        expect(sent.join()).not.toContain('CREATE INDEX');
      } finally {
        await pool.end();
        await db.query(
          `DROP SCHEMA "${first}" CASCADE; DROP SCHEMA "${second}" CASCADE`,
        );
      }
    });

    it.each([
      ['is the only one', false],
      ['follows one that never answers', true],
    ])(
      'returns a slot that a late renewal extended after its release gave up, when it %s',
      async (_, hangsFirst) => {
        const tablePrefix = freshPrefix();
        let arrive!: () => void;
        const late = new Promise<void>(resolve => {
          arrive = resolve;
        });
        let answer!: () => void;
        const never = new Promise<void>(resolve => {
          answer = resolve;
        });
        let isLate = false;
        let renewals = 0;
        const delay = (sql: string) => {
          if (!isLate || !isRenewal(sql)) return;
          renewals += 1;
          return hangsFirst && renewals === 1 ? never : late;
        };
        const worker = createPostgresConcurrencyLimiter({
          db: observed(db, delay),
          name: 'shared',
          tablePrefix,
          maxConcurrent: 1,
          leaseTtlMs: 1_500,
          queueEntryTtlMs: 1_000,
        });
        const blocker = await db.connect();
        try {
          const held = await worker.acquire(request());
          isLate = true;
          const renewed = worker
            .renew(held, { signal: signal() })
            .catch(() => undefined);
          await blocker.query('BEGIN');
          await blocker.query(
            `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
          );
          // Both are on their way before the release.
          await expect.poll(() => renewals).toBe(hangsFirst ? 2 : 1);
          const released = worker.release(held).catch(() => undefined);
          // Shortly before the end of the lease.
          await new Promise(resolve =>
            setTimeout(resolve, hangsFirst ? 900 : 1_300),
          );
          arrive();
          await renewed;
          await released;
          const lateLease = await db.query(
            `SELECT id FROM "${tablePrefix}_entries" WHERE lease_expires_at > clock_timestamp()`,
          );
          expect(lateLease.rows).toHaveLength(1);
          await blocker.query('COMMIT');
          const start = performance.now();
          await worker.release(await worker.acquire(request()));
          // Much sooner than the end of the extended lease.
          expect(performance.now() - start).toBeLessThan(500);
        } finally {
          arrive();
          answer();
          blocker.release(true);
        }
      },
      30_000,
    );

    it('stops asking for a row lock that nobody needs any more', async () => {
      const tablePrefix = freshPrefix();
      let messages = 0;
      const worker = createPostgresConcurrencyLimiter({
        db: observed(db, () => {
          messages += 1;
        }),
        name: 'shared',
        tablePrefix,
        maxConcurrent: 2,
        leaseTtlMs: 600,
        queueEntryTtlMs: 600,
      });
      const held = await worker.acquire(request());
      const blocker = await db.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        const leaves = new AbortController();
        const left = worker.acquire(request(undefined, leaves.signal));
        const released = worker.release(held);
        const results = Promise.allSettled([left, released]);
        await new Promise(resolve => setTimeout(resolve, 150));
        leaves.abort(new Error('left'));
        await results;
        await new Promise(resolve => setTimeout(resolve, 1_000));
        const before = messages;
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(messages).toBe(before);
        await blocker.query('COMMIT');
        // The slot expired, so nothing is lost.
        await worker.release(await worker.acquire(request(2_000)));
        expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
      } finally {
        blocker.release(true);
      }
    }, 30_000);

    it('keeps a shorter lock timeout of the application', async () => {
      const { default: pg } = await import('pg');
      const impatient = new pg.Pool({
        connectionString: pgUrl,
        max: 2,
        options: '-c lock_timeout=50ms',
      });
      const tablePrefix = freshPrefix();
      const options = { name: 'shared', tablePrefix, maxConcurrent: 1 };
      const worker = createPostgresConcurrencyLimiter({
        ...options,
        db: impatient,
      });
      await worker.release(await worker.acquire(request()));
      const blocker = await db.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        const start = performance.now();
        await expect(worker.acquire(request())).rejects.toMatchObject({
          code: '55P03',
        });
        // Two attempts and the pause between them, and its cancellation.
        expect(performance.now() - start).toBeLessThan(2_300);
      } finally {
        blocker.release(true);
        await impatient.end();
      }
    }, 30_000);

    it('works when the connection of the very first message hangs', async () => {
      const hang = silent(db, () => true);
      hang.hangNext();
      const worker = createPostgresConcurrencyLimiter({
        db: hang.pool,
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 1,
        leaseTtlMs: 1_500,
      });
      try {
        const lease = await Promise.race([
          worker.acquire(request()),
          new Promise<undefined>(resolve =>
            setTimeout(resolve, 3_000, undefined),
          ),
        ]);
        expect(lease).toBeDefined();
        if (lease) await worker.release(lease);
      } finally {
        hang.end();
      }
    }, 30_000);

    it('ends a new request at its cancellation or wait limit when no connection answers', async () => {
      let isDown = false;
      let end!: () => void;
      const ended = new Promise<void>(resolve => {
        end = resolve;
      });
      const worker = createPostgresConcurrencyLimiter({
        db: observed(db, () => (isDown ? ended : undefined)),
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 1,
        leaseTtlMs: 1_500,
      });
      await worker.stats();
      isDown = true;
      const controller = new AbortController();
      const results = Promise.allSettled([
        worker.acquire(request(undefined, controller.signal)),
        worker.acquire(request(200)),
      ]);
      const reason = new Error('cancel');
      setTimeout(() => {
        controller.abort(reason);
      }, 100);
      const first = await Promise.race([
        results,
        new Promise(resolve => setTimeout(resolve, 3_000, 'no end')),
      ]);
      isDown = false;
      end();
      expect(first).toMatchObject([
        { reason },
        { reason: expect.any(ConcurrencyTimeoutError) as unknown },
      ]);
      // The messages that arrive now leave nothing behind.
      await expect
        .poll(() => worker.stats())
        .toMatchObject({ active: 0, queued: 0 });
    }, 30_000);

    it('leaves no slot without an owner when a message arrives after its request ended', async () => {
      const tablePrefix = freshPrefix();
      let isLate = false;
      let deliver!: () => void;
      const delivered = new Promise<void>(resolve => {
        deliver = resolve;
      });
      const worker = createPostgresConcurrencyLimiter({
        db: observed(db, sql => {
          if (isLate && isAcquire(sql)) {
            isLate = false;
            return delivered;
          }
        }),
        name: 'shared',
        tablePrefix,
        maxConcurrent: 2,
        leaseTtlMs: 1_500,
        queueEntryTtlMs: 20_000,
      });
      await worker.stats();
      isLate = true;
      // The second message takes the slots, and the first one comes later.
      const controller = new AbortController();
      const kept = worker.acquire(request());
      const cancelled = worker.acquire(request(undefined, controller.signal));
      const lease = await kept;
      await cancelled;
      await worker.release(lease);
      await worker.release(await cancelled);
      deliver();
      await expect
        .poll(
          async () =>
            (await db.query(`SELECT id FROM "${tablePrefix}_entries"`)).rows
              .length,
          { interval: 5, timeout: 400 },
        )
        .toBe(0);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
    }, 30_000);

    it('reports a timeout when the answer of the check that ended the wait is lost', async () => {
      let isLost = false;
      const losing: PostgresPool = {
        async connect() {
          const client = await db.connect();
          return {
            async query(sql, params) {
              const result = await client.query(sql, params as unknown[]);
              if (isLost || !isCheck(sql)) return result;
              const last = (result as unknown as { rows: unknown[] }[]).at(-2);
              // The check that removes the expired queue entry.
              if (isExpired(last?.rows[0])) {
                isLost = true;
                throw new Error('connection lost');
              }
              return result;
            },
            release: error => {
              client.release(error);
            },
          };
        },
      };
      const isExpired = (row: unknown) =>
        (row as { state?: string } | undefined)?.state === 'expired';
      const { free, rejections } = await startWaiters(
        1,
        losing,
        {},
        undefined,
        1_000,
      );
      expect(await rejections()).toEqual([
        expect.any(ConcurrencyTimeoutError) as unknown,
      ]);
      expect(isLost).toBe(true);
      await free();
    }, 30_000);

    it('returns the slots that the database grants after the query timeout', async () => {
      const { default: pg } = await import('pg');
      const impatient = new pg.Pool({
        connectionString: pgUrl,
        max: 10,
        query_timeout: 500,
      });
      impatient.on('error', () => undefined);
      const blocker = await db.connect();
      try {
        const tablePrefix = freshPrefix();
        const shared = { name: 'shared', tablePrefix, maxConcurrent: 3 };
        // Writes with a patient pool, so a slow disk is no timeout.
        const other = createPostgresConcurrencyLimiter({ ...shared, db });
        await other.release(await other.acquire(request()));
        const worker = createPostgresConcurrencyLimiter({
          ...shared,
          db: impatient,
        });
        await worker.stats();
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        const results = await Promise.allSettled(
          [1, 2, 3].map(() => worker.acquire(request())),
        );
        expect(results.map(({ status }) => status)).toEqual(
          Array(3).fill('rejected'),
        );
        await blocker.query('COMMIT');
        await new Promise(resolve => setTimeout(resolve, 500));
        const { rows } = await db.query(
          `SELECT id, state FROM "${tablePrefix}_entries"`,
        );
        expect(rows).toEqual([]);
      } finally {
        blocker.release(true);
        await impatient.end();
      }
    }, 30_000);

    it('still sends one message per operation after a timeout in the first one', async () => {
      const { default: pg } = await import('pg');
      const impatient = new pg.Pool({
        connectionString: pgUrl,
        max: 2,
        query_timeout: 1_500,
      });
      impatient.on('error', () => undefined);
      const { messages, pool } = counting(impatient);
      const tablePrefix = freshPrefix();
      const blocker = await db.connect();
      try {
        // Another worker creates the tables, and is slow.
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT pg_advisory_xact_lock(hashtext('runcell-concurrency-schema:${tablePrefix}'))`,
        );
        const worker = createPostgresConcurrencyLimiter({
          db: pool,
          name: 'shared',
          tablePrefix,
          maxConcurrent: 1,
        });
        const pending = worker.acquire(request());
        await new Promise(resolve => setTimeout(resolve, 2_000));
        await blocker.query('COMMIT');
        const lease = await pending;
        messages.length = 0;
        await worker.release(lease);
        expect(messages).toHaveLength(1);
      } finally {
        blocker.release(true);
        await impatient.end();
      }
    }, 30_000);

    it.each([
      // A timeout of the driver has no code and says nothing about the pool.
      { failures: 1, isTogether: true },
      { failures: Infinity, isTogether: false },
    ])(
      'joins statements: $isTogether, when $failures joined messages fail without a code',
      async ({ failures, isTogether }) => {
        let left = failures;
        const { messages, pool } = counting(
          observed(db, sql => {
            if (sql.includes(';\n') && left > 0) {
              left -= 1;
              throw new Error('no answer');
            }
          }),
        );
        const worker = createPostgresConcurrencyLimiter({
          db: pool,
          name: 'shared',
          tablePrefix: freshPrefix(),
          maxConcurrent: 1,
        });
        const lease = await worker.acquire(request());
        messages.length = 0;
        await worker.release(lease);
        expect(messages.length === 1).toBe(isTogether);
      },
      30_000,
    );

    it('survives a database that refuses connections for a moment', async () => {
      let downUntil = 0;
      const worker = createPostgresConcurrencyLimiter({
        db: observed(db, () => {
          if (performance.now() < downUntil) {
            throw Object.assign(new Error('starting up'), { code: '57P03' });
          }
        }),
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 3,
      });
      await worker.stats();
      downUntil = performance.now() + 200;
      const leases = await Promise.all(
        [1, 2, 3].map(() => worker.acquire(request())),
      );
      await Promise.all(leases.map(lease => worker.release(lease)));
      expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
    }, 30_000);

    it.each(['acquire', 'renew', 'release'] as const)(
      'completes %s when the server ends its connection',
      async operation => {
        const { default: pg } = await import('pg');
        const tablePrefix = freshPrefix();
        const pool = new pg.Pool({
          connectionString: pgUrl,
          max: 3,
          application_name: tablePrefix,
        });
        pool.on('error', () => undefined);
        const uncaught: unknown[] = [];
        const onUncaught = (error: unknown) => uncaught.push(error);
        process.on('uncaughtException', onUncaught);
        const blocker = await db.connect();
        try {
          const worker = createPostgresConcurrencyLimiter({
            db: pool,
            name: 'shared',
            tablePrefix,
            maxConcurrent: 2,
          });
          const lease = await worker.acquire(request());
          await blocker.query('BEGIN');
          await blocker.query(`LOCK TABLE "${tablePrefix}_entries"`);
          const work =
            operation === 'acquire'
              ? worker.acquire(request())
              : operation === 'renew'
                ? worker.renew(lease, { signal: signal() })
                : worker.release(lease);
          const settled = Promise.allSettled([work]);
          await expect
            .poll(
              async () =>
                (
                  await db.query(
                    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                     WHERE application_name = $1 AND wait_event_type = 'Lock'`,
                    [tablePrefix],
                  )
                ).rows.length,
              { interval: 20 },
            )
            .toBe(1);
          await blocker.query('COMMIT');
          expect(await settled).toMatchObject([{ status: 'fulfilled' }]);
          expect(await worker.stats()).toMatchObject({
            active: { acquire: 2, renew: 1, release: 0 }[operation],
          });
          // The error event can come after the answer.
          await new Promise(resolve => setTimeout(resolve, 100));
          expect(uncaught).toEqual([]);
        } finally {
          process.off('uncaughtException', onUncaught);
          blocker.release(true);
          await pool.end();
        }
      },
      30_000,
    );

    it('leaves no error listener on the clients', async () => {
      const { default: pg } = await import('pg');
      const pool = new pg.Pool({ connectionString: pgUrl, max: 1 });
      const warnings: Error[] = [];
      const onWarning = (warning: Error) => warnings.push(warning);
      process.on('warning', onWarning);
      try {
        const worker = createPostgresConcurrencyLimiter({
          db: pool,
          name: 'shared',
          tablePrefix: freshPrefix(),
          maxConcurrent: 1,
        });
        const listeners = async () => {
          const client = await pool.connect();
          const count = client.listenerCount('error');
          client.release();
          return count;
        };
        const before = await listeners();
        for (let i = 0; i < 1_000; i += 1) await worker.stats();
        expect(await listeners()).toBe(before);
        expect(warnings).toEqual([]);
      } finally {
        process.off('warning', onWarning);
        await pool.end();
      }
    }, 30_000);

    describe('on a client that the application left in a transaction', () => {
      const LEFT_OPEN_MS = 2_000;

      /** A pool of one client whose transaction began `LEFT_OPEN_MS` ago. */
      async function withOpenTransaction(
        test: (
          pool: PostgresPool,
          leaveOpen: () => Promise<void>,
        ) => Promise<void>,
      ) {
        const { default: pg } = await import('pg');
        const single = new pg.Pool({ connectionString: pgUrl, max: 1 });
        try {
          await test(single, async () => {
            const client = await single.connect();
            await client.query('BEGIN');
            await client.query('SELECT 1');
            client.release();
            await new Promise(resolve => setTimeout(resolve, LEFT_OPEN_MS));
          });
        } finally {
          await single.end();
        }
      }

      const realLeft = async (tablePrefix: string, id: string) =>
        Number(
          (
            await db.query<{ ms: number }>(
              `SELECT (extract(epoch from (lease_expires_at - clock_timestamp())) * 1000)::float8 AS ms
               FROM "${tablePrefix}_entries" WHERE id = $1`,
              [id],
            )
          ).rows[0]?.ms,
        );

      it('never reports a lease that is longer than the real one', async () => {
        await withOpenTransaction(async (pool, leaveOpen) => {
          const tablePrefix = freshPrefix();
          const worker = createPostgresConcurrencyLimiter({
            db: pool,
            name: 'shared',
            tablePrefix,
            maxConcurrent: 1,
          });
          await worker.stats();
          await leaveOpen();
          const lease = await worker.acquire(request());
          const acquiredAt = performance.now();
          const acquired = await realLeft(tablePrefix, lease.id);
          expect(lease.ttlMs - (performance.now() - acquiredAt)).toBeLessThan(
            acquired + 50,
          );

          await leaveOpen();
          const next = await worker.renew(lease, { signal: signal() });
          const renewedAt = performance.now();
          const renewed = await realLeft(tablePrefix, lease.id);
          expect(
            (next?.ttlMs ?? 0) - (performance.now() - renewedAt),
          ).toBeLessThan(renewed + 50);

          // The queued path: a check finds the slot.
          const other = createPostgresConcurrencyLimiter({
            db,
            name: 'shared',
            tablePrefix,
            maxConcurrent: 1,
          });
          const waiting = createPostgresConcurrencyLimiter({
            db: pool,
            name: 'shared',
            tablePrefix,
            maxConcurrent: 1,
            pollIntervalMs: 3_000,
          });
          await waiting.stats();
          const pending = waiting.acquire(request());
          await expect.poll(async () => (await other.stats()).queued).toBe(1);
          const open = leaveOpen();
          await other.release(lease);
          await open;
          const queued = await pending;
          const queuedAt = performance.now();
          const left = await realLeft(tablePrefix, queued.id);
          expect(queued.ttlMs - (performance.now() - queuedAt)).toBeLessThan(
            left + 50,
          );
          await waiting.release(queued);
        });
      }, 30_000);

      it('gives a request its whole wait limit and queue entry TTL', async () => {
        await withOpenTransaction(async (pool, leaveOpen) => {
          const tablePrefix = freshPrefix();
          const shared = { name: 'shared', tablePrefix, maxConcurrent: 1 };
          const other = createPostgresConcurrencyLimiter({ ...shared, db });
          const held = await other.acquire(request());
          const worker = createPostgresConcurrencyLimiter({
            ...shared,
            db: pool,
            pollIntervalMs: 20,
          });
          await worker.stats();
          await leaveOpen();
          const pending = worker.acquire(request(1_500));
          const settled = Promise.allSettled([pending]);
          await new Promise(resolve => setTimeout(resolve, 500));
          await other.release(held);
          expect(await settled).toMatchObject([{ status: 'fulfilled' }]);
          await worker.release(await pending);
        });
      }, 30_000);
    });

    it('accepts ids with half of a surrogate pair', async () => {
      const worker = createPostgresConcurrencyLimiter({
        db,
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 1,
      });
      const lease = await worker.acquire({ ...request(), runId: 'a\ud800b' });
      const id = `${lease.id}\udc00`;
      expect(
        await worker.renew({ ...lease, id }, { signal: signal() }),
      ).toBeUndefined();
      await worker.release({ ...lease, id });
      await worker.release(lease);
      expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
    }, 30_000);

    it('checks all waiting requests with one transaction per interval', async () => {
      let commits = 0;
      const { free, rejections } = await startWaiters(
        40,
        observed(db, sql => {
          if (sql.endsWith('COMMIT')) commits += 1;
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

    /** A pool on which the next `count` checks get no answer until `end`. */
    function hanging() {
      let count = 0;
      let hung = 0;
      let end!: (error?: Error) => void;
      const ended = new Promise<Error | undefined>(resolve => {
        end = resolve;
      });
      const pool = observed(db, async sql => {
        if (count > 0 && sql.startsWith('BEGIN')) {
          count -= 1;
          hung += 1;
          const error = await ended;
          if (error) throw error;
        }
      });
      return {
        pool,
        end,
        hung: () => hung,
        hangNext: (next: number) => {
          count = next;
        },
      };
    }

    it('gives a slot to the last waiting request while one check hangs', async () => {
      const hang = hanging();
      const leave = new AbortController();
      const stay = new AbortController();
      const { free, granted, results } = await startWaiters(
        5,
        hang.pool,
        { queueEntryTtlMs: 1_500 },
        i => (i === 4 ? stay : leave).signal,
      );
      hang.hangNext(1);
      await expect.poll(hang.hung).toBe(1);
      try {
        leave.abort(new Error('cancel'));
        await free();
        await expect.poll(() => granted, { timeout: 5_000 }).toEqual([4]);
      } finally {
        hang.end();
        stay.abort(new Error('cancel'));
        await results;
      }
    }, 30_000);

    it('ends the wait of every request when all checks hang', async () => {
      const hang = hanging();
      const controller = new AbortController();
      const { free, results, rejections } = await startWaiters(
        3,
        hang.pool,
        { queueEntryTtlMs: 600 },
        i => (i === 0 ? controller.signal : new AbortController().signal),
        1_000,
      );
      hang.hangNext(Infinity);
      await expect.poll(hang.hung, { timeout: 5_000 }).toBeGreaterThan(0);
      const reason = new Error('cancel');
      controller.abort(reason);
      try {
        const errors = await Promise.race([
          rejections(),
          new Promise<unknown[]>(resolve => setTimeout(resolve, 5_000, [])),
        ]);
        expect(errors).toHaveLength(3);
        expect(errors[0]).toBe(reason);
        expect(errors[1]).toBeInstanceOf(ConcurrencyTimeoutError);
        expect(errors[2]).toBeInstanceOf(ConcurrencyTimeoutError);
      } finally {
        hang.hangNext(0);
        hang.end();
        await results;
      }
      await free();
    }, 30_000);

    it('renews over its only connection while another worker holds the row lock', async () => {
      const { default: pg } = await import('pg');
      const single = new pg.Pool({ connectionString: pgUrl, max: 1 });
      const blocker = await db.connect();
      try {
        const tablePrefix = freshPrefix();
        const worker = createPostgresConcurrencyLimiter({
          db: single,
          name: 'shared',
          tablePrefix,
          maxConcurrent: 2,
          leaseTtlMs: 1_500,
        });
        const held = await worker.acquire(request());
        // A worker of an older version that stops inside its transaction.
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        const next = worker.acquire(request());
        await new Promise(resolve => setTimeout(resolve, 50));
        const start = performance.now();
        for (let i = 0; i < 4; i += 1) {
          expect(await worker.renew(held, { signal: signal() })).toBeDefined();
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        // Longer than two attempts, so the request did not fail either.
        expect(performance.now() - start).toBeGreaterThan(1_900);
        await blocker.query('COMMIT');
        await worker.release(await next);
        await worker.release(held);
        expect(await worker.stats()).toMatchObject({ active: 0, queued: 0 });
      } finally {
        blocker.release(true);
        await single.end();
      }
    }, 30_000);

    it('leaves connections for other queries when requests time out behind a held row lock', async () => {
      const { default: pg } = await import('pg');
      const shared = new pg.Pool({ connectionString: pgUrl, max: 10 });
      const blocker = await db.connect();
      try {
        const { tablePrefix, other, free, rejections } = await startWaiters(
          15,
          shared,
          { queueEntryTtlMs: 1_500 },
          undefined,
          2_000,
        );
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        const errors = await rejections();
        expect(errors).toHaveLength(15);
        for (const error of errors) {
          expect(error).toBeInstanceOf(ConcurrencyTimeoutError);
        }
        const answer = await Promise.race([
          shared
            .query<{ n: number }>('SELECT 1 AS n')
            .then(result => result.rows),
          new Promise(resolve => setTimeout(resolve, 2_000, 'no connection')),
        ]);
        await blocker.query('COMMIT');
        expect(answer).toEqual([{ n: 1 }]);
        await free();
        await other.release(await other.acquire(request(5_000)));
        expect(await other.stats()).toMatchObject({ active: 0, queued: 0 });
      } finally {
        blocker.release(true);
        await shared.end();
      }
    }, 30_000);

    it.each(['free', 'taken'])(
      'ignores a request that timed out behind a held row lock when the slot is %s',
      async slot => {
        const tablePrefix = freshPrefix();
        const worker = createPostgresConcurrencyLimiter({
          db,
          name: 'shared',
          tablePrefix,
          maxConcurrent: 1,
          maxQueued: 1,
          pollIntervalMs: 20,
          queueEntryTtlMs: 1_500,
        });
        const held = await worker.acquire(request());
        const left = Promise.allSettled([worker.acquire(request(1_000))]);
        await expect.poll(async () => (await worker.stats()).queued).toBe(1);
        const blocker = await db.connect();
        try {
          await blocker.query('BEGIN');
          await blocker.query(
            `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
          );
          // This transaction starts before the first request times out, so its
          // `now()` is earlier than that request's deadline.
          const next = worker.acquire(request());
          const settled = Promise.allSettled([next]);
          expect(await left).toMatchObject([
            { reason: expect.any(ConcurrencyTimeoutError) as unknown },
          ]);
          // The cancellation stops its wait for the lock.
          await new Promise(resolve => setTimeout(resolve, 1_000));
          if (slot === 'free') {
            await db.query(
              `DELETE FROM "${tablePrefix}_entries" WHERE id = $1`,
              [held.id],
            );
          }
          await blocker.query('COMMIT');
          if (slot === 'taken') {
            await expect
              .poll(async () => (await worker.stats()).queued)
              .toBe(1);
            await worker.release(held);
          }
          expect(
            await Promise.race([
              settled,
              new Promise(resolve => setTimeout(resolve, 5_000, 'no slot')),
            ]),
          ).toMatchObject([{ status: 'fulfilled' }]);
          expect(await worker.stats()).toMatchObject({ active: 1, queued: 0 });
          await worker.release(await next);
        } finally {
          blocker.release(true);
        }
      },
      30_000,
    );

    /** With `request(100)`, the wait limit passes before the allocation. */
    const slow = () =>
      observed(db, () => new Promise(resolve => setTimeout(resolve, 40)));

    it('gives a free slot to a request whose wait limit is shorter than its round trips', async () => {
      const worker = createPostgresConcurrencyLimiter({
        db: slow(),
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 1,
      });
      const lease = await worker.acquire(request(100));
      expect(await worker.stats()).toMatchObject({ active: 1, queued: 0 });
      await worker.release(lease);
    }, 30_000);

    it('gives a free slot to a request that waited for the row lock longer than its wait limit', async () => {
      const tablePrefix = freshPrefix();
      const worker = createPostgresConcurrencyLimiter({
        db,
        name: 'shared',
        tablePrefix,
        maxConcurrent: 1,
      });
      await worker.release(await worker.acquire(request()));
      const blocker = await db.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        const pending = worker.acquire(request(200));
        const settled = Promise.allSettled([pending]);
        await new Promise(resolve => setTimeout(resolve, 600));
        await blocker.query('COMMIT');
        expect(await settled).toMatchObject([{ status: 'fulfilled' }]);
        await worker.release(await pending);
      } finally {
        blocker.release(true);
      }
    }, 30_000);

    it('reports a full queue to a request whose wait limit is shorter than its round trips', async () => {
      const shared = {
        name: 'shared',
        tablePrefix: freshPrefix(),
        maxConcurrent: 1,
        maxQueued: 1,
      };
      const other = createPostgresConcurrencyLimiter({ ...shared, db });
      const worker = createPostgresConcurrencyLimiter({
        ...shared,
        db: slow(),
      });
      const held = await other.acquire(request());
      const queued = other.acquire(request());
      await expect.poll(async () => (await other.stats()).queued).toBe(1);
      await expect(worker.acquire(request(100))).rejects.toBeInstanceOf(
        ConcurrencyQueueFullError,
      );
      await other.release(held);
      await other.release(await queued);
    }, 30_000);

    it('does not queue a request whose wait limit passed before the allocation', async () => {
      const tablePrefix = freshPrefix();
      const shared = {
        name: 'shared',
        tablePrefix,
        maxConcurrent: 1,
        maxQueued: 1,
      };
      const other = createPostgresConcurrencyLimiter({ ...shared, db });
      const worker = createPostgresConcurrencyLimiter({
        ...shared,
        db: oneByOne(slow()),
        pollIntervalMs: 1_000,
      });
      const held = await other.acquire(request());
      const startedAt = performance.now();
      const late = Promise.allSettled([worker.acquire(request(100))]);
      const entries = async () =>
        (await db.query(`SELECT id FROM "${tablePrefix}_entries"`)).rows.length;
      await expect.poll(entries, { interval: 10, timeout: 5_000 }).toBe(2);
      // `maxQueued` is 1, so this fails if the late request still counts.
      const next = other.acquire(request());
      const settled = Promise.allSettled([next]);
      expect(await late).toMatchObject([
        { reason: expect.any(ConcurrencyTimeoutError) as unknown },
      ]);
      // One check interval, not the wait for a database that hangs (5 s).
      expect(performance.now() - startedAt).toBeLessThan(4_000);
      await other.release(held);
      expect(await settled).toMatchObject([{ status: 'fulfilled' }]);
      await other.release(await next);
      expect(await other.stats()).toMatchObject({ active: 0, queued: 0 });
    }, 30_000);

    it('hangs at most one check for each request that waits', async () => {
      const hang = hanging();
      const { free, granted, rejections } = await startWaiters(3, hang.pool, {
        queueEntryTtlMs: 600,
      });
      hang.hangNext(Infinity);
      await new Promise(resolve => setTimeout(resolve, 2_000));
      const hung = hang.hung();
      hang.hangNext(0);
      hang.end();
      await free();
      await rejections();
      expect(hung).toBe(3);
      expect(granted.length).toBeLessThanOrEqual(3);
    }, 30_000);

    it('keeps the requests when hung checks fail after a later check worked', async () => {
      const hang = hanging();
      const { free, granted, rejections } = await startWaiters(5, hang.pool, {
        queueEntryTtlMs: 1_500,
      });
      hang.hangNext(2);
      await expect.poll(hang.hung, { timeout: 5_000 }).toBe(2);
      await new Promise(resolve => setTimeout(resolve, 700));
      hang.end(new Error('connection lost'));
      await new Promise(resolve => setTimeout(resolve, 100));
      await free();
      expect(await rejections()).toEqual([]);
      expect(granted).toHaveLength(5);
    }, 30_000);

    it('takes a slot within a short lease TTL while one check hangs', async () => {
      const hang = hanging();
      const { free, granted, rejections } = await startWaiters(2, hang.pool, {
        leaseTtlMs: 1_500,
        queueEntryTtlMs: 5_000,
      });
      hang.hangNext(1);
      await expect.poll(hang.hung).toBe(1);
      await free();
      try {
        await expect.poll(() => granted.length, { timeout: 5_000 }).toBe(2);
      } finally {
        hang.end();
      }
      expect(await rejections()).toEqual([]);
    }, 30_000);

    it('waits for the disk only when a check grants a slot', async () => {
      const commits: { grants: boolean; mode: unknown }[] = [];
      type Results = { rows: Record<string, unknown>[] }[];
      const recording: PostgresPool = {
        async connect() {
          const client = await db.connect();
          return {
            async query(sql, params) {
              if (!isCheck(sql)) return client.query(sql, params as unknown[]);
              // Read the mode just before the commit.
              const results = (await client.query(
                sql.replace(/COMMIT$/, 'SHOW synchronous_commit;\nCOMMIT'),
              )) as unknown as Results;
              const [mode] = results.splice(-2, 1);
              // The grants are the result before the one of the check.
              const grants = results.at(-3)?.rows ?? [];
              commits.push({
                grants: grants.some(row => row.id !== null),
                mode: mode?.rows[0]?.synchronous_commit,
              });
              return results as unknown as Results[number];
            },
            release: error => {
              client.release(error);
            },
          };
        },
      };
      const { tablePrefix, rejections } = await startWaiters(3, recording);
      await expect.poll(() => commits.length).toBeGreaterThan(3);
      // The holder is gone, so a check grants the slot, not a release.
      await db.query(
        `DELETE FROM "${tablePrefix}_entries" WHERE state = 'granted'`,
      );
      expect(await rejections()).toEqual([]);
      const modes = (grants: boolean) =>
        new Set(commits.filter(c => c.grants === grants).map(c => c.mode));
      expect(modes(false)).toEqual(new Set(['off']));
      expect(modes(true)).toEqual(new Set(['on']));
      const { rows } = await db.query('SHOW synchronous_commit');
      expect(rows).toEqual([{ synchronous_commit: 'on' }]);
    }, 30_000);

    it('keeps a new request that waited for the row lock longer than the queue entry TTL', async () => {
      const tablePrefix = freshPrefix();
      const shared = { db, name: 'shared', tablePrefix, maxConcurrent: 1 };
      const other = createPostgresConcurrencyLimiter(shared);
      const held = await other.acquire(request());
      const worker = createPostgresConcurrencyLimiter({
        ...shared,
        pollIntervalMs: 20,
        queueEntryTtlMs: 500,
      });
      const blocker = await db.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT fingerprint FROM "${tablePrefix}_limiters" FOR UPDATE`,
        );
        const pending = worker.acquire(request());
        const settled = Promise.allSettled([pending]);
        await new Promise(resolve => setTimeout(resolve, 1_000));
        await blocker.query('COMMIT');
        await new Promise(resolve => setTimeout(resolve, 200));
        await other.release(held);
        expect(await settled).toMatchObject([{ status: 'fulfilled' }]);
        await worker.release(await pending);
      } finally {
        blocker.release(true);
      }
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
      // An allocation of another request can hold a row that a cancellation
      // needs, so the entries can stay for a moment.
      await expect
        .poll(() => other.stats(), { timeout: 5_000 })
        .toMatchObject({ active: 1, queued: 0 });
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
          answering(db, sql => {
            if (holdNext && isCheck(sql)) {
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
