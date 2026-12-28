import { randomUUID } from 'node:crypto';
import {
  ConcurrencyConfigError,
  ConcurrencyError,
  ConcurrencyQueueFullError,
  ConcurrencyTimeoutError,
  concurrencyLimitsFingerprint,
  resolveConcurrencyLimits,
  resolveWorkload,
  selectConcurrencyGrants,
  type ConcurrencyLease,
  type ConcurrencyLimiter,
  type ConcurrencyLimits,
  type ConcurrencyRequest,
  type ConcurrencyStats,
  type ResolvedConcurrencyLimits,
} from 'runcell/concurrency';

/**
 * The subset of a Postgres client this limiter needs. `pg.PoolClient`
 * satisfies it structurally.
 */
export interface PostgresClient {
  query(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  /** Return the client to its pool. A truthy argument discards the client. */
  release(error?: Error): void;
}

/**
 * The subset of a Postgres pool this limiter needs. `pg.Pool` satisfies it
 * structurally, so `pg` is not a runtime dependency of this package.
 */
export interface PostgresPool {
  connect(): Promise<PostgresClient>;
}

export interface PostgresConcurrencyLimiterOptions<
  W extends string = string,
> extends ConcurrencyLimits<W> {
  /** A `pg.Pool` (or structurally compatible pool). */
  db: PostgresPool;
  /**
   * Identifies the shared capacity in the database. Every worker that
   * creates a limiter with this name shares its slots, so they must all use
   * the same limits.
   */
  name: string;
  /**
   * Prefix for the limiter's two tables (`<prefix>_limiters`,
   * `<prefix>_entries`). May be schema-qualified. The prefix itself has at
   * most 54 characters, so the table names fit PostgreSQL's 63-character
   * identifier limit. Defaults to `runcell_concurrency`.
   */
  tablePrefix?: string;
  /**
   * Create the tables on first use with `CREATE TABLE IF NOT EXISTS`.
   * Defaults to `true`. Set to `false` when the role has no DDL permission
   * and apply {@link postgresConcurrencySchemaSql} as a migration instead.
   */
  ensureSchema?: boolean;
  /**
   * How long a slot stays valid without renewal, in milliseconds. A crashed
   * worker's slots come back after this. RunCell renews automatically while
   * a request runs. Defaults to 30000.
   */
  leaseTtlMs?: number;
  /**
   * How often a worker checks for slots for its waiting requests, in
   * milliseconds. One check covers all requests that wait on this limiter
   * object. Defaults to 100.
   */
  pollIntervalMs?: number;
  /**
   * How long a waiting request stays in the queue without a check, in
   * milliseconds. The limiter removes the queue entries of a crashed worker
   * after at most 1.1 times this value. Defaults to 15000. Must be more
   * than twice `pollIntervalMs`.
   */
  queueEntryTtlMs?: number;
  /**
   * What to do when the database holds different limits for this `name`.
   * `'reject'` (default) fails requests with `ConcurrencyConfigError`, so
   * workers never apply inconsistent limits. `'replace'` writes over the
   * stored limits. Use it only for a coordinated change.
   */
  onConflict?: 'reject' | 'replace';
}

/**
 * A PostgreSQL limiter: the contract plus its resolved limits and live
 * counts. `W` is the union of its workload names.
 */
export interface PostgresConcurrencyLimiter<
  W extends string = string,
> extends ConcurrencyLimiter<W> {
  readonly workloads: readonly W[];
  readonly limits: ResolvedConcurrencyLimits<W>;
  validateWorkload(workload: W | undefined): void;
  stats(): Promise<ConcurrencyStats<W>>;
}

// PostgreSQL truncates longer identifiers. The table names must fit: with
// one more character the index name would also be cut down to the entries
// table's name. The index name itself may be truncated, as it is in
// deployments of 0.1.0 with a long prefix.
const MAX_IDENTIFIER_LENGTH = 63;
const MAX_PREFIX_LENGTH = MAX_IDENTIFIER_LENGTH - '_limiters'.length;

function tables(prefix: string) {
  const parts = prefix.split('.');
  if (
    parts.length > 2 ||
    parts.some(part => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part))
  ) {
    throw new ConcurrencyConfigError(
      `Invalid table prefix ${JSON.stringify(prefix)}: expected an identifier ` +
        'such as "runcell_concurrency" or "myschema.runcell_concurrency".',
    );
  }
  const name = parts.pop() ?? prefix;
  const schema = parts[0];
  if (schema !== undefined && schema.length > MAX_IDENTIFIER_LENGTH) {
    throw new ConcurrencyConfigError(
      `Invalid table prefix ${JSON.stringify(prefix)}: the schema name has ` +
        `at most ${MAX_IDENTIFIER_LENGTH} characters.`,
    );
  }
  if (name.length > MAX_PREFIX_LENGTH) {
    throw new ConcurrencyConfigError(
      `Invalid table prefix ${JSON.stringify(prefix)}: the prefix has at ` +
        `most ${MAX_PREFIX_LENGTH} characters, so the table names fit ` +
        `PostgreSQL's ${MAX_IDENTIFIER_LENGTH}-character limit.`,
    );
  }
  const qualifier = schema === undefined ? '' : `"${schema}".`;
  const entriesIndex = `${name}_entries_limiter_state_seq`.slice(
    0,
    MAX_IDENTIFIER_LENGTH,
  );
  return {
    limiters: `${qualifier}"${name}_limiters"`,
    entries: `${qualifier}"${name}_entries"`,
    entriesIndex: `"${entriesIndex}"`,
  };
}

