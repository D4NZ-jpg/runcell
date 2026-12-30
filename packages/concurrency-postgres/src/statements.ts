import type { ResolvedConcurrencyLimits } from 'runcell/concurrency';

/**
 * The limiter's statements. They have no parameters, so one message can hold
 * a whole transaction, and none needs the answer of an earlier one: the lock
 * statement leaves its result in a setting of the transaction.
 */

/** Printable ASCII without `'` and `\`: the same in every quoting mode. */
const PLAIN = /^[ -&(-[\]-~]*$/;

/** A text value. Anything but plain ASCII is sent as hexadecimal digits. */
function text(value: string): string {
  return PLAIN.test(value)
    ? `'${value}'::text`
    : `convert_from(decode('${Buffer.from(value).toString('hex')}', 'hex'), 'UTF8')`;
}

const number = (value: number): string => `'${value}'::float8`;

const interval = (ms: number): string =>
  `(${number(ms)} * interval '1 millisecond')`;

/**
 * `jsonb` refuses half of a surrogate pair. `Buffer` replaces it with U+FFFD,
 * as `pg` does with parameters.
 */
const json = (value: unknown): string =>
  `${text(
    JSON.stringify(value, (_, part: unknown) =>
      typeof part === 'string' ? Buffer.from(part).toString() : part,
    ),
  )}::jsonb`;

/** One value for all ids, so `pg_stat_statements` sees one statement. */
const list = (ids: readonly string[]): string =>
  `SELECT jsonb_array_elements_text(${json(ids)})`;

/** `'current'` when this transaction holds the row lock of its own limits. */
const LIMITS_SETTING = 'runcell_concurrency.limits';
const HAS_CURRENT_LIMITS = `current_setting('${LIMITS_SETTING}', true) = 'current'`;

/**
 * When the database got the message. Not `now()`: an application can return a
 * client to the pool in an open transaction, whose `now()` is long ago. Then
 * a lease would look longer than it is.
 */
const NOW = 'statement_timestamp()';

const LEFT_MS = `(extract(epoch from (lease_expires_at - ${NOW})) * 1000)::float8`;
const WAITED_MS = `(extract(epoch from (${NOW} - enqueued_at)) * 1000)::float8`;

export interface NewEntry {
  id: string;
  workload: string;
  waitMs: number | undefined;
  requestId: string;
  runId: string;
  rootRunId: string;
  /** Goes before the entries that have not started. */
  isStarted: boolean;
}

/**
 * The key of the row in the table of the limiters that counts, by workload, how
 * many slots started runs got since the workload last started a new run. It is
 * read and written under the limiter's row lock. No other statement and no
 * older version uses it. No limiter can have a name with this prefix.
 */
const countKey = (name: string): string => `${COUNT_KEY_PREFIX}${name}`;
export const COUNT_KEY_PREFIX = 'runcell:started-in-a-row:';

/** After how many slots in a row for started runs a new run gets one. */
const MAX_STARTED_IN_A_ROW = 9;

/**
 * Below each `seq` that the table gives. Older versions, which only know
 * `ORDER BY seq`, then also serve started entries first.
 */
const STARTED_SEQ_BASE = '-4611686018427387904';

export function limiterStatements(options: {
  /** The tables as SQL identifiers, and the name of the index. */
  tables: { limiters: string; entries: string; index: string };
  name: string;
  fingerprint: string;
  limits: ResolvedConcurrencyLimits;
  leaseTtlMs: number;
  queueEntryTtlMs: number;
  /** The order `'started-first'`. Without it, no statement depends on it. */
  isStartedFirst?: boolean;
}) {
  const { limits, leaseTtlMs, queueEntryTtlMs, isStartedFirst } = options;
  const { limiters, entries, index } = options.tables;
  const name = text(options.name);
  const fingerprint = text(options.fingerprint);
  const count = text(countKey(options.name));

  /** Add requests. `isStarted` gives them a `seq` before all new runs. */
  const insert = (added: readonly NewEntry[], isStarted: boolean): string => {
    const rows = added.map(({ isStarted: _, ...entry }) => entry);
    // The TTL of an entry starts after the wait for the row lock. The
    // conflict is a repeated message whose first answer was lost.
    return `INSERT INTO ${entries}
             (id, limiter, workload, state, enqueued_at, wait_deadline, heartbeat_expires_at, request_id, run_id, root_run_id${isStarted ? ', seq' : ''})
           ${isStarted ? 'OVERRIDING SYSTEM VALUE ' : ''}SELECT entry->>'id', ${name}, entry->>'workload', 'waiting', ${NOW},
             ${NOW} + (entry->>'waitMs')::float8 * interval '1 millisecond',
             clock_timestamp() + ${interval(queueEntryTtlMs)},
             entry->>'requestId', entry->>'runId', entry->>'rootRunId'${
               isStarted
                 ? `, position + coalesce((SELECT max(seq) FROM ${entries} WHERE limiter = ${name} AND state = 'waiting' AND seq < 0), ${STARTED_SEQ_BASE})`
                 : ''
             }
           FROM jsonb_array_elements(${json(rows)}) WITH ORDINALITY AS added (entry, position)
           WHERE ${HAS_CURRENT_LIMITS} ORDER BY position
           ON CONFLICT (id) DO NOTHING`;
  };

  return {
    lockSchema: (prefix: string) =>
      `SELECT pg_advisory_xact_lock(hashtext(${text(`runcell-concurrency-schema:${prefix}`)}))`,

    /**
     * `exist`: whether the tables and the index are there. The index is always
     * in the schema of its table, which can be anywhere on the `search_path`.
     * `lock_timeout`: the setting of the application in ms. Takes no lock.
     */
    probe: `SELECT to_regclass(${text(limiters)}) IS NOT NULL AND EXISTS (
        SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = to_regclass(${text(entries)}) AND c.relname = ${text(index)} AND i.indisvalid
      ) AS exist, (
        SELECT setting::float8 FROM pg_settings WHERE name = 'lock_timeout'
      ) AS lock_timeout`,

    /** Wait for a lock for at most `ms`, or less if the application set less. */
    limitLockWait: (ms: number) =>
      `SELECT set_config('lock_timeout', CASE
         WHEN current_setting('lock_timeout')::interval > interval '0' AND current_setting('lock_timeout')::interval < ${interval(ms)}
         THEN current_setting('lock_timeout') ELSE '${ms}' END, true)`,

    /**
     * Take the limiter's row lock. The lock statement returns `limits`:
     * `'current'` or `'other'`, or no row with `skipLocked` when another
     * worker is already allocating.
     */
    lock({ skipLocked = false, replace = false } = {}): string[] {
      const statements = [
        `INSERT INTO ${limiters} (limiter, fingerprint) VALUES (${name}, ${fingerprint}) ON CONFLICT (limiter) DO NOTHING`,
        // Its own statement: the next ones must see the grants that other
        // workers committed while this one waited for the lock.
        `SELECT set_config('${LIMITS_SETTING}', CASE WHEN ${
          replace ? 'true' : `fingerprint = ${fingerprint}`
        } THEN 'current' ELSE 'other' END, true) AS limits FROM (SELECT fingerprint FROM ${limiters} WHERE limiter = ${name} FOR UPDATE${
          skipLocked ? ' SKIP LOCKED' : ''
        }) held`,
      ];
      if (replace) {
        statements.push(
          `UPDATE ${limiters} SET fingerprint = ${fingerprint}, updated_at = ${NOW}
           WHERE limiter = ${name} AND fingerprint <> ${fingerprint} AND ${HAS_CURRENT_LIMITS}`,
        );
      }
      return statements;
    },

    /** Return slots. */
    release: (ids: readonly string[]) =>
      `DELETE FROM ${entries} WHERE id IN (${list(ids)}) AND limiter = ${name} AND state = 'granted'`,

    /** Remove queue entries, or return grants that raced the cancellation. */
    cancel: (ids: readonly string[]) =>
      `DELETE FROM ${entries} WHERE id IN (${list(ids)})`,

    /**
     * Purge, expire, add `added`, and grant. Does nothing without the lock
     * and the current limits. The last statement returns the grants.
     *
     * The requests in `added` are still present, so they can take a free slot
     * even if their wait limit passed before the allocation.
     */
    allocate(
      added: readonly NewEntry[] = [],
      { relaxCommit = false } = {},
    ): string[] {
      const statements = [
        `DELETE FROM ${entries} WHERE limiter = ${name} AND state = 'granted' AND lease_expires_at <= ${NOW} AND ${HAS_CURRENT_LIMITS}`,
        // Queue entries of crashed or departed workers.
        `DELETE FROM ${entries} WHERE limiter = ${name} AND state IN ('waiting', 'expired') AND heartbeat_expires_at <= ${NOW} AND ${HAS_CURRENT_LIMITS}`,
        // `clock_timestamp()`: after a long wait for the row lock, `NOW` can
        // be earlier than the deadline of a request that has already left.
        `UPDATE ${entries} SET state = 'expired' WHERE limiter = ${name} AND state = 'waiting' AND wait_deadline <= clock_timestamp() AND ${HAS_CURRENT_LIMITS}`,
      ];
      if (isStartedFirst) {
        for (const isStarted of [true, false]) {
          const group = added.filter(entry => entry.isStarted === isStarted);
          if (group.length > 0) statements.push(insert(group, isStarted));
        }
      } else if (added.length > 0) {
        statements.push(insert(added, false));
      }

      const workloads = Object.entries(limits.workloads).map(
        ([workload, { reserved, maxConcurrent, priority }]) =>
          `(${text(workload)}, ${number(reserved)}, ${number(maxConcurrent)}, ${number(priority)})`,
      );
      // The slots that are free, by workload. `shared` is the capacity that no
      // reservation needs. It is below zero when other limits allowed more
      // slots.
      const room = `active AS (
            SELECT workload, count(*)::float8 AS n FROM ${entries}
            WHERE limiter = ${name} AND state = 'granted' GROUP BY workload
          ), room AS (
            SELECT w.workload, w.priority, w.ceiling - coalesce(a.n, 0) AS free,
              greatest(w.reserved - coalesce(a.n, 0), 0) AS reserved
            FROM (VALUES ${workloads.join(', ')}) AS w (workload, reserved, ceiling, priority)
            LEFT JOIN active a ON a.workload = w.workload
          ), capacity AS (
            SELECT total, ${number(limits.maxConcurrent)} - total - (SELECT sum(reserved) FROM room) AS shared
            FROM (SELECT coalesce(sum(n), 0) AS total FROM active) t
          )`;
      const isWaiting = `limiter = ${name} AND state = 'waiting' AND ${HAS_CURRENT_LIMITS}
              AND (SELECT total FROM capacity) < ${number(limits.maxConcurrent)}`;
      const lease = `state = 'granted', lease_expires_at = clock_timestamp() + ${interval(leaseTtlMs)}, wait_deadline = NULL`;
      // The rules of `selectConcurrencyGrants`. A grant within the workload's
      // own reservation does not change `shared`, so each workload's first
      // waiting requests get these grants, and the others compete for `shared`
      // by priority and age.
      const byArrival = `UPDATE ${entries}
        SET ${lease}
        WHERE state = 'waiting' AND id IN (
          WITH ${room}, queue AS (
            SELECT id, workload, seq, row_number() OVER (PARTITION BY workload ORDER BY seq) AS position
            FROM ${entries}
            WHERE ${isWaiting}
          ), candidate AS (
            SELECT q.id, q.seq, r.priority, q.position <= r.reserved + least(c.shared, 0) AS is_reserved
            FROM queue q JOIN room r ON r.workload = q.workload CROSS JOIN capacity c
            WHERE q.position <= r.free
          )
          SELECT id FROM (
            SELECT id, is_reserved, row_number() OVER (PARTITION BY is_reserved ORDER BY priority DESC, seq) AS position
            FROM candidate
          ) ranked WHERE is_reserved OR position <= (SELECT shared FROM capacity)
        )
        RETURNING id, ${LEFT_MS} AS ttl_ms`;
      // The same, but `rank` has the order of `inGrantOrder` instead of the
      // age, and `counted` stores the slots in a row after these grants.
      const placement = `${room}, series AS (
            SELECT workload, priority, coalesce(((
              SELECT fingerprint::jsonb FROM ${limiters} WHERE limiter = ${count}
            )->>workload)::int, 0) AS in_a_row FROM room
          ), waiting AS (
            SELECT e.id, e.workload, e.seq, e.seq < 0 AS is_started, s.priority, s.in_a_row
            FROM ${entries} e JOIN series s ON s.workload = e.workload
            WHERE ${isWaiting}
          ), placed AS (
            SELECT *, CASE WHEN is_started
              THEN row_number() OVER (PARTITION BY priority, is_started ORDER BY seq)
              ELSE least(
                greatest(${MAX_STARTED_IN_A_ROW} - in_a_row, 0) + ${MAX_STARTED_IN_A_ROW} * (row_number() OVER (PARTITION BY workload, is_started ORDER BY seq) - 1),
                count(*) FILTER (WHERE is_started) OVER (PARTITION BY priority)
              ) END AS place
            FROM waiting
          ), ranked AS (
            SELECT *, row_number() OVER (ORDER BY priority DESC, place, is_started DESC, seq) AS rank FROM placed
          ), queue AS (
            SELECT *, row_number() OVER (PARTITION BY workload ORDER BY rank) AS position FROM ranked
          ), candidate AS (
            SELECT q.id, q.workload, q.is_started, q.rank, q.position <= r.reserved + least(c.shared, 0) AS is_reserved
            FROM queue q JOIN room r ON r.workload = q.workload CROSS JOIN capacity c
            WHERE q.position <= r.free
          ), chosen AS (
            SELECT * FROM (
              SELECT *, row_number() OVER (PARTITION BY is_reserved ORDER BY rank) AS position FROM candidate
            ) c WHERE is_reserved OR position <= (SELECT shared FROM capacity)
          ), counted AS (
            INSERT INTO ${limiters} AS stored (limiter, fingerprint)
            SELECT ${count}, jsonb_object_agg(workload, least(in_a_row + started, ${MAX_STARTED_IN_A_ROW}))::text FROM (
              SELECT s.workload, CASE WHEN n.rank IS NULL THEN s.in_a_row ELSE 0 END AS in_a_row,
                (SELECT count(*) FROM chosen WHERE is_started AND rank > coalesce(n.rank, 0)) AS started
              FROM series s LEFT JOIN (
                SELECT workload, max(rank) AS rank FROM chosen WHERE NOT is_started GROUP BY workload
              ) n ON n.workload = s.workload
            ) rows WHERE EXISTS (SELECT 1 FROM chosen)
            HAVING count(*) > 0
            ON CONFLICT (limiter) DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = ${NOW}
            WHERE stored.fingerprint <> excluded.fingerprint
          )`;
      const byStart = `UPDATE ${entries} SET ${lease}
        WHERE state = 'waiting' AND id IN (SELECT id FROM chosen)
        RETURNING id, ${LEFT_MS} AS ttl_ms`;
      // PostgreSQL takes a write in a WITH clause only at the top level.
      const top = isStartedFirst ? `${placement}, ` : '';
      const grant = isStartedFirst ? byStart : byArrival;
      statements.push(
        // Only a grant must survive a database crash. All other checks commit
        // without a wait for the disk (`synchronous_commit`), so a slow disk
        // does not extend their locks, which other workers wait for.
        relaxCommit
          ? `WITH ${top}granted AS (${grant}), commit_mode AS (
               SELECT set_config('synchronous_commit',
                 CASE WHEN EXISTS (SELECT 1 FROM granted) THEN current_setting('synchronous_commit') ELSE 'off' END, true)
             )
             SELECT id, ttl_ms FROM commit_mode LEFT JOIN granted ON true`
          : `${isStartedFirst ? `WITH ${placement} ` : ''}${grant}`,
      );
      return statements;
    },

    /**
     * Remove the newest of the requests in `ids` that the queue has no room for.
     * The `seq` of started entries does not tell when they arrived, but `ids` is
     * in the order of arrival.
     */
    enforceMaxQueued: (ids: readonly string[], maxQueued: number) =>
      `DELETE FROM ${entries} WHERE id IN (
         SELECT id FROM ${entries} ${
           isStartedFirst
             ? `JOIN jsonb_array_elements_text(${json(ids)}) WITH ORDINALITY AS added (added_id, position) ON added_id = id WHERE state = 'waiting' ORDER BY position DESC`
             : `WHERE id IN (${list(ids)}) AND state = 'waiting' ORDER BY seq DESC`
         }
         LIMIT greatest(0, (SELECT count(*) FROM ${entries} WHERE limiter = ${name} AND state = 'waiting') - ${maxQueued})
       )`,

    entries: (ids: readonly string[]) =>
      `SELECT id, state, ${LEFT_MS} AS ttl_ms, ${WAITED_MS} AS wait_ms FROM ${entries} WHERE id IN (${list(ids)})`,

    /**
     * Read queue entries, keep the waiting ones alive, and delete the expired
     * ones. One statement, so it deletes only what it returns as expired.
     *
     * An allocator can wait for these rows, so never wait for a row here:
     * `SKIP LOCKED` rules out a deadlock. A heartbeat is written when less
     * than the TTL is left and adds a tenth, so most checks write nothing and
     * no entry expires sooner than the TTL after a check.
     */
    check: (ids: readonly string[]) =>
      `WITH checked AS (
         SELECT id, state, lease_expires_at, enqueued_at FROM ${entries} WHERE id IN (${list(ids)})
       ), heartbeat AS (
         UPDATE ${entries} SET heartbeat_expires_at = ${NOW} + ${interval(queueEntryTtlMs)} * 1.1
         WHERE id IN (
           SELECT id FROM ${entries}
           WHERE id IN (SELECT id FROM checked WHERE state = 'waiting')
             AND state = 'waiting' AND heartbeat_expires_at < ${NOW} + ${interval(queueEntryTtlMs)}
           FOR UPDATE SKIP LOCKED
         )
       ), expired AS (
         DELETE FROM ${entries} WHERE id IN (
           SELECT id FROM ${entries}
           WHERE id IN (SELECT id FROM checked WHERE state = 'expired')
           FOR UPDATE SKIP LOCKED
         )
       )
       SELECT id, state, ${LEFT_MS} AS ttl_ms, ${WAITED_MS} AS wait_ms FROM checked`,

    /**
     * Renew slots. Returns the valid ones; `ttl_ms` is null for a slot whose
     * row another transaction holds. `SKIP LOCKED`: an allocator that purges
     * expired slots could otherwise deadlock with this statement.
     */
    renew: (ids: readonly string[]) =>
      `WITH valid AS (
         SELECT id FROM ${entries}
         WHERE id IN (${list(ids)}) AND limiter = ${name} AND state = 'granted' AND lease_expires_at > ${NOW}
         FOR UPDATE SKIP LOCKED
       ), renewed AS (
         UPDATE ${entries} e SET lease_expires_at = clock_timestamp() + ${interval(leaseTtlMs)}
         FROM valid WHERE e.id = valid.id
         RETURNING e.id, (extract(epoch from (e.lease_expires_at - ${NOW})) * 1000)::float8 AS ttl_ms
       )
       SELECT e.id, e.workload, r.ttl_ms FROM ${entries} e LEFT JOIN renewed r ON r.id = e.id
       WHERE e.id IN (${list(ids)}) AND e.limiter = ${name} AND e.state = 'granted' AND e.lease_expires_at > ${NOW}`,

    stats: `SELECT workload, state, count(*)::int AS n FROM ${entries}
      WHERE limiter = ${name} AND (
        (state = 'granted' AND lease_expires_at > ${NOW}) OR
        (state = 'waiting' AND heartbeat_expires_at > ${NOW} AND (wait_deadline IS NULL OR wait_deadline > ${NOW}))
      )
      GROUP BY workload, state`,
  };
}
