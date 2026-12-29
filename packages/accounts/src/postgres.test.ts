import { createPostgresConcurrencyLimiter } from '@runcell/postgres-concurrency';
import {
  createPostgresCredentialStore,
  type PostgresPool,
} from '@runcell/postgres-credentials';
import { describe, expect, it, vi } from 'vitest';
import { createAccounts, type AccountsOptions } from './accounts.js';
import { accountsSql } from './database.js';
import type { AccountsEvent } from './events.js';
import { LoginRejectedError } from './provider.js';
import { accountsSql010, createProvider, poolOf } from './testing.fixture.js';

/** Opt in with `RUNCELL_PG_TEST_URL`, like the other Postgres suites. */
const connectionString = process.env.RUNCELL_PG_TEST_URL;

describe.runIf(Boolean(connectionString))('on a real Postgres', () => {
  it('creates the tables once when many processes start together', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString, max: 40 });
    const prefix = `accounts_race_${Date.now()}`;
    try {
      for (let round = 0; round < 10; round += 1) {
        const table = `${prefix}_${round}`;
        const results = await Promise.allSettled(
          Array.from({ length: 12 }, () =>
            createAccounts({
              pool,
              encryptionKey: 'secret',
              table,
              credentialsTable: `${table}_c`,
            }).list(),
          ),
        );
        expect(results.filter(({ status }) => status === 'rejected')).toEqual(
          [],
        );
        await pool.query(
          `DROP TABLE "${table}", "${table}_c", "${table}_state"`,
        );
      }
    } finally {
      await pool.end();
    }
  }, 30_000);

  it('upgrades the table of 0.1.0 when many processes start together', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString, max: 40 });
    const table = `accounts_upgrade_${Date.now()}`;
    const columns = () =>
      pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = $1 AND column_name IN ('quota_windows', 'external_id',
           'quota_alerts', 'admin_paused_until', 'check_failed_at', 'check_failure',
           'leases')`,
        [table],
      );
    try {
      await pool.query(accountsSql010(table));
      await pool.query(
        `INSERT INTO "${table}" (id, provider, name, identity, quota_used_percent)
         VALUES ('a', 'fake', 'a', 'hash', 40)`,
      );
      expect((await columns()).rowCount).toBe(0);

      const results = await Promise.allSettled(
        Array.from({ length: 12 }, () =>
          createAccounts({
            pool,
            encryptionKey: 'secret',
            table,
            credentialsTable: `${table}_c`,
          }).list(),
        ),
      );
      expect(results.filter(({ status }) => status === 'rejected')).toEqual([]);
      expect((await columns()).rowCount).toBe(7);
      await expect(
        createAccounts({
          pool,
          encryptionKey: 'secret',
          table,
          credentialsTable: `${table}_c`,
        }).list(),
      ).resolves.toMatchObject({
        accounts: [
          { quota: { usedPercent: 40 }, quotas: [{ windowSeconds: null }] },
        ],
      });
      // The same external id twice is refused; `NULL` is not an id.
      await pool.query(
        `INSERT INTO "${table}" (id, provider, name, identity, external_id)
         VALUES ('b', 'fake', 'b', 'hash-b', NULL), ('c', 'fake', 'c', 'hash-c', 'x')`,
      );
      await expect(
        pool.query(
          `INSERT INTO "${table}" (id, provider, name, identity, external_id)
           VALUES ('d', 'fake', 'd', 'hash-d', 'x')`,
        ),
      ).rejects.toThrow(/unique/);
    } finally {
      await pool.query(
        `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state"`,
      );
      await pool.end();
    }
  }, 30_000);

  it.each([
    ['a short name', `accounts_role_${Date.now()}`],
    // Postgres cuts names after 63 characters: `<table>_state` becomes
    // `<table>_`, which `<table>_external_id` must not become as well.
    ['a name of 62 characters', `accounts_long_${Date.now()}`.padEnd(62, 'x')],
  ])(
    'starts on an upgraded table with %s as a role that owns nothing',
    async (_, table) => {
      const { default: pg } = await import('pg');
      const pool = new pg.Pool({ connectionString, max: 4 });
      const stamp = Date.now();
      const role = `accounts_app_${stamp}`;
      const tables = { table, credentialsTable: `accounts_c_${stamp}` };
      const url = new URL(connectionString ?? '');
      url.username = role;
      url.password = 'app';
      const appPool = new pg.Pool({ connectionString: url.href, max: 4 });
      let hasRole = false;
      try {
        await pool.query(accountsSql010(table));
        await createAccounts({
          pool,
          encryptionKey: 'secret',
          ...tables,
        }).list();
        const { rows: indexes } = await pool.query<{ indexdef: string }>(
          `SELECT indexdef FROM pg_indexes WHERE tablename = $1`,
          [table.slice(0, 63)],
        );
        expect(indexes.map(({ indexdef }) => indexdef)).toContainEqual(
          expect.stringContaining('(provider, external_id)'),
        );
        await pool.query(
          `INSERT INTO "${table}" (id, provider, name, identity, external_id)
           VALUES ('b', 'fake', 'b', 'hash-b', NULL), ('c', 'fake', 'c', 'hash-c', 'x')`,
        );
        await expect(
          pool.query(
            `INSERT INTO "${table}" (id, provider, name, identity, external_id)
             VALUES ('d', 'fake', 'd', 'hash-d', 'x')`,
          ),
        ).rejects.toThrow(/unique/);

        // As on 0.1.0: the role may create tables, but owns none.
        await pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'app'`);
        hasRole = true;
        await pool.query(`GRANT CREATE ON SCHEMA public TO "${role}"`);
        await pool.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE
           ON "${table}", "${tables.credentialsTable}", "${table}_state" TO "${role}"`,
        );
        await expect(
          createAccounts({
            pool: appPool,
            encryptionKey: 'secret',
            ...tables,
          }).list(),
        ).resolves.toMatchObject({ accounts: [{ name: 'b' }, { name: 'c' }] });

        // The same with limits, whose tables the owner created as well.
        const concurrencyTablePrefix = `accounts_l_${stamp}`;
        await pool.query(accountsSql({ ...tables, concurrencyTablePrefix }));
        await pool.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE
           ON "${concurrencyTablePrefix}_limiters", "${concurrencyTablePrefix}_entries" TO "${role}"`,
        );
        const limited = createAccounts({
          pool: appPool,
          encryptionKey: 'secret',
          ...tables,
          concurrencyTablePrefix,
          limits: { maxConcurrent: 1 },
        });
        await expect(limited.list()).resolves.toMatchObject({
          accounts: [{ name: 'b' }, { name: 'c' }],
        });
        await expect(limited.stats()).resolves.toMatchObject([
          { active: 0 },
          { active: 0 },
        ]);
      } finally {
        await appPool.end();
        await pool.query(
          `DROP TABLE IF EXISTS "${table}", "${tables.credentialsTable}", "${table}_state",
             "accounts_l_${stamp}_limiters", "accounts_l_${stamp}_entries"`,
        );
        if (hasRole) {
          await pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
        }
        await pool.end();
      }
    },
    30_000,
  );

  it('upgrades the table of 0.1.0 with accountsSql()', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString, max: 4 });
    const table = `accounts_sql_${Date.now()}`;
    const options = {
      table,
      credentialsTable: `${table}_c`,
      concurrencyTablePrefix: `${table}_l`,
    };
    try {
      await pool.query(accountsSql010(table));
      await pool.query(accountsSql(options));
      // Running the migration again changes nothing.
      await pool.query(accountsSql(options));
      await expect(
        createAccounts({
          pool,
          encryptionKey: 'secret',
          ensureSchema: false,
          ...options,
        }).list(),
      ).resolves.toMatchObject({ accounts: [] });
      const { rows } = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = $1`,
        [table],
      );
      expect(rows.map(({ indexname }) => indexname)).toContain(
        `${table}_external_id`,
      );
    } finally {
      await pool.query(
        `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state", "${table}_l_limiters", "${table}_l_entries"`,
      );
      await pool.end();
    }
  }, 30_000);

  it('creates the logins table once alongside a credential store', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString, max: 40 });
    const prefix = `accounts_store_race_${Date.now()}`;
    try {
      for (let round = 0; round < 10; round += 1) {
        const table = `${prefix}_${round}`;
        // 63 characters: Postgres truncates the accounts' longer spelling
        // to it, so both sides create the same relation.
        const credentialsTable = `${table}_c`.padEnd(63, 'x');
        const results = await Promise.allSettled([
          ...Array.from({ length: 6 }, () =>
            createAccounts({
              pool,
              encryptionKey: 'secret',
              table,
              credentialsTable: `${credentialsTable}x`,
            }).list(),
          ),
          ...Array.from({ length: 6 }, () =>
            createPostgresCredentialStore({
              pool,
              table: `public.${credentialsTable}`,
            }).withLock('k', () => Promise.resolve({ result: 0 })),
          ),
        ]);
        expect(results.filter(({ status }) => status === 'rejected')).toEqual(
          [],
        );
        await pool.query(
          `DROP TABLE "${table}", "${credentialsTable}", "${table}_state"`,
        );
      }
    } finally {
      await pool.end();
    }
  }, 30_000);

  it('leaves no login behind when a reconnect or an import loses the race with the removal', async () => {
    const { default: pg } = await import('pg');
    const poolA = new pg.Pool({ connectionString, max: 4 });
    const poolB = new pg.Pool({ connectionString, max: 4 });
    const table = `accounts_reconnect_${Date.now()}`;
    const fake = createProvider();
    const actor = 'dan';
    /** Runs once, after the next read of accounts by the first process. */
    let afterRead: (() => Promise<void>) | undefined;
    const watched: PostgresPool = {
      connect: async () => {
        const client = await poolA.connect();
        return {
          query: async (sql, params) => {
            const { rows } = await client.query<Record<string, unknown>>(sql, [
              ...(params ?? []),
            ]);
            if (afterRead && sql.includes(`FROM "${table}"`)) {
              const hook = afterRead;
              afterRead = undefined;
              await hook();
            }
            return { rows };
          },
          release: () => {
            client.release();
          },
        };
      },
    };
    const options = {
      encryptionKey: 'secret',
      providers: [fake.provider],
      table,
      credentialsTable: `${table}_c`,
    };
    const first = createAccounts({ pool: watched, ...options });
    const second = createAccounts({ pool: poolB, ...options });
    try {
      fake.approve('a');
      const added = await first.startLogin({}, { actor });
      const progress = await first.pollLogin(added.loginId, { actor });
      if (progress.status !== 'connected') throw new Error(progress.status);
      const { id, name } = progress.account;

      fake.approve('a');
      const { loginId } = await first.startLogin({ accountId: id }, { actor });
      afterRead = async () => {
        await second.remove(id, { actor, confirm: name });
      };
      await expect(first.pollLogin(loginId, { actor })).resolves.toEqual({
        status: 'failed',
        reason: 'unknown',
      });
      await expect(second.list()).resolves.toMatchObject({ accounts: [] });
      const logins = async () => {
        const { rows } = await poolB.query<{ key: string }>(
          `SELECT key FROM "${table}_c" WHERE key LIKE 'account:%'`,
        );
        return rows;
      };
      await expect(logins()).resolves.toEqual([]);

      const login = { name, credential: fake.issue('a') };
      const imported = await first.importAccount(login, { actor });
      afterRead = async () => {
        await second.remove(imported.account.id, { actor, confirm: name });
      };
      const again = await first.importAccount(login, {
        actor,
        replaceLogin: true,
      });
      expect(again.created).toBe(true);
      await expect(logins()).resolves.toEqual([
        { key: `account:${again.account.id}` },
      ]);
    } finally {
      await poolB.query(
        `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state"`,
      );
      await Promise.all([poolA.end(), poolB.end()]);
    }
  }, 30_000);

  it('creates the limiter tables once when accounts and other limiters start together', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString, max: 40 });
    const prefix = `accounts_limiter_race_${Date.now()}`;
    try {
      for (let round = 0; round < 10; round += 1) {
        const limiters = `${prefix}_${round}_l`;
        const tables = [`${prefix}_${round}_a`, `${prefix}_${round}_b`];
        const credentialsTable = `${prefix}_${round}_c`;
        const results = await Promise.allSettled(
          Array.from({ length: 6 }, (_, index) => [
            ...tables.map(table =>
              createAccounts({
                pool,
                encryptionKey: 'secret',
                table,
                credentialsTable,
                concurrencyTablePrefix: limiters,
                limits: { maxConcurrent: 1 },
              }).list(),
            ),
            createPostgresConcurrencyLimiter({
              db: pool,
              name: `agent-${index}`,
              tablePrefix: limiters,
              maxConcurrent: 1,
            }).stats(),
          ]).flat(),
        );
        expect(
          results.flatMap(result =>
            result.status === 'rejected' ? [String(result.reason)] : [],
          ),
        ).toEqual([]);
        const created = tables.flatMap(table => [table, `${table}_state`]);
        await pool.query(
          `DROP TABLE ${[
            ...created,
            credentialsTable,
            `${limiters}_limiters`,
            `${limiters}_entries`,
          ]
            .map(table => `"${table}"`)
            .join(', ')}`,
        );
      }
    } finally {
      await pool.end();
    }
  }, 60_000);

  it('leaves limiter tables of another role alone without limits', async () => {
    const { default: pg } = await import('pg');
    const owner = new pg.Pool({ connectionString, max: 1 });
    const table = `accounts_owner_${Date.now()}`;
    const role = `${table}_role`;
    const app = new pg.Pool({
      connectionString,
      max: 2,
      options: `-c role=${role}`,
    });
    try {
      await createPostgresConcurrencyLimiter({
        db: owner,
        name: 'agent',
        tablePrefix: `${table}_l`,
        maxConcurrent: 1,
      }).stats();
      await owner.query(`CREATE ROLE "${role}"`);
      await owner.query(`GRANT USAGE, CREATE ON SCHEMA public TO "${role}"`);

      const accounts = createAccounts({
        pool: app,
        encryptionKey: 'secret',
        table,
        credentialsTable: `${table}_c`,
        concurrencyTablePrefix: `${table}_l`,
      });
      await expect(accounts.list()).resolves.toMatchObject({ accounts: [] });
    } finally {
      await app.end();
      await owner.query(`DROP OWNED BY "${role}"`);
      await owner.query(`DROP ROLE "${role}"`);
      await owner.query(
        `DROP TABLE IF EXISTS "${table}_l_limiters", "${table}_l_entries"`,
      );
      await owner.end();
    }
  }, 30_000);

  it('sees a run that got an account while it asked the database', async () => {
    const { default: pg } = await import('pg');
    const real = new pg.Pool({ connectionString, max: 4 });
    const table = `accounts_pick_${Date.now()}`;
    const fake = createProvider();
    const actor = 'dan';
    /** Holds back the answer to the first question for the demand. */
    let answer: () => void = () => undefined;
    const held = new Promise<void>(resolve => {
      answer = resolve;
    });
    let asked: () => void = () => undefined;
    const isAsked = new Promise<void>(resolve => {
      asked = resolve;
    });
    let questions = 0;
    const pool: PostgresPool = {
      connect: async () => {
        const client = await real.connect();
        return {
          query: async (sql, params) => {
            const { rows } = await client.query<Record<string, unknown>>(sql, [
              ...(params ?? []),
            ]);
            if (sql.includes('GROUP BY limiter') && (questions += 1) === 1) {
              asked();
              await held;
            }
            return { rows };
          },
          release: () => {
            client.release();
          },
        };
      },
    };
    const accounts = createAccounts({
      pool,
      encryptionKey: 'secret',
      providers: [fake.provider],
      table,
      credentialsTable: `${table}_c`,
      concurrencyTablePrefix: `${table}_l`,
      limits: { maxConcurrent: 1 },
      strategy: 'fill-first',
    });
    try {
      for (const name of ['a', 'b']) {
        fake.approve(name);
        const { loginId } = await accounts.startLogin({ name }, { actor });
        await accounts.pollLogin(loginId, { actor });
      }
      const acquire = (runId: string) =>
        poolOf(accounts).acquire({ provider: 'fake', runId, triedKeys: [] });
      const slow = acquire('slow');
      await isAsked;
      // Gets the first account. No request yet, so the database has no entry.
      const quick = await acquire('quick');
      answer();
      expect((await slow).key).not.toBe(quick.key);
    } finally {
      await real.query(
        `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state",
           "${table}_l_limiters", "${table}_l_entries"`,
      );
      await real.end();
    }
  }, 30_000);

  it('gives each account the same number of turns', async () => {
    const { default: pg } = await import('pg');
    const pools = Array.from(
      { length: 4 },
      () => new pg.Pool({ connectionString, max: 4 }),
    );
    const table = `accounts_turn_${Date.now()}`;
    const fake = createProvider();
    const processes = pools.map(pool =>
      createAccounts({
        pool,
        encryptionKey: 'secret',
        providers: [fake.provider],
        table,
        credentialsTable: `${table}_c`,
        strategy: 'round-robin',
      }),
    );
    try {
      const [first] = processes;
      for (const name of ['a', 'b', 'c']) {
        fake.approve(name);
        const login = await first?.startLogin({}, { actor: 'dan' });
        await first?.pollLogin(login?.loginId ?? '', { actor: 'dan' });
      }
      const leases = await Promise.all(
        processes.flatMap(accounts =>
          Array.from({ length: 15 }, () =>
            poolOf(accounts).acquire({
              provider: 'fake',
              runId: 'run',
              triedKeys: [],
            }),
          ),
        ),
      );
      const counts = new Map<string, number>();
      for (const { key } of leases) counts.set(key, (counts.get(key) ?? 0) + 1);
      expect([...counts.values()]).toEqual([20, 20, 20]);
    } finally {
      await pools[0]?.query(
        `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state"`,
      );
      await Promise.all(pools.map(pool => pool.end()));
    }
  }, 60_000);

  it('limits an account across processes', async () => {
    const { default: pg } = await import('pg');
    // Separate pools stand for separate processes.
    const pools = Array.from(
      { length: 4 },
      () => new pg.Pool({ connectionString, max: 4 }),
    );
    const table = `accounts_limit_${Date.now()}`;
    const fake = createProvider();
    const processes = pools.map(pool =>
      createAccounts({
        pool,
        encryptionKey: 'secret',
        providers: [fake.provider],
        table,
        credentialsTable: `${table}_c`,
        concurrencyTablePrefix: `${table}_l`,
        limits: { maxConcurrent: 3, requestsPerMinute: 1200 },
      }),
    );
    try {
      fake.approve('a');
      const [first] = processes;
      const login = await first?.startLogin({}, { actor: 'dan' });
      await first?.pollLogin(login?.loginId ?? '', { actor: 'dan' });

      let active = 0;
      let peak = 0;
      const starts: number[] = [];
      await Promise.all(
        Array.from({ length: 40 }, async (_, index) => {
          const accounts = processes[index % processes.length];
          if (!accounts) return;
          const lease = await poolOf(accounts).acquire({
            provider: 'fake',
            runId: `run-${index}`,
            triedKeys: [],
          });
          const slot = await lease.concurrency?.limiter.acquire({
            workload: undefined,
            runId: `run-${index}`,
            rootRunId: `run-${index}`,
            parentRunId: undefined,
            requestId: `request-${index}`,
            metadata: {},
            timeoutMs: undefined,
            signal: new AbortController().signal,
          });
          starts.push(performance.now());
          active += 1;
          peak = Math.max(peak, active);
          await new Promise(resolve => setTimeout(resolve, 20));
          active -= 1;
          if (slot) await lease.concurrency?.limiter.release(slot);
          await lease.release({});
        }),
      );

      expect(starts).toHaveLength(40);
      expect(peak).toBeLessThanOrEqual(3);
      // 50 ms apart after a burst of 3. A lost update would shorten this.
      const duration = Math.max(...starts) - Math.min(...starts);
      expect(duration).toBeGreaterThan(37 * 50 - 60);
    } finally {
      await pools[0]?.query(
        `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state", "${table}_l_limiters", "${table}_l_entries"`,
      );
      await Promise.all(pools.map(pool => pool.end()));
    }
  }, 60_000);

  // Nobody listens for errors of the pool or of its clients here. An `error`
  // event without a listener would end the process, and fails the test run.
  it('rejects a call whose connection breaks and discards the client', async () => {
    const { default: pg } = await import('pg');
    const table = `accounts_break_${Date.now()}`;
    const admin = new pg.Pool({ connectionString, max: 2 });
    // `list()` uses two connections at once, and the test breaks only one.
    const pool = new pg.Pool({
      connectionString,
      max: 1,
      application_name: table,
    });
    const fake = createProvider();
    const accounts = createAccounts({
      pool,
      encryptionKey: 'secret',
      providers: [fake.provider],
      table,
      credentialsTable: `${table}_c`,
    });
    const actor = 'dan';
    const breakWhileWaiting = async (
      lockSql: string,
      call: () => Promise<unknown>,
    ) => {
      const blocker = await admin.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(lockSql);
        const outcome = expect(call()).rejects.toMatchObject({ code: '57P01' });
        await vi.waitFor(
          async () => {
            const { rowCount } = await admin.query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
               WHERE application_name = $1 AND wait_event_type = 'Lock'`,
              [table],
            );
            expect(rowCount).toBe(1);
          },
          { timeout: 5000 },
        );
        await outcome;
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
    };

    try {
      await breakWhileWaiting(
        `SELECT pg_advisory_xact_lock(hashtext('runcell-accounts-schema:${table}'))`,
        () => accounts.stats(),
      );
      const { account } = await accounts.importAccount(
        { name: 'a', credential: fake.issue('a') },
        { actor },
      );
      const lockTable = `LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`;
      const lockRow = `SELECT 1 FROM "${table}" FOR UPDATE`;
      await breakWhileWaiting(lockTable, () => accounts.stats());
      await breakWhileWaiting(lockTable, () => accounts.check());
      await breakWhileWaiting(lockRow, () =>
        accounts.rename(account.id, { name: 'b', actor }),
      );
      await breakWhileWaiting(lockRow, () =>
        accounts.remove(account.id, { confirm: 'a', actor }),
      );
      await breakWhileWaiting(lockRow, () =>
        poolOf(accounts).acquire({
          provider: 'fake',
          runId: 'run',
          triedKeys: [],
        }),
      );
      await expect(accounts.list()).resolves.toMatchObject({
        accounts: [{ name: 'a' }],
      });
      expect(pool.totalCount).toBe(1);
    } finally {
      await admin.query(
        `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state"`,
      );
      await pool.end();
      await admin.end();
    }
  }, 30_000);

  it('discards a client whose query timed out', async () => {
    const { default: pg } = await import('pg');
    const table = `accounts_query_timeout_${Date.now()}`;
    const admin = new pg.Pool({ connectionString, max: 1 });
    const pool = new pg.Pool({ connectionString, max: 1, query_timeout: 300 });
    const accounts = createAccounts({
      pool,
      encryptionKey: 'secret',
      table,
      ensureSchema: false,
    });
    const blocker = await admin.connect();
    try {
      await blocker.query(`CREATE TABLE "${table}" ()`);
      await blocker.query('BEGIN');
      await blocker.query(`LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`);
      await expect(accounts.stats()).rejects.toThrow('Query read timeout');
      // It still waits for the lock, so the next call must not get it.
      expect(pool.totalCount).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.query(`DROP TABLE IF EXISTS "${table}"`);
      blocker.release();
      await pool.end();
      await admin.end();
    }
  });

  it('keeps a client whose query failed, and leaves no listener on it', async () => {
    const { default: pg } = await import('pg');
    const table = `accounts_failed_query_${Date.now()}`;
    const pool = new pg.Pool({ connectionString, max: 1 });
    const accounts = createAccounts({
      pool,
      encryptionKey: 'secret',
      table,
      ensureSchema: false,
    });
    try {
      const client = await pool.connect();
      client.release();
      for (let call = 0; call < 12; call += 1) {
        await expect(accounts.stats()).rejects.toMatchObject({ code: '42P01' });
      }
      // The listener of the pool, for as long as the client is idle.
      expect(client.listenerCount('error')).toBe(1);
      expect(await pool.connect()).toBe(client);
      client.release();
    } finally {
      await pool.end();
    }
  });

  it.each([1, 2])(
    'checks every account when logins take longer to refresh than a pool of %i waits',
    async max => {
      const { default: pg } = await import('pg');
      const pool = new pg.Pool({
        connectionString,
        max,
        connectionTimeoutMillis: 1000,
      });
      const table = `accounts_small_${Date.now()}`;
      const fake = createProvider();
      const refresh = fake.provider.refresh.bind(fake.provider);
      fake.provider.refresh = async (credential, signal) => {
        await new Promise(resolve => setTimeout(resolve, 1500));
        return refresh(credential, signal);
      };
      const accounts = createAccounts({
        pool,
        encryptionKey: 'secret',
        providers: [fake.provider],
        table,
        credentialsTable: `${table}_c`,
      });
      try {
        for (let n = 1; n <= 6; n += 1) {
          // Two logins are due, so refreshes and writes compete too.
          const lifetimeMs = n <= 2 ? 0 : undefined;
          await accounts.importAccount(
            { name: `a${n}`, credential: fake.issue(`a${n}`, lifetimeMs) },
            { actor: 'dan' },
          );
        }
        const { failures, accounts: checked } = await accounts.check();
        expect(failures).toEqual([]);
        expect(checked.map(account => account.lastCheckFailure)).toEqual(
          Array(6).fill(null),
        );
        expect(fake.calls.refresh).toBe(2);
      } finally {
        await pool.query(
          `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state"`,
        );
        await pool.end();
      }
    },
    30_000,
  );

  it.each([
    ['one process', 1, 1],
    ['two overlapping checks of one process', 1, 2],
    ['two processes', 2, 1],
  ])(
    'uses each refresh token once and saves each new login with %s',
    async (_, processCount, checksEach) => {
      const { default: pg } = await import('pg');
      // Separate pools stand for separate processes.
      const pools = Array.from(
        { length: processCount + 1 },
        () => new pg.Pool({ connectionString, max: 10 }),
      );
      const table = `accounts_due_${Date.now()}`;
      const sources = ['first', 'second'].map(id => {
        const source = createProvider();
        source.provider.id = id;
        return source;
      });
      const used: string[] = [];
      let active = 0;
      let most = 0;
      for (const { provider } of sources) {
        const refresh = provider.refresh.bind(provider);
        provider.refresh = async (credential, signal) => {
          used.push(credential.refresh);
          active += 1;
          most = Math.max(most, active);
          try {
            const next = await refresh(credential, signal);
            await new Promise(resolve => setTimeout(resolve, 40));
            return next;
          } finally {
            active -= 1;
          }
        };
      }
      const [last, ...processes] = pools.map(pool =>
        createAccounts({
          pool,
          encryptionKey: 'secret',
          providers: sources.map(({ provider }) => provider),
          table,
          credentialsTable: `${table}_c`,
        }),
      );
      try {
        for (const { provider, issue } of sources) {
          for (let n = 1; n <= 6; n += 1) {
            await last?.importAccount(
              {
                name: `${provider.id}-${n}`,
                provider: provider.id,
                credential: issue(`${provider.id}-${n}`, 0),
              },
              { actor: 'dan' },
            );
          }
        }
        const results = await Promise.all(
          processes.flatMap(process =>
            Array.from({ length: checksEach }, () => process.check()),
          ),
        );
        expect(results.flatMap(({ failures }) => failures)).toEqual([]);
        expect(used).toHaveLength(12);
        expect(new Set(used).size).toBe(12);
        // Each check refreshes one login at a time.
        expect(most).toBeLessThanOrEqual(processCount * checksEach);
        // The provider takes only the newest login of each account, and this
        // process has read none of them since.
        await expect(last?.check()).resolves.toMatchObject({ failures: [] });
        expect(used).toHaveLength(12);
      } finally {
        await pools[0]?.query(
          `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state"`,
        );
        await Promise.all(pools.map(pool => pool.end()));
      }
    },
    30_000,
  );

  it('goes on with a second check while a login of the first one never ends', async () => {
    const { accounts, add, fake, close } = await openAccounts({
      max: 2,
      lockTimeoutMs: 500,
    });
    const refresh = fake.provider.refresh.bind(fake.provider);
    const hanging = signalOf();
    const end = signalOf();
    fake.provider.refresh = async (credential, signal) => {
      if (credential.accountId === 'a') {
        hanging.resolve();
        await end.promise;
      }
      return refresh(credential, signal);
    };
    const { id } = await add('a', 0);
    await add('b', 0);
    await add('c');
    const first = accounts.check();
    try {
      await hanging.promise;
      const second = await Promise.race([accounts.check(), sleep(10_000)]);
      expect(second).toMatchObject({
        failures: [{ accountId: id, error: { code: '55P03' } }],
        accounts: [
          { name: 'a', lastCheckedAt: null },
          { name: 'b', lastCheckedAt: expect.any(String) as string },
          { name: 'c', lastCheckedAt: expect.any(String) as string },
        ],
      });
    } finally {
      end.resolve();
      await first;
      await close();
    }
    // One refresh for each login that was due.
    expect(fake.calls.refresh).toBe(2);
  }, 30_000);

  it('keeps an account exhausted that a run used up after the check read its quota', async () => {
    const { accounts, add, fake, close, eventTypes } = await openAccounts({
      max: 3,
    });
    try {
      await add('a');
      const others = [await add('b', 0), await add('c', 0)];
      const lease = await poolOf(accounts).acquire({
        provider: 'fake',
        runId: 'run',
        triedKeys: others.map(({ id }) => `account:${id}`),
      });
      const isRefreshing = signalOf();
      const readQuota = fake.provider.readQuota.bind(fake.provider);
      fake.provider.readQuota = async (credential, signal) => {
        if (credential.accountId !== 'a') return readQuota(credential, signal);
        // Answers while the login of `b` is refreshed, if that runs meanwhile.
        await Promise.race([isRefreshing.promise, sleep(200)]);
        return { usedPercent: 90, resetsAt: null };
      };
      const refresh = fake.provider.refresh.bind(fake.provider);
      fake.provider.refresh = async (credential, signal) => {
        isRefreshing.resolve();
        await sleep(200);
        if (credential.accountId === 'c') {
          await lease.release({ error: new Error('usage limit') });
        }
        return refresh(credential, signal);
      };
      await expect(accounts.check()).resolves.toMatchObject({
        failures: [],
        accounts: [
          { name: 'a', status: 'exhausted' },
          { name: 'b', status: 'ready' },
          { name: 'c', status: 'ready' },
        ],
      });
      expect(eventTypes()).not.toContain('account.recovered');
    } finally {
      await close();
    }
  }, 30_000);

  it('keeps a login readable that an admin reconnects during the check', async () => {
    const { accounts, add, another, fake, close } = await openAccounts({
      max: 3,
    });
    try {
      const { account } = await another({
        encryptionKey: 'other',
      }).importAccount(
        { name: 'a', credential: fake.issue('a') },
        { actor: 'dan' },
      );
      await add('b', 0);
      await add('c', 0);
      const refresh = fake.provider.refresh.bind(fake.provider);
      fake.provider.refresh = async (credential, signal) => {
        if (credential.accountId === 'b') {
          fake.approve('a');
          const { loginId } = await accounts.startLogin(
            { accountId: account.id },
            { actor: 'dan' },
          );
          await expect(
            accounts.pollLogin(loginId, { actor: 'dan' }),
          ).resolves.toMatchObject({ status: 'connected' });
        }
        return refresh(credential, signal);
      };
      await expect(accounts.check()).resolves.toMatchObject({
        failures: [],
        accounts: [
          { name: 'a', status: 'ready' },
          { name: 'b', status: 'ready' },
          { name: 'c', status: 'ready' },
        ],
      });
    } finally {
      await close();
    }
  }, 30_000);

  it('saves why a login failed before it refreshes the next one', async () => {
    const { accounts, add, fake, close } = await openAccounts({ max: 3 });
    try {
      for (const name of ['a', 'b', 'c', 'd']) await add(name);
      await add('e', 0);
      const readQuota = fake.provider.readQuota.bind(fake.provider);
      fake.provider.readQuota = async (credential, signal) => {
        if (credential.accountId === 'a') {
          throw new LoginRejectedError('expired');
        }
        // `e` starts after `b`, and waits while the login of `a` is renewed.
        if (credential.accountId !== 'b') await sleep(300);
        return readQuota(credential, signal);
      };
      const refresh = fake.provider.refresh.bind(fake.provider);
      let noted: unknown;
      fake.provider.refresh = async (credential, signal) => {
        if (credential.accountId === 'a') throw new TypeError('fetch failed');
        const { accounts: listed } = await accounts.list();
        noted = listed.find(({ name }) => name === 'a')?.lastCheckFailure;
        return refresh(credential, signal);
      };
      const { failures } = await accounts.check();
      expect(failures).toHaveLength(1);
      expect(noted).toMatchObject({ kind: 'unreachable' });
    } finally {
      await close();
    }
  }, 30_000);

  it('leaves a connection for runs while a pool of 2 checks its accounts', async () => {
    const { accounts, add, fake, close } = await openAccounts({
      max: 2,
      connectionTimeoutMillis: 1000,
    });
    try {
      for (const name of ['a', 'b', 'c']) await add(name, 0);
      await add('d');
      const refresh = fake.provider.refresh.bind(fake.provider);
      fake.provider.refresh = async (credential, signal) => {
        await sleep(1500);
        return refresh(credential, signal);
      };
      let isChecking = true;
      let runs = 0;
      const run = async () => {
        while (isChecking) {
          runs += 1;
          const lease = await poolOf(accounts).acquire({
            provider: 'fake',
            runId: `run-${runs}`,
            triedKeys: [],
          });
          await lease.store.withLock(lease.key, () =>
            Promise.resolve({ result: undefined }),
          );
          await lease.release({});
          await sleep(50);
        }
      };
      const check = accounts.check().finally(() => (isChecking = false));
      const [{ failures }] = await Promise.all([check, run()]);
      expect(failures).toEqual([]);
      expect(runs).toBeGreaterThan(1);
    } finally {
      await close();
    }
  }, 30_000);
});