const DEFAULT_PREFIX = 'runcell_concurrency';

/** How long the cancellation after an unanswered wait waits for a lock. */
const CANCEL_LOCK_TIMEOUT_MS = 250;

/**
 * The limiter's schema, as statements to apply in order. Use it as a
 * migration when `ensureSchema` is `false`. Every statement is idempotent.
 */
export function postgresConcurrencySchemaSql(
  tablePrefix = DEFAULT_PREFIX,
): string[] {
  const t = tables(tablePrefix);
  return [
    `CREATE TABLE IF NOT EXISTS ${t.limiters} (
  limiter text PRIMARY KEY,
  fingerprint text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`,
    `CREATE TABLE IF NOT EXISTS ${t.entries} (
  id text PRIMARY KEY,
  limiter text NOT NULL,
  workload text NOT NULL,
  state text NOT NULL CHECK (state IN ('waiting', 'granted', 'expired')),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  wait_deadline timestamptz,
  heartbeat_expires_at timestamptz NOT NULL,
  lease_expires_at timestamptz,
  request_id text NOT NULL,
  run_id text NOT NULL,
  root_run_id text NOT NULL
)`,
    `CREATE INDEX IF NOT EXISTS ${t.entriesIndex} ON ${t.entries} (limiter, state, seq)`,
  ];
}

/** What a check found for a request that no longer waits. */
interface QueueCheck {
  /** `performance.now()` before the grant that `row` can hold. */
  started: number;
  /** Undefined when the queue entry is gone. */
  row: Record<string, unknown> | undefined;
}

interface Waiter {
  waitMs: number;
  /** When to stop without an answer from the database. */
  giveUpAt: number;
  resolve(check: QueueCheck): void;
  reject(error: Error): void;
}

const ms = (param: string) => `(${param}::float8 * interval '1 millisecond')`;
const WAIT_MS = `(extract(epoch from (now() - enqueued_at)) * 1000)::float8`;

/**
 * A concurrency limiter that all workers which connect to the same
 * PostgreSQL database share. It supports the limiter and workload limits,
 * strict reservations, priorities, a bounded queue, and wait limits.
 *
 * ```ts
 * const limiter = createPostgresConcurrencyLimiter({
 *   db: new pg.Pool({ connectionString: process.env.DATABASE_URL }),
 *   name: 'claude',
 *   maxConcurrent: 8,
 * });
 * const agent = createAgent({ model, concurrency: { limiter } });
 * ```
 *
 * Each allocation runs in one short transaction that holds the limiter's
 * row lock. Thus, no two workers grant the same slot. Lease expiry and queue
 * deadlines use database time.
 *
 * The limiter holds no transaction or
 * connection while a request waits or while a provider request runs. It
 * uses no session state, so transaction-mode poolers (PgBouncer) work. A
 * database error rejects the operation; a waiting request rejects when two
 * checks in a row fail. RunCell then fails the run closed.
 */
