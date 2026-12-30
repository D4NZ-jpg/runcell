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
  /**
   * A `pg` client emits `error` when its connection breaks, which ends the
   * process if nobody listens. If the client has both methods, the limiter
   * listens while it uses the client.
   */
  on?(event: 'error', listener: (error: Error) => void): unknown;
  removeListener?(event: 'error', listener: (error: Error) => void): unknown;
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
    index: entriesIndex,
  };
}

const DEFAULT_PREFIX = 'runcell_concurrency';

/** How long the cancellation after an unanswered wait waits for a lock. */
const CANCEL_LOCK_TIMEOUT_MS = 250;

/** Node.js runs a longer timer at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** After how many slots in a row for started runs a new run gets one. */
const MAX_STARTED_IN_A_ROW = 9;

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
  | { type: 'acquire'; request: NewRequest };

/** A request that joins the queue. */
interface NewRequest {
  entry: NewEntry;
  /** The messages with `entry` that have no answer yet. */
  messages: number;
  /** When the first message was built. The wait limit counts from then. */
  firstSentAt?: number;
  /**
   * The request ended, or returned its slot. A message that the database gets
   * later must not leave an entry, because no one would remove it.
   */
  hasLeft: boolean;
}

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
  // How long to wait for the database before the limiter goes on without an
  // answer. A slot must not expire before the next check can find it, or
  // before a renewal that starts at half its TTL is sent again.
  const hangMs = Math.min(queueEntryTtlMs, leaseTtlMs) / 3;
  // A worker of an older version can hold the row lock for long, because its
  // transaction takes several round trips. Give the connection back after this
  // time and ask again, so that a renewal gets it even if it is the only one.
  const maxLockWaitMs = Math.max(1, Math.floor(hangMs / 2));
  const isStartedFirst = options.queueOrder === 'started-first';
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
    const onError = (error: Error) => {
      discard = error;
    };
    const canListen =
      typeof client.on === 'function' &&
      typeof client.removeListener === 'function';
    if (canListen) client.on?.('error', onError);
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
      // Before the release: then the pool listens again.
      if (canListen) client.removeListener?.('error', onError);
      client.release(discard);
    }
  };

  /**
   * Not every compatible pool accepts several statements in one message or
   * returns all their results. The question waits for no lock, so its answer
   * does not depend on what other workers do.
   */
  const askSendTogether = async (client: PostgresClient): Promise<boolean> => {
    for (let isRepeated = false; ; isRepeated = true) {
      try {
        return (await sendTogether(client, ['SELECT 1'])) !== undefined;
      } catch (error) {
        const reason = unsupportedReason(error);
        if (reason === undefined) throw error;
        await client.query('ROLLBACK');
        // An error without a code can also be a timeout of the driver. The
        // answer is for the life of this object, so ask again.
        if (reason === 'syntax' || isRepeated) return false;
      }
    }
  };

  let canSendTogether = false;
  let hasShortLockTimeout = false;
  let isReady: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    if (isReady) return isReady;
    const attempt = withClient(async client => {
      canSendTogether = await askSendTogether(client);
      const { rows } = await client.query(sql.probe);
      const setting = Number(rows[0]?.lock_timeout);
      hasShortLockTimeout = setting > 0 && setting < maxLockWaitMs;
      if (options.ensureSchema === false) return;
      // `CREATE INDEX IF NOT EXISTS` locks the table also when the index
      // exists. It would wait for each open transaction that wrote to the
      // table, and the renewals of all workers would wait behind it.
      if (rows[0]?.exist === true) return;
      // `CREATE ... IF NOT EXISTS` is not safe when several workers run it at
      // the same time on a fresh database. A transaction-scoped advisory lock
      // serializes the workers and ends at commit, so it also works behind
      // transaction-mode poolers.
      const statements = [
        sql.lockSchema(prefix),
        ...postgresConcurrencySchemaSql(prefix),
      ];
      await (canSendTogether ? sendTogether : sendEach)(client, statements);
    });
    const forget = () => {
      if (isReady === attempt) isReady = undefined;
    };
    // If the connection hangs, the next transaction starts again on another
    // one. Before `hangMs`, because the batches are then sent once more.
    const timer = setTimeout(forget, hangMs / 2);
    isReady = attempt;
    attempt.then(
      () => {
        clearTimeout(timer);
        isReady = attempt;
      },
      () => {
        clearTimeout(timer);
        forget();
      },
    );
    return attempt;
  };

  /**
   * Run a transaction. Returns the rows of each statement, and when it was
   * sent (`performance.now()`), which is before its `statement_timestamp()`.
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
  let endPause: (() => void) | undefined;

  const takeWaiter = (id: string): Waiter | undefined => {
    const waiter = waiting.get(id);
    waiting.delete(id);
    if (waiting.size === 0) {
      endPause?.();
    }
    return waiter;
  };

  // How many slots started runs got since the workload last started a new run,
  // of the slots that this object granted. With one count for each worker, no
  // allocation needs a value of an earlier one.
  const startedInARow = new Map<string, number>();
  const newRunNext = (): string[] =>
    workloadNames.filter(
      workload => (startedInARow.get(workload) ?? 0) >= MAX_STARTED_IN_A_ROW,
    );

  const countGrants = (granted: Rows): void => {
    if (!isStartedFirst) return;
    const count = granted.filter(row => row.is_started).length;
    for (const workload of workloadNames) {
      const before = startedInARow.get(workload) ?? 0;
      startedInARow.set(workload, before + count);
    }
    for (const row of granted) {
      if (!row.is_started) startedInARow.set(String(row.workload), 0);
    }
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
      ...sql.allocate([], { relaxCommit: true, newRunNext: newRunNext() }),
      sql.check(ids),
    ]);
    if (results[1]?.[0]?.limits === 'other') {
      throw limitsError();
    }
    countGrants((results.at(-2) ?? []).filter(row => row.id !== null));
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
    askedAt: number,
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
        // At least one check, also when the first answer came late.
        giveUpAt: Math.max(askedAt + waitMs, performance.now()) + hangMs,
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

  // The new requests with a message that has no answer yet, by entry id.
  const sending = new Map<string, NewRequest>();

  /** Remove what a late message leaves of the requests that have left. */
  const whileSending = async <T>(
    requests: NewRequest[],
    send: () => Promise<T>,
  ): Promise<T> => {
    for (const request of requests) {
      request.messages += 1;
      sending.set(request.entry.id, request);
    }
    try {
      return await send();
    } finally {
      for (const request of requests) {
        const { id } = request.entry;
        request.messages -= 1;
        if (request.messages === 0) sending.delete(id);
        if (request.hasLeft) void cancelEntry(id).catch(() => undefined);
      }
    }
  };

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
    lockTimeoutMs = maxLockWaitMs,
  ): Promise<(QueueCheck | Error)[]> => {
    const released: string[] = [];
    const cancelled: string[] = [];
    const added: NewRequest[] = [];
    for (const operation of operations) {
      if (operation.type === 'acquire') {
        const { request } = operation;
        // An earlier message can have added a request that left since then.
        if (request.hasLeft) cancelled.push(request.entry.id);
        else added.push(request);
      } else if (operation.type === 'release') released.push(operation.id);
      else cancelled.push(operation.id);
    }
    const now = performance.now();
    const entries = added.map(request => {
      const { entry } = request;
      request.firstSentAt ??= now;
      return entry.waitMs === undefined
        ? entry
        : {
            ...entry,
            waitMs: Math.max(0, entry.waitMs - (now - request.firstSentAt)),
          };
    });
    const addedIds = entries.map(({ id }) => id);

    const statements: string[] = [];
    const add = (...more: string[]) => statements.push(...more) - 1;
    add(sql.limitLockWait(lockTimeoutMs));
    const lock = statements.length + 1;
    add(...sql.lock({ replace: added.length > 0 && onConflict === 'replace' }));
    if (released.length > 0) add(sql.release(released));
    if (cancelled.length > 0) add(sql.cancel(cancelled));
    const grants = add(...sql.allocate(entries, { newRunNext: newRunNext() }));
    if (added.length > 0 && limits.maxQueued !== undefined) {
      add(sql.enforceMaxQueued(addedIds, limits.maxQueued));
    }
    const read = added.length > 0 ? add(sql.entries(addedIds)) : undefined;

    const { started, results } = await whileSending(added, () =>
      transaction(statements),
    );
    const granted = results[grants] ?? [];
    countGrants(granted);
    // Requests of this limiter object need not wait for the next check.
    settleGrants(started, granted);
    const hasOtherLimits = results[lock]?.[0]?.limits !== 'current';
    const rows = read === undefined ? [] : (results[read] ?? []);
    const byId = new Map(rows.map(row => [String(row.id), row]));
    return operations.map(operation => {
      if (operation.type !== 'acquire') return { started, row: undefined };
      return hasOtherLimits
        ? limitsError()
        : { started, row: byId.get(operation.request.entry.id) };
    });
  };

  /**
   * Whether the limiter's own lock timeout ended the attempt. A shorter one of
   * the application is a failure like any other. The time also rules out a
   * fast loop if only some connections have a shorter one.
   */
  const isLockWait = (error: unknown, elapsedMs: number): boolean =>
    (error as { code?: unknown } | undefined)?.code === '55P03' &&
    !hasShortLockTimeout &&
    elapsedMs >= maxLockWaitMs;

  // One transaction at a time holds or waits for the row lock. More would
  // only wait for each other, each on a connection that a renewal can need.
  const allocations = createBatcher({
    run: (operations: Allocation[]) => runAllocations(operations),
    maxSize: MAX_BATCH_SIZE,
    hangMs,
    isLockWait,
    // A request waits as long as its caller does. Later than this, what a
    // release or a cancellation would remove has expired, unless a renewal
    // arrived late: then `whileRenewing` cancels again.
    isNeeded: (operation, ageMs) =>
      operation.type === 'acquire'
        ? !operation.request.hasLeft
        : ageMs < Math.max(leaseTtlMs, queueEntryTtlMs * 1.1),
  });

  // The renewals of each slot that have not ended, and the slots of them that
  // were returned. A renewal that reaches the database late extends a slot
  // whose release still waits for the row lock, and no one would renew or
  // return it any more.
  const renewing = new Map<string, number>();
  const released = new Set<string>();

  /** Cancel the slots that were returned while a renewal was on its way. */
  const whileRenewing = async <T>(
    ids: string[],
    send: () => Promise<T>,
  ): Promise<T> => {
    for (const id of ids) renewing.set(id, (renewing.get(id) ?? 0) + 1);
    try {
      return await send();
    } finally {
      for (const id of ids) {
        // After each one: another renewal may never answer.
        if (released.has(id)) void cancelEntry(id).catch(() => undefined);
        const left = (renewing.get(id) ?? 1) - 1;
        if (left > 0) {
          renewing.set(id, left);
        } else {
          renewing.delete(id);
          released.delete(id);
        }
      }
    }
  };

  // Renewals take no row lock of the limiter, so they never wait for an
  // allocation, except for a connection.
  const renewals = createBatcher({
    async run(ids: string[]): Promise<QueueCheck[]> {
      const held = ids.filter(id => !released.has(id));
      const { started, results } = await whileRenewing(held, () =>
        transaction([sql.renew(held)]),
      );
      const byId = new Map(
        (results[0] ?? []).map(row => [String(row.id), row]),
      );
      return ids.map(id => ({ started, row: byId.get(id) }));
    },
    maxSize: MAX_BATCH_SIZE,
    hangMs,
    isLockWait,
    isNeeded: (id, ageMs) => ageMs < leaseTtlMs && !released.has(id),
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

  const timeoutError = (workload: string, waitedMs: unknown) =>
    new ConcurrencyTimeoutError(
      `No "${name}" concurrency slot was free after ${Math.round(
        Number(waitedMs),
      )} ms.`,
      { limiter: name, workload },
    );

  /**
   * The answer to the first message of a request. Rejects at the abort, and
   * resolves with undefined when the wait limit passed without an answer.
   */
  const answerInTime = <T>(
    answer: Promise<T>,
    signal: AbortSignal,
    waitMs = Infinity,
  ): Promise<T | undefined> =>
    new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason as Error);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const limit = waitMs + hangMs;
      const timer =
        limit <= MAX_TIMER_MS
          ? setTimeout(resolve, limit, undefined)
          : undefined;
      answer.then(resolve, reject).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      });
    });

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
    const askedAt = performance.now();
    const added: NewRequest = {
      entry: {
        id,
        workload,
        waitMs,
        requestId: request.requestId,
        runId: request.runId,
        rootRunId: request.rootRunId,
        isStarted: isStartedFirst && request.rootRunStarted === true,
      },
      messages: 0,
      hasLeft: false,
    };

    try {
      const first = await answerInTime(
        allocations.submit({ type: 'acquire', request: added }),
        signal,
        waitMs,
      );
      if (first === undefined) {
        // Not awaited: the database does not answer.
        void cancelEntry(id).catch(() => undefined);
        throw timeoutError(workload, waitMs);
      }
      if (first instanceof Error) {
        throw first;
      }
      if (first.row === undefined) {
        throw new ConcurrencyQueueFullError(
          `Concurrency queue "${name}" is full (${limits.maxQueued ?? 0} waiting).`,
          { limiter: name, workload },
        );
      }
      const { started, row } =
        first.row.state === 'waiting'
          ? await waitForChange(id, signal, askedAt, waitMs)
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
        throw timeoutError(workload, row.wait_ms);
      }
      // The check that removed the expired entry can lose its answer.
      const waitedMs = performance.now() - askedAt;
      if (waitMs !== undefined && waitedMs >= waitMs) {
        throw timeoutError(workload, waitedMs);
      }
      throw new Error(
        `Queue entry on concurrency limiter "${name}" disappeared (expired without a heartbeat).`,
      );
    } catch (error) {
      added.hasLeft = true;
      if (isAborted(signal)) {
        await leaveQueue(id);
        throw signal.reason;
      }
      if (
        !(error instanceof ConcurrencyError) ||
        error instanceof ConcurrencyConfigError
      ) {
        // Best effort: do not leave a queue entry behind on a database
        // error or when another worker replaced the limits. After a timeout
        // of the driver, the database can still complete the message.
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
      const { started, row } = await whileRenewing([current.id], () =>
        renewals.submit(current.id),
      );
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
      const request = sending.get(current.id);
      if (request) request.hasLeft = true;
      if (renewing.has(current.id)) released.add(current.id);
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
function unsupportedReason(error: unknown): 'syntax' | 'unknown' | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === '42601') return 'syntax';
  return code === undefined ? 'unknown' : undefined;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
