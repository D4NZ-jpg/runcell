import { createHash } from 'node:crypto';
import { postgresConcurrencySchemaSql } from '@runcell/postgres-concurrency';
import {
  postgresCredentialStoreSql,
  type PostgresClient,
  type PostgresPool,
} from '@runcell/postgres-credentials';
import type { QuotaAlert } from './alerts.js';
import {
  REJECTIONS_WINDOW_SECONDS,
  STARTS_WINDOW_SECONDS,
  type Counter,
} from './counters.js';
import type { AccountOwnLimits, CheckFailureKind } from './protocol.js';
import type { StoredWindow } from './quota.js';

export interface AccountRow {
  id: string;
  provider: string;
  name: string;
  /** Hash of the provider account id. */
  identity: string;
  /** Reference of the caller that imported the account. */
  externalId: string | null;
  plan: string | null;
  /** The window that `quota` reports. Older processes write only this. */
  quotaUsedPercent: number | null;
  quotaStartsAt: Date | null;
  quotaResetsAt: Date | null;
  /** `null` on rows written by 0.1.0. */
  quotaWindows: StoredWindow[] | null;
  /** The thresholds announced for each window. `null` before the first. */
  quotaAlerts: QuotaAlert[] | null;
  exhaustedUntil: Date | null;
  /** The provider asked to slow down. */
  pausedUntil: Date | null;
  /** Someone paused the account. Runs never use it until then. */
  adminPausedUntil: Date | null;
  loginLostAt: Date | null;
  /** Changes with every reconnect. */
  loginVersion: number;
  unreadableAt: Date | null;
  disabledAt: Date | null;
  disabledReason: string | null;
  refreshedAt: Date | null;
  checkedAt: Date | null;
  /** The account's own limit, or `null` for the common one. */
  maxConcurrent: number | null;
  requestsPerMinute: number | null;
  /** Requests that started. */
  starts: Counter;
  /** `429` responses. */
  rejections: Counter;
  checkFailedAt: Date | null;
  checkFailure: CheckFailureKind | null;
  /** Runs that hold the login, in all processes on this version. */
  leases: number;
}

/** An account, and where it was read. */
export interface LocatedAccountRow extends AccountRow {
  /**
   * The database and the tables. A pool can reach those of several tenants, for
   * example by the async context, and their accounts can have the same id.
   */
  home: string;
  /** The database and the table of the logins alone. */
  loginHome: string;
}

export interface TableOptions {
  table?: string | undefined;
  credentialsTable?: string | undefined;
  concurrencyTablePrefix?: string | undefined;
}

const DEFAULT_CONCURRENCY_PREFIX = 'runcell_concurrency';

function statements({
  table = 'runcell_accounts',
  credentialsTable,
}: TableOptions): string[] {
  return [
    postgresCredentialStoreSql(credentialsTable),
    `CREATE TABLE IF NOT EXISTS ${quote(table)} (
  id text PRIMARY KEY,
  provider text NOT NULL,
  name text NOT NULL,
  identity text NOT NULL,
  plan text,
  quota_used_percent double precision,
  quota_starts_at timestamptz,
  quota_resets_at timestamptz,
  exhausted_until timestamptz,
  paused_until timestamptz,
  next_request_at timestamptz,
  last_turn_at timestamptz,
  login_lost_at timestamptz,
  login_version integer NOT NULL DEFAULT 1,
  unreadable_at timestamptz,
  disabled_at timestamptz,
  disabled_reason text,
  announced text NOT NULL DEFAULT 'ready',
  refreshed_at timestamptz,
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  quota_windows jsonb,
  external_id text,
  max_concurrent integer,
  requests_per_minute double precision,
  workload_started_at jsonb,
  starts_at timestamptz,
  starts integer,
  starts_before integer,
  rejections_at timestamptz,
  rejections integer,
  rejections_before integer,
  quota_alerts jsonb,
  admin_paused_until timestamptz,
  check_failed_at timestamptz,
  check_failure text,
  leases integer NOT NULL DEFAULT 0,
  UNIQUE (provider, identity)
)`,
    `CREATE TABLE IF NOT EXISTS ${quote(`${table}_state`)} (
  key text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now()
)`,
  ];
}

/**
 * What 0.1.0 did not create. Old processes keep working: they never read or
 * write it. Each statement needs the table's owner, even when it changes
 * nothing, so `ensure` runs it only when `exists` finds nothing.
 */