export function createPostgresConcurrencyLimiter<W extends string = 'default'>(
  options: PostgresConcurrencyLimiterOptions<W>,
): PostgresConcurrencyLimiter<W> {
  const limits = resolveConcurrencyLimits(options);
  const workloadNames = Object.keys(limits.workloads) as W[];
  const name = options.name;
  if (typeof name !== 'string' || name.length === 0) {
    throw new ConcurrencyConfigError('"name" must be a non-empty string.');
  }
  const prefix = options.tablePrefix ?? DEFAULT_PREFIX;
  const t = tables(prefix);
  const leaseTtlMs = positive(options.leaseTtlMs ?? 30_000, 'leaseTtlMs');
  const pollIntervalMs = positive(
    options.pollIntervalMs ?? 100,
    'pollIntervalMs',
  );
  const queueEntryTtlMs = positive(
    options.queueEntryTtlMs ?? 15_000,
    'queueEntryTtlMs',
  );
  if (queueEntryTtlMs <= pollIntervalMs * 2) {
    throw new ConcurrencyConfigError(
      '"queueEntryTtlMs" must be more than twice "pollIntervalMs".',
    );
  }
  const onConflict = options.onConflict ?? 'reject';
  const fingerprint = concurrencyLimitsFingerprint(limits);
  const { db } = options;

  const runTransaction = async <T>(
    begin: string,
    fn: (client: PostgresClient) => Promise<T>,
  ): Promise<T> => {
    const client = await db.connect();
    let discard: Error | undefined;
    try {
      await client.query(begin);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        discard = asError(rollbackError);
      }
      throw error;
    } finally {
      client.release(discard);
    }
  };

  let schemaReady: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    if (options.ensureSchema === false) {
      return Promise.resolve();
    }
    schemaReady ??= runTransaction('BEGIN', async client => {
      // `CREATE ... IF NOT EXISTS` is not safe when several workers run it
      // at the same time on a fresh database. A transaction-scoped
      // advisory lock serializes the workers and ends at commit, so it
      // also works behind transaction-mode poolers.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `runcell-concurrency-schema:${prefix}`,
      ]);
      for (const statement of postgresConcurrencySchemaSql(prefix)) {
        await client.query(statement);
      }
    }).catch((error: unknown) => {
      schemaReady = undefined;
      throw error;
    });
    return schemaReady;
  };

  const transaction = async <T>(
    fn: (client: PostgresClient) => Promise<T>,
  ): Promise<T> => {
    await ready();
    // Allocation must see the grants that other workers committed while
    // this transaction waited for the row lock, whatever the database's
    // default isolation level.
    return runTransaction('BEGIN ISOLATION LEVEL READ COMMITTED', fn);
  };

  /**
   * Take the limiter's row lock. Resolves whether the stored limits are
   * this worker's, or `undefined` with `skipLocked` instead of waiting when
   * another worker is already allocating.
   */
  const lockLimiter = async (
    client: PostgresClient,
    skipLocked = false,
  ): Promise<boolean | undefined> => {
    await client.query(
      `INSERT INTO ${t.limiters} (limiter, fingerprint) VALUES ($1, $2) ON CONFLICT (limiter) DO NOTHING`,
      [name, fingerprint],
    );
    const { rows } = await client.query(
      `SELECT fingerprint FROM ${t.limiters} WHERE limiter = $1 FOR UPDATE${
        skipLocked ? ' SKIP LOCKED' : ''
      }`,
      [name],
    );
    const row = rows[0];
    if (!row) {
      return undefined;
    }
    return row.fingerprint === fingerprint;
  };

  /**
   * Take the limiter's row lock and enforce this worker's limits. Returns
   * false with `skipLocked` when another worker is already allocating.
   */
  const lockForAllocation = async (
    client: PostgresClient,
    skipLocked = false,
  ): Promise<boolean> => {
    const hasCurrentLimits = await lockLimiter(client, skipLocked);
    if (hasCurrentLimits === undefined) {
      return false;
    }
    if (!hasCurrentLimits) {
      if (onConflict === 'replace') {
        await client.query(
          `UPDATE ${t.limiters} SET fingerprint = $2, updated_at = now() WHERE limiter = $1`,
          [name, fingerprint],
        );
        return true;
      }
      throw new ConcurrencyConfigError(
        `Concurrency limiter "${name}" is registered in the database with ` +
          'different limits. Every worker sharing a limiter name must use ' +
          'the same limits; use a new name or onConflict: "replace" for a ' +
          'coordinated change.',
        { limiter: name },
      );
    }
    return true;
  };

  /**
   * Purge, expire, and grant. Requires the limiter's row lock. `newId` is the
   * request that this transaction adds. It is still present, so it can take a
   * free slot even if its wait limit passed before the allocation.
   */
  const allocate = async (
    client: PostgresClient,
    newId?: string,
  ): Promise<string[]> => {
    await client.query(
      `DELETE FROM ${t.entries} WHERE limiter = $1 AND state = 'granted' AND lease_expires_at <= now()`,
      [name],
    );
    // Queue entries of crashed or departed workers.
    await client.query(
      `DELETE FROM ${t.entries} WHERE limiter = $1 AND state IN ('waiting', 'expired') AND heartbeat_expires_at <= now()`,
      [name],
    );
    // `clock_timestamp()`: after a long wait for the row lock, `now()` can be
    // earlier than the deadline of a request that has already left.
    await client.query(
      `UPDATE ${t.entries} SET state = 'expired' WHERE limiter = $1 AND state = 'waiting' AND wait_deadline <= clock_timestamp() AND id IS DISTINCT FROM $2`,
      [name, newId ?? null],
    );

    const counts = await client.query(
      `SELECT workload, count(*)::int AS n FROM ${t.entries} WHERE limiter = $1 AND state = 'granted' GROUP BY workload`,
      [name],
    );
    const active = new Map<string, number>();
    let total = 0;
    for (const row of counts.rows) {
      const n = Number(row.n);
      active.set(String(row.workload), n);
      total += n;
    }
    if (total >= limits.maxConcurrent) {
      return [];
    }
    // One pass grants at most maxConcurrent, so the first maxConcurrent
    // waiters of each workload are all the allocator can need.
    const waiting = await client.query(
      `SELECT id, workload, seq::float8 AS seq FROM (
         SELECT id, workload, seq, row_number() OVER (PARTITION BY workload ORDER BY seq) AS rn
         FROM ${t.entries} WHERE limiter = $1 AND state = 'waiting'
       ) w WHERE rn <= $2 ORDER BY seq`,
      [name, limits.maxConcurrent],
    );
    const grants = selectConcurrencyGrants(
      limits,
      active,
      waiting.rows.map(row => ({
        id: String(row.id),
        workload: String(row.workload),
        seq: Number(row.seq),
      })),
    );
    if (grants.length === 0) {
      return [];
    }
    const placeholders = grants.map((_, i) => `$${i + 2}`).join(', ');
    // `clock_timestamp()`, not `now()`: the transaction may have waited for
    // the row lock since it started.
    const granted = await client.query(
      `UPDATE ${t.entries}
       SET state = 'granted', lease_expires_at = clock_timestamp() + ${ms('$1')}, wait_deadline = NULL
       WHERE state = 'waiting' AND id IN (${placeholders})
       RETURNING id`,
      [leaseTtlMs, ...grants],
    );
    return granted.rows.map(row => String(row.id));
  };

  // Subtract the round trip so RunCell's local expiry never outlives the
  // database's. Undefined when the slot may already have expired.
  const lease = (
    id: string,
    workload: string,
    ttlMs: number,
    roundTripMs: number,
  ): ConcurrencyLease<W> | undefined => {
    const remainingMs = Math.floor(ttlMs - roundTripMs);
    if (remainingMs <= 0) {
      return undefined;
    }
    return {
      id,
      // Entries are only created for resolved workload names.
      workload: workload as W,
      ttlMs: remainingMs,
    };
  };

  // The waiting requests of this limiter object, by entry id. One poller
  // checks all of them, so the load does not grow with their number.
  const waiting = new Map<string, Waiter>();
  let hasPoller = false;
  // The checks that may be in flight at the same time: one for each request
  // that waited since the last time that no check was in flight. A check that
  // hangs keeps its connection, also after the requests it checked left.
  let maxChecks = 0;
  // How long to wait for the database before the poller goes on without an
  // answer. A slot must not expire before the next check can find it.
  const hangMs = Math.min(queueEntryTtlMs, leaseTtlMs) / 3;
  let endPause: (() => void) | undefined;

  const takeWaiter = (id: string): Waiter | undefined => {
    const waiter = waiting.get(id);
    waiting.delete(id);
    if (waiting.size === 0) {
      endPause?.();
    }
    return waiter;
  };

  /** Allocate, keep the queue entries alive, and settle those that changed. */
  const checkEntries = async (ids: string[]): Promise<void> => {
    const started = performance.now();
    const rows = await transaction(async client => {
      // One worker allocates at a time; the rest only check their entries.
      const granted = (await lockForAllocation(client, true))
        ? await allocate(client)
        : [];
      // An allocator can wait for these rows, so never wait for a row here:
      // `SKIP LOCKED` rules out a deadlock. A heartbeat is written when less
      // than the TTL is left and adds a tenth, so most checks write nothing
      // and no entry expires sooner than the TTL after a check.
      //
      // Only a grant must survive a database crash. All other checks commit
      // without a wait for the disk (`synchronous_commit`), so a slow disk
      // does not extend their locks, which other workers wait for.
      const checked = await client.query(
        `WITH heartbeat AS (
           UPDATE ${t.entries} SET heartbeat_expires_at = now() + ${ms('$2')} * 1.1
           WHERE id IN (
             SELECT id FROM ${t.entries}
             WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))
               AND state = 'waiting' AND heartbeat_expires_at < now() + ${ms('$2')}
             FOR UPDATE SKIP LOCKED
           )
         ), commit_mode AS (
           SELECT set_config('synchronous_commit',
             CASE WHEN $3::boolean THEN current_setting('synchronous_commit') ELSE 'off' END, true)
         )
         SELECT id, state, (extract(epoch from (lease_expires_at - now())) * 1000)::float8 AS ttl_ms, ${WAIT_MS} AS wait_ms
         FROM commit_mode, ${t.entries} WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
        [JSON.stringify(ids), queueEntryTtlMs, granted.length > 0],
      );
      const expired = checked.rows
        .filter(row => row.state === 'expired')
        .map(row => row.id);
      if (expired.length > 0) {
        await client.query(
          `DELETE FROM ${t.entries} WHERE id IN (
             SELECT id FROM ${t.entries}
             WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))
             FOR UPDATE SKIP LOCKED
           )`,
          [JSON.stringify(expired)],
        );
      }
      return checked.rows;
    });
    const byId = new Map(rows.map(row => [String(row.id), row]));
    for (const id of ids) {
      const row = byId.get(id);
      if (row?.state !== 'waiting') {
        takeWaiter(id)?.resolve({ started, row });
      }
    }
  };

  /** Settle the requests whose wait limit passed without a check. */
  const expireLocally = (): void => {
    const now = performance.now();
    const left: string[] = [];
    for (const [id, { giveUpAt, waitMs }] of waiting) {
      if (now >= giveUpAt) {
        takeWaiter(id)?.resolve({
          started: now,
          row: { state: 'expired', wait_ms: waitMs },
        });
        left.push(id);
      }
    }
    if (left.length > 0) {
      // Not awaited: the database may not answer. If a stopped worker holds
      // the row lock, give the connection back. The deadline of these entries
      // has passed, so the next allocation expires them. A slot that one of
      // them already has expires after its lease TTL.
      void cancelEntries(left, CANCEL_LOCK_TIMEOUT_MS).catch(() => undefined);
    }
  };

  /** Ends after `delay` ms, when `work` ends, or when no request waits. */
  const pause = (delay: number, work?: Promise<void>): Promise<void> =>
    new Promise(resolve => {
      const end = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(end, delay);
      endPause = end;
      void work?.then(end);
    });

  /** Check the waiting requests at each interval until none is left. */
  const runPoller = async (): Promise<void> => {
    let inFlight = 0;
    let checks = 0;
    let lastWorked = 0;
    let hasFailed = false;
    const poll = async () => {
      const ids = [...waiting.keys()];
      const check = (checks += 1);
      inFlight += 1;
      try {
        await checkEntries(ids);
        lastWorked = Math.max(lastWorked, check);
        hasFailed = false;
      } catch (error) {
        // A later check worked, so this failure says nothing new.
        if (check < lastWorked) return;
        // All requests share the check, so one lost connection must not fail
        // them: only the second failure in a row does.
        if (hasFailed || error instanceof ConcurrencyConfigError) {
          for (const id of ids) {
            takeWaiter(id)?.reject(error as Error);
          }
        }
        hasFailed = true;
      } finally {
        inFlight -= 1;
      }
    };
    while (waiting.size > 0) {
      await pause(jitter(pollIntervalMs));
      if (inFlight === 0) {
        maxChecks = waiting.size;
      }
      // Do not wait forever for a check on a connection that hangs.
      if (waiting.size > 0 && inFlight < maxChecks) {
        await pause(hangMs, poll());
      }
      expireLocally();
    }
    hasPoller = false;
  };

  /** Resolves when a check or a release changed the state of the entry. */
  const waitForChange = (
    id: string,
    signal: AbortSignal,
    waitMs = Infinity,
  ): Promise<QueueCheck> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason as Error);
        return;
      }
      const onAbort = () => {
        takeWaiter(id)?.reject(signal.reason as Error);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      maxChecks += 1;
      waiting.set(id, {
        waitMs,
        giveUpAt: performance.now() + waitMs + hangMs,
        resolve(check) {
          signal.removeEventListener('abort', onAbort);
          resolve(check);
        },
        reject(error) {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
      if (!hasPoller) {
        hasPoller = true;
        void runPoller();
      }
    });

  // Remove queue entries, or return grants that raced the cancellation.
  // Works with replaced limits too, but then leaves allocation to the
  // workers that have the current ones.
  const cancelEntries = (ids: string[], lockTimeoutMs?: number) =>
    transaction(async client => {
      if (lockTimeoutMs !== undefined) {
        await client.query(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
      }
      const hasCurrentLimits = await lockLimiter(client);
      const { rows } = await client.query(
        `DELETE FROM ${t.entries} WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)) RETURNING state`,
        [JSON.stringify(ids)],
      );
      if (hasCurrentLimits && rows.some(row => row.state === 'granted')) {
        await allocate(client);
      }
    });

  const cancelEntry = (id: string) => cancelEntries([id]);

  /** Cancel, but do not wait long for a database that does not answer. */
  const leaveQueue = async (id: string): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      cancelEntry(id).catch(() => undefined),
      new Promise(resolve => {
        timer = setTimeout(resolve, hangMs);
      }),
    ]);
    clearTimeout(timer);
  };

  const expiredError = () =>
    new Error(
      `Concurrency slot on limiter "${name}" expired before it was returned.`,
    );

  const workloadError = (error: unknown) =>
    error instanceof ConcurrencyConfigError
      ? new ConcurrencyConfigError(error.message, {
          limiter: name,
          ...(error.workload !== undefined ? { workload: error.workload } : {}),
        })
      : error;

  const acquire = async (
    request: ConcurrencyRequest<W>,
  ): Promise<ConcurrencyLease<W>> => {
    let target: ReturnType<typeof resolveWorkload>;
    try {
      target = resolveWorkload(limits, request.workload);
    } catch (error) {
      throw workloadError(error);
    }
    const { signal } = request;
    if (signal.aborted) {
      throw signal.reason;
    }
    const workload = target.name;
    const waitMs = minDefined(request.timeoutMs, target.settings.maxWaitMs);
    const id = randomUUID();

    let started = performance.now();
    const first = await transaction(async client => {
      await lockForAllocation(client);
      // The entry's TTL starts now, after the wait for the row lock.
      await client.query(
        `INSERT INTO ${t.entries}
           (id, limiter, workload, state, wait_deadline, heartbeat_expires_at, request_id, run_id, root_run_id)
         VALUES ($1, $2, $3, 'waiting',
           CASE WHEN $4::float8 IS NULL THEN NULL ELSE now() + ${ms('$4')} END,
           clock_timestamp() + ${ms('$5')}, $6, $7, $8)`,
        [
          id,
          name,
          workload,
          waitMs ?? null,
          queueEntryTtlMs,
          request.requestId,
          request.runId,
          request.rootRunId,
        ],
      );
      // The lease starts at the grant, after the wait for the row lock.
      started = performance.now();
      if ((await allocate(client, id)).includes(id)) {
        return 'granted' as const;
      }
      const { rows } = await client.query(
        `SELECT count(*)::int AS n FROM ${t.entries} WHERE limiter = $1 AND state = 'waiting'`,
        [name],
      );
      const queued = Number(rows[0]?.n ?? 0);
      if (limits.maxQueued !== undefined && queued > limits.maxQueued) {
        await client.query(`DELETE FROM ${t.entries} WHERE id = $1`, [id]);
        return 'full' as const;
      }
      return 'waiting' as const;
    });

    if (first === 'granted') {
      const result = lease(
        id,
        workload,
        leaseTtlMs,
        performance.now() - started,
      );
      if (isAborted(signal)) {
        await cancelEntry(id);
        throw signal.reason;
      }
      if (result === undefined) {
        await cancelEntry(id);
        throw expiredError();
      }
      return result;
    }
    if (first === 'full') {
      throw new ConcurrencyQueueFullError(
        `Concurrency queue "${name}" is full (${limits.maxQueued ?? 0} waiting).`,
        { limiter: name, workload },
      );
    }

    try {
      const { started: checkStarted, row } = await waitForChange(
        id,
        signal,
        waitMs,
      );
      if (row?.state === 'granted') {
        const result = lease(
          id,
          workload,
          Number(row.ttl_ms),
          performance.now() - checkStarted,
        );
        if (isAborted(signal)) {
          throw signal.reason;
        }
        if (result === undefined) {
          throw expiredError();
        }
        return result;
      }
      if (row?.state === 'expired') {
        throw new ConcurrencyTimeoutError(
          `No "${name}" concurrency slot was free after ${Math.round(
            Number(row.wait_ms),
          )} ms.`,
          { limiter: name, workload },
        );
      }
      throw new Error(
        `Queue entry on concurrency limiter "${name}" disappeared (expired without a heartbeat).`,
      );
    } catch (error) {
      if (isAborted(signal)) {
        await leaveQueue(id);
        throw signal.reason;
      }
      if (
        !(error instanceof ConcurrencyError) ||
        error instanceof ConcurrencyConfigError
      ) {
        // Best effort: do not leave a queue entry behind on a database
        // error or when another worker replaced the limits.
        await leaveQueue(id);
      }
      throw error;
    }
  };

  return {
    name,
    workloads: workloadNames,
    limits,

    validateWorkload(workload) {
      try {
        resolveWorkload(limits, workload);
      } catch (error) {
        throw workloadError(error);
      }
    },

    acquire,

    async renew(current) {
      const started = performance.now();
      const rows = await transaction(async client => {
        const result = await client.query(
          `UPDATE ${t.entries} SET lease_expires_at = clock_timestamp() + ${ms('$3')}
           WHERE id = $1 AND limiter = $2 AND state = 'granted' AND lease_expires_at > now()
           RETURNING workload`,
          [current.id, name, leaseTtlMs],
        );
        return result.rows;
      });
      const row = rows[0];
      if (!row) {
        return undefined;
      }
      return lease(
        current.id,
        String(row.workload),
        leaseTtlMs,
        performance.now() - started,
      );
    },

    async release(current) {
      let started = 0;
      const granted = await transaction(async client => {
        const hasCurrentLimits = await lockLimiter(client);
        await client.query(
          `DELETE FROM ${t.entries} WHERE id = $1 AND limiter = $2 AND state = 'granted'`,
          [current.id, name],
        );
        started = performance.now();
        return hasCurrentLimits ? allocate(client) : [];
      });
      // Requests of this limiter object need not wait for the next check.
      for (const id of granted) {
        takeWaiter(id)?.resolve({
          started,
          row: { state: 'granted', ttl_ms: leaseTtlMs },
        });
      }
    },

    async stats() {
      const rows = await transaction(async client => {
        const result = await client.query(
          `SELECT workload, state, count(*)::int AS n FROM ${t.entries}
           WHERE limiter = $1 AND (
             (state = 'granted' AND lease_expires_at > now()) OR
             (state = 'waiting' AND heartbeat_expires_at > now() AND (wait_deadline IS NULL OR wait_deadline > now()))
           )
           GROUP BY workload, state`,
          [name],
        );
        return result.rows;
      });
      const byWorkload: Record<string, { active: number; queued: number }> = {};
      for (const workload of workloadNames) {
        byWorkload[workload] = { active: 0, queued: 0 };
      }
      const stats: ConcurrencyStats<W> = {
        active: 0,
        queued: 0,
        workloads: byWorkload,
      };
      for (const row of rows) {
        const n = Number(row.n);
        const entry = (byWorkload[String(row.workload)] ??= {
          active: 0,
          queued: 0,
        });
        if (row.state === 'granted') {
          entry.active += n;
          stats.active += n;
        } else {
          entry.queued += n;
          stats.queued += n;
        }
      }
      return stats;
    },
  };
}

/** A call, so control-flow narrowing does not survive awaits. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function positive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ConcurrencyConfigError(`"${label}" must be a positive integer.`);
  }
  return value;
}

function minDefined(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a === undefined) return b;
  return b === undefined ? a : Math.min(a, b);
}

function jitter(base: number): number {
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
