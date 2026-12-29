import { randomUUID } from 'node:crypto';
import {
  ConcurrencyConfigError,
  ConcurrencyError,
  ConcurrencyQueueFullError,
  ConcurrencyTimeoutError,
  concurrencyLimitsFingerprint,
  resolveConcurrencyLimits,
  resolveWorkload,
  type ConcurrencyLease,
  type ConcurrencyLimiter,
  type ConcurrencyLimits,
  type ConcurrencyRequest,
  type ConcurrencyStats,
  type ResolvedConcurrencyLimits,
} from 'runcell/concurrency';
import { createBatcher } from './batch.js';
import { limiterStatements, type NewEntry } from './statements.js';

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
  /**
   * A `pg.Pool` (or structurally compatible pool). The limiter is slower with
   * a pool that cannot run several statements in one `query()` call.
   */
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

/** How many operations one transaction holds the row lock for. */
const MAX_BATCH_SIZE = 500;

// Allocation must see the grants that other workers committed while this
// transaction waited for the row lock, whatever the database's default
// isolation level.
const BEGIN = 'BEGIN ISOLATION LEVEL READ COMMITTED';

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

/** What an operation does with the limiter's row lock. */
type Allocation =
  | { type: 'release' | 'cancel'; id: string }
  | { type: 'acquire'; entry: NewEntry };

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
 * row lock. Thus, no two workers grant the same slot. The pool gets the whole
 * transaction as one message, so the lock does not last for a network round
 * trip. Lease expiry and queue deadlines use database time.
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

  const sql = limiterStatements({
    tables: t,
    name,
    fingerprint,
    limits,
    leaseTtlMs,
    queueEntryTtlMs,
  });

  type Rows = Record<string, unknown>[];

  /** Send a transaction as one message. Undefined without all its results. */
  const sendTogether = async (
    client: PostgresClient,
    statements: string[],
  ): Promise<Rows[] | undefined> => {
    // `pg` returns an array with one result for each statement.
    const results: unknown = await client.query(
      [BEGIN, ...statements, 'COMMIT'].join(';\n'),
    );
    return Array.isArray(results) && results.length === statements.length + 2
      ? results.slice(1, -1).map((result: { rows: Rows }) => result.rows)
      : undefined;
  };

  const sendEach = async (
    client: PostgresClient,
    statements: string[],
  ): Promise<Rows[]> => {
    const results: Rows[] = [];
    await client.query(BEGIN);
    for (const statement of statements) {
      results.push((await client.query(statement)).rows);
    }
    await client.query('COMMIT');
    return results;
  };

  const withClient = async <T>(
    fn: (client: PostgresClient) => Promise<T>,
  ): Promise<T> => {
    const client = await db.connect();
    let discard: Error | undefined;
    try {
      return await fn(client);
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

  // Not every compatible pool accepts several statements in one message or
  // returns all their results. The first transaction finds out. It can run
  // twice without harm, so no other one ever has to.
  let canSendTogether = false;
  let isReady: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    const statements =
      options.ensureSchema === false
        ? ['SELECT 1']
        : [
            // `CREATE ... IF NOT EXISTS` is not safe when several workers run
            // it at the same time on a fresh database. A transaction-scoped
            // advisory lock serializes the workers and ends at commit, so it
            // also works behind transaction-mode poolers.
            sql.lockSchema(prefix),
            ...postgresConcurrencySchemaSql(prefix),
          ];
    isReady ??= withClient(async client => {
      try {
        canSendTogether =
          (await sendTogether(client, statements)) !== undefined;
      } catch (error) {
        if (!isUnsupported(error)) throw error;
        await client.query('ROLLBACK');
        await sendEach(client, statements);
        canSendTogether = false;
      }
    }).catch((error: unknown) => {
      isReady = undefined;
      throw error;
    });
    return isReady;
  };

  /**
   * Run a transaction. Returns the rows of each statement, and when it was
   * sent (`performance.now()`), which is before its `now()`.
   */
  const transaction = async (
    statements: string[],
  ): Promise<{ started: number; results: Rows[] }> => {
    await ready();
    return withClient(async client => {
      const started = performance.now();
      const results = canSendTogether
        ? await sendTogether(client, statements)
        : await sendEach(client, statements);
      if (!results) {
        throw new Error('The pool did not return a result for each statement.');
      }
      return { started, results };
    });
  };

  const limitsError = () =>
    new ConcurrencyConfigError(
      `Concurrency limiter "${name}" is registered in the database with ` +
        'different limits. Every worker sharing a limiter name must use ' +
        'the same limits; use a new name or onConflict: "replace" for a ' +
        'coordinated change.',
      { limiter: name },
    );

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

  /** Give the slots that a transaction granted to the requests that wait. */
  const settleGrants = (started: number, granted: Rows): void => {
    for (const row of granted) {
      takeWaiter(String(row.id))?.resolve({
        started,
        row: { ...row, state: 'granted' },
      });
    }
  };

  /** Allocate, keep the queue entries alive, and settle those that changed. */
  const checkEntries = async (ids: string[]): Promise<void> => {
    // One worker allocates at a time; the rest only check their entries.
    const lock = sql.lock({
      skipLocked: true,
      replace: onConflict === 'replace',
    });
    const { started, results } = await transaction([
      ...lock,
      ...sql.allocate([], { relaxCommit: true }),
      sql.check(ids),
    ]);
    if (results[1]?.[0]?.limits === 'other') {
      throw limitsError();
    }
    const byId = new Map(
      (results.at(-1) ?? []).map(row => [String(row.id), row]),
    );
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
      void runAllocations(
        left.map(id => ({ type: 'cancel', id })),
        CANCEL_LOCK_TIMEOUT_MS,
      ).catch(() => undefined);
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

  /**
   * Release, cancel, and add requests in one transaction. Returns an error
   * or the queue entry for each operation, in the same order. The entry of a
   * new request is undefined when the queue is full.
   *
   * Releases and cancellations work with replaced limits too, but then leave
   * allocation to the workers that have the current ones.
   */
  const runAllocations = async (
    operations: Allocation[],
    lockTimeoutMs?: number,
  ): Promise<(QueueCheck | Error)[]> => {
    const released: string[] = [];
    const cancelled: string[] = [];
    const added: NewEntry[] = [];
    for (const operation of operations) {
      if (operation.type === 'acquire') added.push(operation.entry);
      else if (operation.type === 'release') released.push(operation.id);
      else cancelled.push(operation.id);
    }
    const addedIds = added.map(({ id }) => id);

    const statements: string[] = [];
    const add = (...more: string[]) => statements.push(...more) - 1;
    if (lockTimeoutMs !== undefined) {
      add(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
    }
    const lock = statements.length + 1;
    add(...sql.lock({ replace: added.length > 0 && onConflict === 'replace' }));
    if (released.length > 0) add(sql.release(released));
    if (cancelled.length > 0) add(sql.cancel(cancelled));
    const grants = add(...sql.allocate(added));
    if (added.length > 0 && limits.maxQueued !== undefined) {
      add(sql.enforceMaxQueued(addedIds, limits.maxQueued));
    }
    const read = added.length > 0 ? add(sql.entries(addedIds)) : undefined;

    const { started, results } = await transaction(statements);
    // Requests of this limiter object need not wait for the next check.
    settleGrants(started, results[grants] ?? []);
    const hasOtherLimits = results[lock]?.[0]?.limits !== 'current';
    const rows = read === undefined ? [] : (results[read] ?? []);
    const byId = new Map(rows.map(row => [String(row.id), row]));
    return operations.map(operation => {
      if (operation.type !== 'acquire') return { started, row: undefined };
      return hasOtherLimits
        ? limitsError()
        : { started, row: byId.get(operation.entry.id) };
    });
  };

  // One transaction at a time holds or waits for the row lock. More would
  // only wait for each other, each on a connection that a renewal can need.
  const allocations = createBatcher({
    run: runAllocations,
    maxSize: MAX_BATCH_SIZE,
    hangMs,
  });

  // Renewals take no row lock of the limiter, so they never wait for an
  // allocation, except for a connection.
  const renewals = createBatcher({
    async run(ids: string[]): Promise<QueueCheck[]> {
      const { started, results } = await transaction([sql.renew(ids)]);
      const byId = new Map(
        (results[0] ?? []).map(row => [String(row.id), row]),
      );
      return ids.map(id => ({ started, row: byId.get(id) }));
    },
    maxSize: MAX_BATCH_SIZE,
    hangMs,
  });

  const cancelEntry = (id: string) =>
    allocations.submit({ type: 'cancel', id }, true);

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

    const first = await allocations.submit({
      type: 'acquire',
      entry: {
        id,
        workload,
        waitMs,
        requestId: request.requestId,
        runId: request.runId,
        rootRunId: request.rootRunId,
      },
    });
    if (first instanceof Error) {
      throw first;
    }
    if (first.row === undefined) {
      throw new ConcurrencyQueueFullError(
        `Concurrency queue "${name}" is full (${limits.maxQueued ?? 0} waiting).`,
        { limiter: name, workload },
      );
    }

    try {
      const { started, row } =
        first.row.state === 'waiting'
          ? await waitForChange(id, signal, waitMs)
          : first;
      if (row?.state === 'granted') {
        const result = lease(
          id,
          workload,
          Number(row.ttl_ms),
          performance.now() - started,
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
      const { started, row } = await renewals.submit(current.id);
      if (!row) {
        return undefined;
      }
      if (row.ttl_ms === null) {
        throw new Error(
          `Concurrency slot on limiter "${name}" is in use by another transaction.`,
        );
      }
      return lease(
        current.id,
        String(row.workload),
        Number(row.ttl_ms),
        performance.now() - started,
      );
    },

    async release(current) {
      await allocations.submit({ type: 'release', id: current.id }, true);
    },

    async stats() {
      const { results } = await transaction([sql.stats]);
      const byWorkload: Record<string, { active: number; queued: number }> = {};
      for (const workload of workloadNames) {
        byWorkload[workload] = { active: 0, queued: 0 };
      }
      const stats: ConcurrencyStats<W> = {
        active: 0,
        queued: 0,
        workloads: byWorkload,
      };
      for (const row of results[0] ?? []) {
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

/**
 * A pool that prepares every statement refuses a message with several: with a
 * syntax error from PostgreSQL, or with an error of its own that has no code.
 */
function isUnsupported(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === undefined || code === '42601';
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