function upgrades(
  table: string,
): { exists: { sql: string; params: string[] }; statement: string }[] {
  const column = (name: string) => ({
    sql: `SELECT 1 FROM pg_attribute
          WHERE attrelid = $1::regclass AND attname = $2 AND NOT attisdropped`,
    params: [quote(table), name],
  });
  const addColumn = (name: string, type: string) => ({
    exists: column(name),
    statement: `ALTER TABLE ${quote(table)} ADD COLUMN IF NOT EXISTS ${name} ${type}`,
  });
  const index = indexNameOf(table, 'external_id');
  return [
    addColumn('quota_windows', 'jsonb'),
    addColumn('external_id', 'text'),
    addColumn('max_concurrent', 'integer'),
    addColumn('requests_per_minute', 'double precision'),
    addColumn('workload_started_at', 'jsonb'),
    addColumn('starts_at', 'timestamptz'),
    addColumn('starts', 'integer'),
    addColumn('starts_before', 'integer'),
    addColumn('rejections_at', 'timestamptz'),
    addColumn('rejections', 'integer'),
    addColumn('rejections_before', 'integer'),
    {
      exists: column('quota_alerts'),
      statement: `ALTER TABLE ${quote(table)} ADD COLUMN IF NOT EXISTS quota_alerts jsonb`,
    },
    {
      exists: column('admin_paused_until'),
      statement: `ALTER TABLE ${quote(table)} ADD COLUMN IF NOT EXISTS admin_paused_until timestamptz`,
    },
    {
      exists: column('check_failed_at'),
      statement: `ALTER TABLE ${quote(table)} ADD COLUMN IF NOT EXISTS check_failed_at timestamptz`,
    },
    {
      exists: column('check_failure'),
      statement: `ALTER TABLE ${quote(table)} ADD COLUMN IF NOT EXISTS check_failure text`,
    },
    {
      exists: column('leases'),
      statement: `ALTER TABLE ${quote(table)} ADD COLUMN IF NOT EXISTS leases integer NOT NULL DEFAULT 0`,
    },
    {
      exists: {
        sql: `SELECT 1 FROM pg_index JOIN pg_class ON pg_class.oid = indexrelid
              WHERE indrelid = $1::regclass AND relname = $2`,
        params: [quote(table), index],
      },
      statement: `CREATE UNIQUE INDEX IF NOT EXISTS ${quote(index)}
  ON ${quote(table)} (provider, external_id) WHERE external_id IS NOT NULL`,
    },
  ];
}

/** The table definitions, for a migration when `ensureSchema` is `false`. */
export function accountsSql(options: TableOptions = {}): string {
  // An empty prefix means the default too, as in `createAccounts`.
  const prefix = options.concurrencyTablePrefix;
  return [
    ...statements(options),
    ...upgrades(options.table ?? 'runcell_accounts').map(
      ({ statement }) => statement,
    ),
    ...postgresConcurrencySchemaSql(prefix === '' ? undefined : prefix),
  ]
    .map(statement => `${statement};\n`)
    .join('\n');
}

/** Requests of one workload that hold a slot, or that wait for one. */
export interface SlotCount {
  workload: string;
  isGranted: boolean;
  n: number;
}

/** An entry that counts. Same predicate as the limiter's `stats()`. */
const LIVE_ENTRY_SQL = `(
  (state = 'granted' AND lease_expires_at > now()) OR
  (state = 'waiting' AND heartbeat_expires_at > now()
    AND (wait_deadline IS NULL OR wait_deadline > now()))
)`;

