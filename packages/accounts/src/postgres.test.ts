import {
  createPostgresCredentialStore,
  type PostgresPool,
} from '@runcell/postgres-credentials';
import { describe, expect, it } from 'vitest';
import { createAccounts } from './accounts.js';
import { accountsSql } from './database.js';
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
      } finally {
        await appPool.end();
        await pool.query(
          `DROP TABLE IF EXISTS "${table}", "${tables.credentialsTable}", "${table}_state"`,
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
});
