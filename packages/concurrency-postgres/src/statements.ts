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
 * The `seq` of a started entry. It is negative, so it goes before all others,
 * also for workers of older versions, which only know `ORDER BY seq`. The clock
 * is read under the limiter's row lock, so these entries keep the order of
 * their arrival. In nanoseconds, so that `position` never reaches the next
 * microsecond.
 */
const STARTED_SEQ = `(extract(epoch from clock_timestamp()) * 1000000)::bigint * 1000 + position - 4611686018427387904`;

export function limiterStatements(options: {
  /** The tables as SQL identifiers, and the name of the index. */
  tables: { limiters: string; entries: string; index: string };
  name: string;
  fingerprint: string;
  limits: ResolvedConcurrencyLimits;
  leaseTtlMs: number;
  queueEntryTtlMs: number;
}) {
  const { limits, leaseTtlMs, queueEntryTtlMs } = options;
  const { limiters, entries, index } = options.tables;
  const name = text(options.name);
  const fingerprint = text(options.fingerprint);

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
      {
        relaxCommit = false,
        newRunNext = [],
      }: {
        relaxCommit?: boolean;
        /** The workloads whose oldest new run goes before started ones. */
        newRunNext?: readonly string[];
      } = {},
    ): string[] {
      const statements = [
        `DELETE FROM ${entries} WHERE limiter = ${name} AND state = 'granted' AND lease_expires_at <= ${NOW} AND ${HAS_CURRENT_LIMITS}`,
        // Queue entries of crashed or departed workers.
        `DELETE FROM ${entries} WHERE limiter = ${name} AND state IN ('waiting', 'expired') AND heartbeat_expires_at <= ${NOW} AND ${HAS_CURRENT_LIMITS}`,
        // `clock_timestamp()`: after a long wait for the row lock, `NOW` can
        // be earlier than the deadline of a request that has already left.
        `UPDATE ${entries} SET state = 'expired' WHERE limiter = ${name} AND state = 'waiting' AND wait_deadline <= clock_timestamp() AND ${HAS_CURRENT_LIMITS}`,
      ];
      for (const isStarted of [true, false]) {
        const group = added.filter(entry => entry.isStarted === isStarted);
        if (group.length === 0) continue;
        // The TTL of an entry starts after the wait for the row lock. The
        // conflict is a repeated message whose first answer was lost.
        statements.push(
          `INSERT INTO ${entries}
             (id, limiter, workload, state, enqueued_at, wait_deadline, heartbeat_expires_at, request_id, run_id, root_run_id${isStarted ? ', seq' : ''})
           ${isStarted ? 'OVERRIDING SYSTEM VALUE ' : ''}SELECT entry->>'id', ${name}, entry->>'workload', 'waiting', ${NOW},
             ${NOW} + (entry->>'waitMs')::float8 * interval '1 millisecond',
             clock_timestamp() + ${interval(queueEntryTtlMs)},
             entry->>'requestId', entry->>'runId', entry->>'rootRunId'${isStarted ? `, ${STARTED_SEQ}` : ''}
           FROM jsonb_array_elements(${json(group)}) WITH ORDINALITY AS added (entry, position)
           WHERE ${HAS_CURRENT_LIMITS} ORDER BY position
           ON CONFLICT (id) DO NOTHING`,
        );
      }

      const workloads = Object.entries(limits.workloads).map(
        ([workload, { reserved, maxConcurrent, priority }]) =>
          `(${text(workload)}, ${number(reserved)}, ${number(maxConcurrent)}, ${number(priority)})`,
      );
      // The rules of `selectConcurrencyGrants`. `shared` is the capacity that
      // no reservation needs. A grant within the workload's own reservation
      // does not change it, so each workload's first waiting requests get
      // these grants, and the others compete for `shared` by priority and
      // age. `shared` is below zero when other limits allowed more slots.
      // `turn` has the oldest new run of each workload in `newRunNext`.
      const hasTurn = newRunNext.length > 0;
      const turn = hasTurn
        ? `turn AS (
            SELECT DISTINCT ON (workload) id AS turn_id FROM ${entries}
            WHERE limiter = ${name} AND state = 'waiting' AND seq > 0 AND workload IN (${list(newRunNext)})
            ORDER BY workload, seq
          ), `
        : '';
      const order = hasTurn ? 'turn_id IS NULL, seq' : 'seq';
      const grant = `UPDATE ${entries}
        SET state = 'granted', lease_expires_at = clock_timestamp() + ${interval(leaseTtlMs)}, wait_deadline = NULL
        WHERE state = 'waiting' AND id IN (
          WITH active AS (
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
          ), ${turn}queue AS (
            SELECT id, workload, seq, ${hasTurn ? 'turn_id, ' : ''}row_number() OVER (PARTITION BY workload ORDER BY ${order}) AS position
            FROM ${entries}${hasTurn ? ' LEFT JOIN turn ON turn_id = id' : ''}
            WHERE limiter = ${name} AND state = 'waiting' AND ${HAS_CURRENT_LIMITS}
              AND (SELECT total FROM capacity) < ${number(limits.maxConcurrent)}
          ), candidate AS (
            SELECT q.id, q.seq, ${hasTurn ? 'q.turn_id, ' : ''}r.priority, q.position <= r.reserved + least(c.shared, 0) AS is_reserved
            FROM queue q JOIN room r ON r.workload = q.workload CROSS JOIN capacity c
            WHERE q.position <= r.free
          )
          SELECT id FROM (
            SELECT id, is_reserved, row_number() OVER (PARTITION BY is_reserved ORDER BY priority DESC, ${order}) AS position
            FROM candidate
          ) ranked WHERE is_reserved OR position <= (SELECT shared FROM capacity)
        )
        RETURNING id, workload, seq < 0 AS is_started, ${LEFT_MS} AS ttl_ms`;
      statements.push(
        // Only a grant must survive a database crash. All other checks commit
        // without a wait for the disk (`synchronous_commit`), so a slow disk
        // does not extend their locks, which other workers wait for.
        relaxCommit
          ? `WITH granted AS (${grant}), commit_mode AS (
               SELECT set_config('synchronous_commit',
                 CASE WHEN EXISTS (SELECT 1 FROM granted) THEN current_setting('synchronous_commit') ELSE 'off' END, true)
             )
             SELECT id, workload, is_started, ttl_ms FROM commit_mode LEFT JOIN granted ON true`
          : grant,
      );
      return statements;
    },

    /**
     * Remove the last of the requests in `ids` that the queue has no room for.
     * Not by `seq`, which does not tell when a started entry arrived.
     */
    enforceMaxQueued: (ids: readonly string[], maxQueued: number) =>
      `DELETE FROM ${entries} WHERE id IN (
         SELECT id FROM ${entries} JOIN jsonb_array_elements_text(${json(ids)}) WITH ORDINALITY AS added (added_id, position) ON added_id = id
         WHERE state = 'waiting' ORDER BY position DESC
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