const sleep = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

/** A promise, and the function that resolves it. */
function signalOf() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => (resolve = done));
  return { promise, resolve };
}

/** Accounts of a fake provider in their own tables, on their own `pg.Pool`. */
async function openAccounts({
  lockTimeoutMs,
  ...poolOptions
}: {
  max: number;
  connectionTimeoutMillis?: number;
  lockTimeoutMs?: number;
}) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, ...poolOptions });
  const table = `accounts_check_${Date.now()}`;
  const fake = createProvider();
  const events: AccountsEvent[] = [];
  const base: AccountsOptions = {
    pool,
    encryptionKey: 'secret',
    providers: [fake.provider],
    table,
    credentialsTable: `${table}_c`,
    ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
    onEvent: event => {
      events.push(event);
    },
  };
  const accounts = createAccounts(base);
  return {
    accounts,
    fake,
    /** Another process on the same tables. */
    another: (options: Partial<AccountsOptions>) =>
      createAccounts({ ...base, ...options }),
    add: async (name: string, lifetimeMs?: number) => {
      const { account } = await accounts.importAccount(
        { name, credential: fake.issue(name, lifetimeMs) },
        { actor: 'dan' },
      );
      return account;
    },
    eventTypes: () => events.map(({ type }) => type),
    close: async () => {
      await pool.query(
        `DROP TABLE IF EXISTS "${table}", "${table}_c", "${table}_state"`,
      );
      await pool.end();
    },
  };
}