export function openDatabase({
  pool,
  ensureSchema,
  limited,
  ...tables
}: TableOptions & {
  pool: PostgresPool;
  ensureSchema: boolean;
  /** Whether accounts have limits, which need the limiter tables. */
  limited: boolean;
}) {
  const {
    table = 'runcell_accounts',
    credentialsTable,
    concurrencyTablePrefix: prefix = '',
  } = tables;
  // An empty prefix means the default too, as for each account's limiter.
  const concurrencyTablePrefix =
    prefix === '' ? DEFAULT_CONCURRENCY_PREFIX : prefix;
  const accounts = quote(table);
  const state = quote(`${table}_state`);
  const credentials = quote(credentialsTable ?? 'runcell_credentials');
  // Built here so that a prefix the limiter would reject fails at once.
  const limiterSchema = limited
    ? postgresConcurrencySchemaSql(concurrencyTablePrefix)
    : [];
  // The tables that the names lead to now, wherever they are in the search path.
  // Without the server's address: it can change, and then this process would
  // lose a login that it could not save.
  // A subquery, so that it runs once and not for each account.
  const homeOf = (names: string[]) => `(SELECT json_build_array(
    current_database(), ${names
      .map(name => `to_regclass('${name}')::oid::text`)
      .join(', ')})::text)`;
  const loginHome = homeOf([credentials]);
  const home = homeOf([
    accounts,
    credentials,
    ...(limited
      ? ['limiters', 'entries'].map(name =>
          quote(`${concurrencyTablePrefix}_${name}`),
        )
      : []),
  ]);
  let ensured: Promise<void> | undefined;

  /** Run a transaction that no other process runs at the same time. */
  const oneAtATime = async <T>(
    name: string,
    body: (client: PostgresClient) => Promise<T>,
  ): Promise<T> =>
    withClient(pool, async client => {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `runcell-accounts-${name}:${table}`,
      ]);
      const result = await body(client);
      await client.query('COMMIT');
      return result;
    });

  const ensure = () =>
    (ensured ??= (async () => {
      if (!ensureSchema) return;
      // `IF NOT EXISTS` is not safe when several processes create the same
      // table at once.
      await oneAtATime('schema', async client => {
        // @runcell/postgres-credentials creates its table under this lock as
        // well, keyed by the relation rather than by the option's spelling.
        const [name, schema = null] = (
          credentialsTable ?? 'runcell_credentials'
        )
          .split('.')
          .reverse();
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext(
  'runcell-credentials-schema:' || coalesce($1::name, current_schema()) || '.' || $2::name
))`,
          [schema, name],
        );
        for (const statement of statements(tables)) {
          await client.query(statement);
        }
        for (const { exists, statement } of upgrades(table)) {
          const { rows } = await client.query(exists.sql, exists.params);
          if (rows.length === 0) await client.query(statement);
        }
        if (!limited) return;
        // Once per process here, instead of once per account limiter. Other
        // limiters create the same tables under this lock of
        // `@runcell/postgres-concurrency`, which never takes ours, so the
        // two locks cannot deadlock.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `runcell-concurrency-schema:${concurrencyTablePrefix}`,
        ]);
        // Creating an index needs the owner of its table, also when it exists.
        // A role that only uses the tables must get past this.
        const {
          rows: [limiterTables],
        } = await client.query(
          `SELECT to_regclass($1::text) IS NOT NULL AND EXISTS (
             SELECT 1 FROM pg_index
             WHERE indrelid = to_regclass($2::text) AND NOT indisprimary
           ) AS exist`,
          ['limiters', 'entries'].map(name =>
            quote(`${concurrencyTablePrefix}_${name}`),
          ),
        );
        if (limiterTables?.exist) return;
        for (const statement of limiterSchema) {
          await client.query(statement);
        }
      });
    })().catch((error: unknown) => {
      ensured = undefined;
      throw error;
    }));

  const query = async (
    sql: string,
    params: readonly (string | number | null)[] = [],
  ) => {
    await ensure();
    const { rows } = await withClient(pool, client =>
      client.query(sql, params),
    );
    return rows;
  };

  /** Update one account. Returns whether a row changed. */
  const update = async (
    id: string,
    set: string,
    params: readonly (string | number | null)[] = [],
    where = 'true',
  ) => {
    const rows = await query(
      `UPDATE ${accounts} SET ${set} WHERE id = $1 AND ${where} RETURNING id`,
      [id, ...params],
    );
    return rows.length > 0;
  };

  return {
    /** The `loginHome` of the accounts that `accounts()` reads now. */
    async loginHome(): Promise<string> {
      const [row] = await query(`SELECT ${loginHome} AS login_home`);
      return String(row?.login_home);
    },

    async accounts(id?: string): Promise<LocatedAccountRow[]> {
      const rows = await query(
        `SELECT *, ${home} AS home, ${loginHome} AS login_home
         FROM ${accounts}
         ${id === undefined ? '' : 'WHERE id = $1'} ORDER BY name, id`,
        id === undefined ? [] : [id],
      );
      return rows.map(row => ({
        ...toRow(row),
        home: String(row.home),
        loginHome: String(row.login_home),
      }));
    },

    /**
     * Returns `false` when the provider account exists. Throws when
     * `externalId` belongs to another account.
     */
    /**
     * Add the account that `setAdding` announced. Taking the mark and adding
     * the row are one statement, so `deleteOrphanLogins` can never remove the
     * login of an account that is added at the same time. Returns `false` when
     * the provider account exists.
     */
    async addAccount(account: {
      id: string;
      provider: string;
      name: string;
      identity: string;
      plan: string | null;
      externalId?: string;
      /** Start disabled, with this reason. */
      disabled?: { reason: string | null };
    }): Promise<boolean> {
      const [counts] = await query(
        `WITH mark AS (
           DELETE FROM ${state} WHERE key = 'adding:' || $1::text RETURNING key
         ), added AS (
           INSERT INTO ${accounts}
             (id, provider, name, identity, plan, refreshed_at, external_id,
              disabled_at, disabled_reason)
           SELECT $1::text, $2::text, $3::text, $4::text, $5::text, now(),
                  $6::text, CASE WHEN $7::int = 1 THEN now() END, $8::text
           FROM mark
           ON CONFLICT (provider, identity) DO NOTHING RETURNING id
         )
         SELECT (SELECT count(*) FROM mark)::int AS marks,
                (SELECT count(*) FROM added)::int AS added`,
        [
          account.id,
          account.provider,
          account.name,
          account.identity,
          account.plan,
          account.externalId ?? null,
          account.disabled ? 1 : 0,
          account.disabled?.reason ?? null,
        ],
      );
      if (counts?.marks !== 1) {
        throw new Error('Adding the account took too long. Try again.');
      }
      return counts.added === 1;
    },

    /** Whether `error` says that another account has the external id. */
    isExternalIdTaken: (error: unknown): boolean =>
      error instanceof Error &&
      'code' in error &&
      error.code === '23505' &&
      'constraint' in error &&
      error.constraint === indexNameOf(table, 'external_id'),

    /** Returns `false` when the account has another external id. */
    setExternalId: (id: string, externalId: string) =>
      update(
        id,
        'external_id = $2',
        [externalId],
        'external_id IS NULL OR external_id = $2',
      ),

    setQuota: (
      id: string,
      quota: {
        usedPercent: number | null;
        startsAt: Date | null;
        resetsAt: Date | null;
        windows: StoredWindow[];
        exhaustedUntil: Date | null;
        plan?: string;
      },
    ) =>
      update(
        id,
        `quota_used_percent = $2::float8, quota_resets_at = $3::timestamptz,
         exhausted_until = $4::timestamptz, plan = coalesce($5::text, plan),
         quota_starts_at = $6::timestamptz, quota_windows = $7::jsonb`,
        [
          quota.usedPercent,
          quota.resetsAt?.toISOString() ?? null,
          quota.exhaustedUntil?.toISOString() ?? null,
          quota.plan ?? null,
          quota.startsAt?.toISOString() ?? null,
          JSON.stringify(quota.windows),
        ],
      ),

    setPaused: (id: string, until: Date) =>
      update(id, 'paused_until = $2::timestamptz', [until.toISOString()]),

    /** Pause after a `429`, and count it. */
    setRejected: (id: string, until: Date) =>
      update(
        id,
        `paused_until = $2::timestamptz,
         ${counted('rejections', REJECTIONS_WINDOW_SECONDS)}`,
        [until.toISOString()],
      ),

    /** Returns whether the limits changed. */
    setLimits: (
      id: string,
      { maxConcurrent, requestsPerMinute }: AccountOwnLimits,
    ) =>
      update(
        id,
        'max_concurrent = $2::int, requests_per_minute = $3::float8',
        [maxConcurrent, requestsPerMinute],
        `max_concurrent IS DISTINCT FROM $2::int
         OR requests_per_minute IS DISTINCT FROM $3::float8`,
      ),

    /** Runs that hold or wait for a slot of each limiter, in one query. */
    async demands(limiters: readonly string[]): Promise<Map<string, number>> {
      const rows = await query(
        `SELECT limiter, count(*)::int AS n
         FROM ${quote(`${concurrencyTablePrefix}_entries`)}
         WHERE limiter IN (SELECT jsonb_array_elements_text($1::jsonb))
           AND ${LIVE_ENTRY_SQL}
         GROUP BY limiter`,
        [JSON.stringify(limiters)],
      );
      return new Map(rows.map(row => [String(row.limiter), Number(row.n)]));
    },

    /** The same runs for each workload and state, in one query. */
    async slotCounts(
      limiters: readonly string[],
    ): Promise<Map<string, SlotCount[]>> {
      const rows = await query(
        `SELECT limiter, workload, state, count(*)::int AS n
         FROM ${quote(`${concurrencyTablePrefix}_entries`)}
         WHERE limiter IN (SELECT jsonb_array_elements_text($1::jsonb))
           AND ${LIVE_ENTRY_SQL}
         GROUP BY limiter, workload, state`,
        [JSON.stringify(limiters)],
      );
      const counts = new Map<string, SlotCount[]>();
      for (const row of rows) {
        const limiter = String(row.limiter);
        const ofLimiter = counts.get(limiter) ?? [];
        counts.set(limiter, ofLimiter);
        ofLimiter.push({
          workload: String(row.workload),
          isGranted: row.state === 'granted',
          n: Number(row.n),
        });
      }
      return counts;
    },

    /** Pause until `until`. `null` resumes, ending a provider's pause too. */
    setAdminPaused: (id: string, until: Date | null) =>
      until === null
        ? update(id, 'admin_paused_until = NULL, paused_until = NULL')
        : update(id, 'admin_paused_until = $2::timestamptz', [
            until.toISOString(),
          ]),

    setName: (id: string, name: string) => update(id, 'name = $2', [name]),

    /**
     * Change the alerts that were sent, under a lock on the account. Returns
     * what `fn` returned with the change, or `undefined` when it made none.
     */
    async updateQuotaAlerts<T>(
      id: string,
      fn: (row: AccountRow) => { next: QuotaAlert[]; result: T } | undefined,
    ): Promise<T | undefined> {
      await ensure();
      return oneAtATime(`alerts-${id}`, async client => {
        const { rows } = await client.query(
          `SELECT * FROM ${accounts} WHERE id = $1`,
          [id],
        );
        const row = rows[0] && toRow(rows[0]);
        const change = row && fn(row);
        if (!change) return undefined;
        await client.query(
          `UPDATE ${accounts} SET quota_alerts = $2::jsonb WHERE id = $1`,
          [id, JSON.stringify(change.next)],
        );
        return change.result;
      });
    },

    /** A run took the login (`1`) or gave it back (`-1`). */
    countLease: (id: string, change: 1 | -1) =>
      update(id, 'leases = greatest(leases + $2::int, 0)', [change]),

    /**
     * Delete the account named `name` with its login, unless runs hold the
     * login of an enabled account. Says why when nothing was deleted.
     */
    async removeAccount(
      id: string,
      name: string,
      credentialKey: string,
    ): Promise<'removed' | 'missing' | 'wrong_name' | 'in_use'> {
      await ensure();
      return oneAtATime(`remove-${id}`, async client => {
        const { rows } = await client.query(
          `DELETE FROM ${accounts}
           WHERE id = $1 AND name = $2 AND (disabled_at IS NOT NULL OR leases = 0)
           RETURNING provider`,
          [id, name],
        );
        if (rows.length === 0) {
          const [row] = (
            await client.query(`SELECT * FROM ${accounts} WHERE id = $1`, [id])
          ).rows;
          if (!row) return 'missing';
          return toRow(row).name === name ? 'in_use' : 'wrong_name';
        }
        await client.query(`DELETE FROM ${credentials} WHERE key = $1`, [
          credentialKey,
        ]);
        await client.query(
          `INSERT INTO ${state} (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`,
          [`removed:${rows[0]?.provider as string}`],
        );
        return 'removed';
      });
    },

    /**
     * Give the turn to the account of `ids` that waited longest for one. The
     * lock makes each call see the turns that the calls before it gave.
     */
    async takeTurn(provider: string, ids: string[]) {
      await ensure();
      return oneAtATime(`turn-${provider}`, async client => {
        const { rows } = await client.query(
          `UPDATE ${accounts} SET last_turn_at = clock_timestamp()
           WHERE id = (
             SELECT id FROM ${accounts}
             WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))
             ORDER BY last_turn_at NULLS FIRST, name, id LIMIT 1
           ) RETURNING id`,
          [JSON.stringify(ids)],
        );
        return rows[0]?.id as string | undefined;
      });
    },

    /**
     * Give the account's next start time to the caller. A pause moves it
     * back. `burstMs` is how far an idle account may fall behind. A workload
     * with a spacing of its own gets the account's time only once its last
     * start is that far back; before that, the caller waits for it and asks
     * again, so the account's times before it stay free for the others. The
     * caller also asks again when the workload became ready in the meantime.
     */
    async reserveStart(
      id: string,
      {
        spacingMs,
        burstMs,
        maxWaitMs,
        workload,
      }: {
        spacingMs: number;
        burstMs: number;
        maxWaitMs: number | undefined;
        workload: { name: string; spacingMs: number } | undefined;
      },
    ): Promise<{ waitMs: number; isReserved: boolean } | undefined> {
      const ms = (param: string) =>
        `(${param}::float8 * interval '1 millisecond')`;
      // `greatest` ignores nulls.
      const turnOf = (burst: string) =>
        `greatest(next_request_at, paused_until, now() - ${ms(burst)})`;
      const readyOf = (name: string, spacing: string) =>
        `((workload_started_at->>${name})::timestamptz + ${ms(spacing)})`;
      const isReadyOf = (turn: string, ready: string) =>
        `(${ready} IS NULL OR ${ready} <= greatest(${turn}, now()))`;
      const inBudgetOf = (turn: string, maxWait: string) =>
        `(${maxWait}::float8 IS NULL OR ${turn} <= now() + ${ms(maxWait)})`;
      const turn = turnOf('$3');
      const ready = readyOf('$5', '$6');
      // The workload's own time may lie within the burst, and then the
      // account's time is the one that is taken: nobody used the ones before.
      const [row] = await query(
        `UPDATE ${accounts} SET next_request_at = ${turn} + ${ms('$2')}${
          workload
            ? `, workload_started_at =
                 coalesce(workload_started_at, '{}'::jsonb)
                 || jsonb_build_object($5::text, greatest(${turn}, ${ready}))`
            : ''
        }
         WHERE id = $1 AND ${workload ? isReadyOf(turn, ready) : 'true'}
           AND ${inBudgetOf(turn, '$4')}
         RETURNING (extract(epoch from
           next_request_at - ${ms('$2')} - now()) * 1000)::float8 AS wait_ms`,
        [
          id,
          spacingMs,
          burstMs,
          maxWaitMs ?? null,
          ...(workload ? [workload.name, workload.spacingMs] : []),
        ],
      );
      if (row) {
        return { waitMs: Math.max(0, Number(row.wait_ms)), isReserved: true };
      }
      if (!workload) return undefined;
      const [state] = await query(
        `SELECT ${isReadyOf(turnOf('$2'), readyOf('$3', '$4'))} AS is_ready,
           ${inBudgetOf(turnOf('$2'), '$5')} AS in_budget,
           (extract(epoch from ${readyOf('$3', '$4')} - now()) * 1000)::float8
             AS wait_ms
         FROM ${accounts} WHERE id = $1`,
        [id, burstMs, workload.name, workload.spacingMs, maxWaitMs ?? null],
      );
      if (!state) return undefined;
      if (state.is_ready === true) {
        return state.in_budget === true
          ? { waitMs: 0, isReserved: false }
          : undefined;
      }
      const waitMs = Number(state.wait_ms);
      if (maxWaitMs !== undefined && waitMs > maxWaitMs) return undefined;
      return { waitMs, isReserved: false };
    },

    /** A request started. */
    countStart: (id: string) =>
      update(id, counted('starts', STARTS_WINDOW_SECONDS)),

    async ownLimits(id: string): Promise<AccountOwnLimits | undefined> {
      const [row] = await query(
        `SELECT max_concurrent, requests_per_minute FROM ${accounts} WHERE id = $1`,
        [id],
      );
      return (
        row && {
          maxConcurrent: row.max_concurrent as number | null,
          requestsPerMinute: row.requests_per_minute as number | null,
        }
      );
    },

    setLoginLost: (id: string, loginVersion: number) =>
      update(
        id,
        'login_lost_at = now()',
        [loginVersion],
        'login_version = $2::int AND login_lost_at IS NULL',
      ),

    setReconnected: (id: string, plan: string | null) =>
      update(
        id,
        `login_lost_at = NULL, unreadable_at = NULL, refreshed_at = now(),
         login_version = login_version + 1, plan = coalesce($2::text, plan)`,
        [plan],
      ),

    setRefreshed: (id: string) => update(id, 'refreshed_at = now()'),

    setUnreadable: (id: string) =>
      update(
        id,
        `unreadable_at = coalesce(unreadable_at, now()),
         check_failed_at = now(), check_failure = 'unreadable'`,
      ),

    setCheckFailed: (id: string, kind: CheckFailureKind) =>
      update(id, 'check_failed_at = now(), check_failure = $2', [kind]),

    /** The login was readable and the provider accepted it. */
    setChecked: (id: string) =>
      update(
        id,
        `checked_at = now(), unreadable_at = NULL,
         check_failed_at = NULL, check_failure = NULL`,
      ),

    /** Disable with a reason, or enable with `null`. */
    setDisabled: (id: string, reason: string | null) =>
      reason === null
        ? update(
            id,
            'disabled_at = NULL, disabled_reason = NULL',
            [],
            'disabled_at IS NOT NULL',
          )
        : update(
            id,
            'disabled_at = now(), disabled_reason = $2',
            [reason],
            'disabled_at IS NULL',
          ),

    /** Returns the previous state when this call changed it. */
    async setAnnounced(id: string, next: string): Promise<string | undefined> {
      const [row] = await query(
        `UPDATE ${accounts} AS a SET announced = $2
         FROM (SELECT id, announced FROM ${accounts} WHERE id = $1 FOR UPDATE) AS old
         WHERE a.id = old.id AND old.announced <> $2
         RETURNING old.announced AS previous`,
        [id, next],
      );
      return row?.previous as string | undefined;
    },

    /** Returns whether this call changed the state. */
    async setPoolEmpty(provider: string, isEmpty: boolean): Promise<boolean> {
      const rows = await query(
        isEmpty
          ? `INSERT INTO ${state} (key) VALUES ($1)
             ON CONFLICT (key) DO NOTHING RETURNING key`
          : `DELETE FROM ${state} WHERE key = $1 RETURNING key`,
        [`empty:${provider}`],
      );
      return rows.length > 0;
    },

    /** The providers that had an account removed at some time. */
    async providersWithRemovals(): Promise<string[]> {
      const rows = await query(
        `SELECT substr(key, 9) AS provider FROM ${state}
         WHERE key LIKE 'removed:%'`,
      );
      return rows.map(row => row.provider as string);
    },

    finishCheck: () =>
      query(
        `INSERT INTO ${state} (key) VALUES ('checked')
         ON CONFLICT (key) DO UPDATE SET at = now()`,
      ),

    async lastCheckedAt(): Promise<Date | null> {
      const [row] = await query(
        `SELECT at FROM ${state} WHERE key = 'checked'`,
      );
      return toDate(row?.at);
    },

    deleteCredentials: (key: string) =>
      query(`DELETE FROM ${credentials} WHERE key = $1`, [key]),

    deleteOldLogins: () =>
      query(
        `DELETE FROM ${credentials}
         WHERE key LIKE 'login:%' AND updated_at < now() - interval '1 hour'`,
      ),

    /** Remember that the account's login is saved before its row. */
    setAdding: (id: string) =>
      query(`INSERT INTO ${state} (key) VALUES ($1)`, [`adding:${id}`]),

    clearAdding: (id: string) =>
      query(`DELETE FROM ${state} WHERE key = $1`, [`adding:${id}`]),

    /**
     * Remove the logins that this table's accounts were never added for,
     * because the process lost the database between the two writes. Other
     * tables share the credentials table, so only `setAdding` names them. A
     * recent one may belong to a process that is still adding.
     */
    deleteOrphanLogins: () =>
      query(
        `WITH abandoned AS (
           DELETE FROM ${state}
           WHERE key LIKE 'adding:%' AND at < now() - interval '1 hour'
           RETURNING substr(key, 8) AS id
         )
         DELETE FROM ${credentials}
         WHERE key IN (SELECT 'account:' || id FROM abandoned)`,
      ),
  };
}

/**
 * Run `run` on a client of the pool, and roll back when it fails. The pool
 * does not listen for errors of a client that is checked out. Without a
 * listener, a connection that breaks would end the process.
 */
async function withClient<T>(
  pool: PostgresPool,
  run: (client: PostgresClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken ??= error;
  };
  // A listener that cannot be removed would stay on the pooled client.
  if (client.removeListener) client.on?.('error', onError);
  try {
    return await run(client);
  } catch (error) {
    // Fails on a broken connection, also before the client reports the error.
    await client.query('ROLLBACK').catch(onError);
    throw error;
  } finally {
    client.removeListener?.('error', onError);
    // With an error, the pool discards the client.
    client.release(broken);
  }
}

function toRow(row: Record<string, unknown>): AccountRow {
  return {
    id: row.id as string,
    provider: row.provider as string,
    name: row.name as string,
    identity: row.identity as string,
    externalId: row.external_id as string | null,
    plan: row.plan as string | null,
    quotaUsedPercent: row.quota_used_percent as number | null,
    quotaStartsAt: toDate(row.quota_starts_at),
    quotaResetsAt: toDate(row.quota_resets_at),
    // Missing until `accountsSql()` ran, so runs go on and `check()` reports it.
    quotaWindows:
      row.quota_windows == null
        ? null
        : (row.quota_windows as StoredWindow[]).map(window => ({
            ...window,
            startsAt: toDate(window.startsAt),
            resetsAt: toDate(window.resetsAt),
          })),
    quotaAlerts: row.quota_alerts as QuotaAlert[] | null,
    exhaustedUntil: toDate(row.exhausted_until),
    pausedUntil: toDate(row.paused_until),
    adminPausedUntil: toDate(row.admin_paused_until),
    loginLostAt: toDate(row.login_lost_at),
    loginVersion: row.login_version as number,
    unreadableAt: toDate(row.unreadable_at),
    disabledAt: toDate(row.disabled_at),
    disabledReason: row.disabled_reason as string | null,
    refreshedAt: toDate(row.refreshed_at),
    checkedAt: toDate(row.checked_at),
    maxConcurrent: row.max_concurrent as number | null,
    requestsPerMinute: row.requests_per_minute as number | null,
    starts: counterOf(row, 'starts'),
    rejections: counterOf(row, 'rejections'),
    checkFailedAt: toDate(row.check_failed_at),
    checkFailure: row.check_failure as CheckFailureKind | null,
    leases: row.leases as number,
  };
}

function counterOf(row: Record<string, unknown>, column: string): Counter {
  return {
    at: toDate(row[`${column}_at`]),
    current: Number(row[column] ?? 0),
    before: Number(row[`${column}_before`] ?? 0),
  };
}

/**
 * `SET` clauses that count one event in the buckets of `column`: this
 * bucket's count goes up, or a new bucket starts and the count of the
 * bucket before it is kept when that was the last one.
 */
function counted(column: string, seconds: number): string {
  const bucket = `to_timestamp(floor(extract(epoch from now()) / ${seconds}) * ${seconds})`;
  const isCurrent = `${column}_at = ${bucket}`;
  const isLast = `${column}_at = ${bucket} - interval '${seconds} seconds'`;
  return `${column}_at = ${bucket},
    ${column} = CASE WHEN ${isCurrent} THEN ${column} + 1 ELSE 1 END,
    ${column}_before = CASE WHEN ${isCurrent} THEN ${column}_before
      WHEN ${isLast} THEN ${column} ELSE 0 END`;
}

/** Some drivers return timestamps as strings. */
function toDate(value: unknown): Date | null {
  return value === null || value === undefined
    ? null
    : new Date(value as string | Date);
}

/** The table without its schema. */
function nameOf(table: string): string {
  return table.split('.').at(-1) ?? table;
}

/**
 * `<table>_<suffix>` within the 63 characters of a Postgres name. Postgres
 * would cut the suffix off, which can give the name of another relation.
 */
function indexNameOf(table: string, suffix: string): string {
  const name = nameOf(table);
  if (`${name}_${suffix}`.length <= 63) return `${name}_${suffix}`;
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 8);
  const head = name.slice(0, 63 - `_${hash}_${suffix}`.length);
  return `${head}_${hash}_${suffix}`;
}

function quote(table: string): string {
  const parts = table.split('.');
  if (
    parts.length > 2 ||
    parts.some(part => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part))
  ) {
    throw new Error(`Invalid table name ${JSON.stringify(table)}.`);
  }
  return parts.map(part => `"${part}"`).join('.');
}
