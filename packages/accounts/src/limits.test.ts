import { createPostgresConcurrencyLimiter } from '@runcell/postgres-concurrency';
import {
  ConcurrencyConfigError,
  ConcurrencyTimeoutError,
} from 'runcell/concurrency';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PostgresPool } from '@runcell/postgres-credentials';
import { describe, expect, it } from 'vitest';
import {
  AccountNotFoundError,
  createAccounts,
  type Accounts,
} from './accounts.js';
import { accountsSql, openDatabase } from './database.js';
import { createAccountLimiter } from './limits.js';
import {
  accountsSql010,
  createDatabase,
  poolOf,
  setup,
} from './testing.fixture.js';

let requests = 0;
const request = () => ({ provider: 'fake', runId: 'run', triedKeys: [] });

/** The limiter of the account that a new run gets. */
async function limiterOf(accounts: Accounts, workload?: string) {
  const lease = await poolOf(
    accounts,
    workload === undefined ? {} : { workload },
  ).acquire({ provider: 'fake', runId: 'run', triedKeys: [] });
  const { concurrency } = lease;
  if (!concurrency) throw new Error('expected a limit');
  const { limiter } = concurrency;
  return {
    lease,
    release: limiter.release.bind(limiter),
    start: (
      options: {
        timeoutMs?: number;
        signal?: AbortSignal;
        rootRunStarted?: boolean;
      } = {},
    ) =>
      limiter.acquire({
        rootRunStarted: options.rootRunStarted ?? false,
        workload: concurrency.workload,
        runId: 'run',
        rootRunId: 'run',
        parentRunId: undefined,
        requestId: `request-${(requests += 1)}`,
        metadata: {},
        timeoutMs: options.timeoutMs,
        signal: options.signal ?? new AbortController().signal,
      }),
  };
}

const timed = async (action: () => Promise<unknown>) => {
  const startedAt = performance.now();
  await action();
  return performance.now() - startedAt;
};

describe('limits', () => {
  it('has no limit by default', async () => {
    const { accounts, add } = setup();
    await add('a');
    const lease = await poolOf(accounts).acquire({
      provider: 'fake',
      runId: 'run',
      triedKeys: [],
    });
    expect(lease.concurrency).toBeUndefined();
    expect(() => accounts.credentials({ workload: 'x' })).toThrow('"limits"');
  });

  it('shares the slots of an account between processes', async () => {
    const { accounts, add, another } = setup({ limits: { maxConcurrent: 1 } });
    await add('a');
    const first = await limiterOf(accounts);
    const second = await limiterOf(another());

    const slot = await first.start();
    await expect(second.start({ timeoutMs: 200 })).rejects.toBeInstanceOf(
      ConcurrencyTimeoutError,
    );
    await first.release(slot);
    await expect(second.start()).resolves.toBeDefined();
  });

  it('gives each account its own slots and prefers the free account', async () => {
    const { accounts, add, another } = setup({ limits: { maxConcurrent: 50 } });
    await add('a');
    const busy = await limiterOf(accounts);
    for (let turn = 0; turn < 20; turn += 1) await busy.start();
    await add('b');

    // This process has no runs, so it learns the demand from the database.
    const fresh = another();
    const keys: string[] = [];
    for (let turn = 0; turn < 12; turn += 1) {
      const { lease } = await limiterOf(fresh);
      await lease.release({});
      keys.push(lease.key);
    }
    const onBusy = keys.filter(key => key === busy.lease.key).length;
    expect(onBusy).toBeLessThan(6);
  });

  it('spaces requests after a burst', async () => {
    // One request each 200 ms, and two at once.
    const { accounts, add } = setup({
      limits: { maxConcurrent: 2, requestsPerMinute: 300 },
    });
    await add('a');
    const { release, start } = await limiterOf(accounts);
    const run = async () => {
      await release(await start());
    };

    await run(); // Create the tables outside the measurement.
    await new Promise(resolve => setTimeout(resolve, 500));
    const burst = await timed(async () => {
      await run();
      await run();
    });
    const spaced = await timed(async () => {
      await run();
      await run();
      await run();
    });
    expect(burst).toBeLessThan(180);
    expect(spaced).toBeGreaterThan(400);
  });

  it('lets burstSeconds of the rate start at once', async () => {
    // One request each 200 ms, and a second of them at once.
    const { accounts, add } = setup({
      limits: { maxConcurrent: 1, requestsPerMinute: 300, burstSeconds: 1 },
    });
    await add('a');
    const { release, start } = await limiterOf(accounts);
    const run = async () => {
      await release(await start());
    };

    await run(); // Create the tables outside the measurement.
    await new Promise(resolve => setTimeout(resolve, 1000));
    const burst = await timed(async () => {
      for (let turn = 0; turn < 5; turn += 1) await run();
    });
    const spaced = await timed(async () => {
      await run();
      await run();
    });
    expect(burst).toBeLessThan(600);
    expect(spaced).toBeGreaterThan(300);
  });

  it('gives a workload its share of the rate', async () => {
    // One request each 100 ms; `slow` gets one each 400 ms.
    const { accounts, add } = setup({
      limits: {
        maxConcurrent: 2,
        requestsPerMinute: 600,
        workloads: { fast: {}, slow: { rateMultiplier: 0.25 } },
      },
    });
    await add('a');
    const slow = await limiterOf(accounts, 'slow');
    const fast = await limiterOf(accounts, 'fast');
    const run = async ({ release, start }: typeof slow) => {
      await release(await start());
    };

    await run(fast); // Create the tables outside the measurement.
    await new Promise(resolve => setTimeout(resolve, 500));
    await run(slow);
    await expect(timed(() => run(fast))).resolves.toBeLessThan(180);
    await expect(timed(() => run(slow))).resolves.toBeGreaterThan(150);
  });

  it('keeps the spacing of a workload when the account starts late', async () => {
    // One request each 100 ms; `slow` gets one each second.
    const { accounts, add } = setup({
      limits: {
        maxConcurrent: 3,
        requestsPerMinute: 600,
        burstSeconds: 0,
        workloads: { fast: {}, slow: { rateMultiplier: 0.1 } },
      },
    });
    await add('a');
    const { lease, start } = await limiterOf(accounts, 'slow');
    lease.onResponse?.({ status: 429, headers: { 'retry-after': '1' } });
    await new Promise(resolve => setTimeout(resolve, 50));

    // Both wait for the pause to end, then one second apart.
    const startedAt = performance.now();
    const [first = 0, second = 0] = (
      await Promise.all(
        [start(), start()].map(async slot => {
          await slot;
          return performance.now() - startedAt;
        }),
      )
    ).sort((a, b) => a - b);
    expect(first).toBeGreaterThan(800);
    expect(second - first).toBeGreaterThan(800);
  });

  it('keeps the burst of the account after a workload with a share', async () => {
    // One request each 400 ms; ten of them at once; `background` one each
    // 1333 ms.
    const { accounts, add } = setup({
      limits: {
        maxConcurrent: 10,
        requestsPerMinute: 150,
        burstSeconds: 4,
        workloads: { interactive: {}, background: { rateMultiplier: 0.3 } },
      },
    });
    await add('a');
    const interactive = await limiterOf(accounts, 'interactive');
    const background = await limiterOf(accounts, 'background');
    const run = async ({ release, start }: typeof interactive) => {
      await release(await start());
    };

    for (let turn = 0; turn < 10; turn += 1) await run(interactive);
    await run(background);
    // The account earns four more starts; the share earns one, which must
    // not take the account's earlier starts from the others.
    await sleep(2000);
    await run(background);
    await expect(
      timed(async () => {
        for (let turn = 0; turn < 4; turn += 1) await run(interactive);
      }),
    ).resolves.toBeLessThan(700);
  });

  it('asks again when the workload became ready between two questions', async () => {
    const { add, tables } = setup({
      limits: {
        maxConcurrent: 1,
        requestsPerMinute: 600,
        workloads: { slow: { rateMultiplier: 0.1 } },
      },
    });
    const { id } = await add('a');
    const slowed: PostgresPool = {
      connect: async () => {
        const client = await tables.pool.connect();
        return {
          release: () => {
            client.release();
          },
          query: async (sql, params) => {
            if (sql.includes('is_ready')) await sleep(150);
            return client.query(sql, params);
          },
        };
      },
    };
    const db = openDatabase({
      ...tables,
      pool: slowed,
      ensureSchema: false,
      limited: true,
    });
    const request = {
      spacingMs: 10,
      burstMs: 0,
      maxWaitMs: undefined,
      workload: { name: 'slow', spacingMs: 100 },
    };
    await expect(db.reserveStart(id, request)).resolves.toMatchObject({
      isReserved: true,
    });
    // Not ready for 100 ms, which have passed when the state is read.
    await expect(db.reserveStart(id, request)).resolves.toEqual({
      waitMs: 0,
      isReserved: false,
    });
  });

  it('waits for the end of a pause', async () => {
    const { accounts, add } = setup({ limits: { maxConcurrent: 2 } });
    await add('a');
    const { lease, start } = await limiterOf(accounts);
    await start();
    lease.onResponse?.({ status: 429, headers: { 'retry-after': '1' } });
    await lease.release({});
    await expect(timed(() => start())).resolves.toBeGreaterThan(700);
  });

  it('gives the slot back when the wait is too long or cancelled', async () => {
    const { accounts, add } = setup({
      limits: {
        maxConcurrent: 1,
        requestsPerMinute: 6,
        workloads: { default: { maxWaitMs: 500 } },
      },
    });
    await add('a');
    const { lease, release, start } = await limiterOf(accounts);
    await release(await start());

    const wait = await timed(async () => {
      await expect(start()).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
    });
    expect(wait).toBeLessThan(400);
    await expect(lease.concurrency?.limiter.stats?.()).resolves.toMatchObject({
      active: 0,
      queued: 0,
    });
  });

  it('stops a wait when the run is cancelled', async () => {
    const { accounts, add } = setup({
      limits: { maxConcurrent: 1, requestsPerMinute: 6 },
    });
    await add('a');
    const { lease, release, start } = await limiterOf(accounts);
    await release(await start());

    const reason = new Error('cancelled');
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(reason);
    }, 100);
    await expect(start({ signal: controller.signal })).rejects.toBe(reason);
    await expect(lease.concurrency?.limiter.stats?.()).resolves.toMatchObject({
      active: 0,
    });
  });

  it('applies the workload of the agent', async () => {
    const { accounts, add } = setup({
      limits: {
        maxConcurrent: 2,
        workloads: { interactive: { reserved: 1 }, background: {} },
      },
    });
    await add('a');
    const background = await limiterOf(accounts, 'background');
    const interactive = await limiterOf(accounts, 'interactive');

    await background.start();
    await expect(background.start({ timeoutMs: 200 })).rejects.toBeInstanceOf(
      ConcurrencyTimeoutError,
    );
    await expect(interactive.start()).resolves.toBeDefined();
  });

  it('accepts changed limits from a new deployment', async () => {
    const { accounts, add, another } = setup({ limits: { maxConcurrent: 1 } });
    await add('a');
    const before = await limiterOf(accounts);
    await before.start();
    const after = await limiterOf(another({ limits: { maxConcurrent: 2 } }));
    await expect(after.start()).resolves.toBeDefined();
  });

  it.each([10, 200])(
    'picks one of %i accounts with three queries',
    async count => {
      const { accounts, counts, seed } = setup({
        limits: { maxConcurrent: 4 },
      });
      await seed(count);
      const pool = poolOf(accounts);

      for (let turn = 0; turn < 2; turn += 1) {
        counts.reset();
        const lease = await pool.acquire(request());
        // The accounts, the demand on all of them at once, and the count of
        // runs on the one that was picked.
        expect(counts).toMatchObject({ queries: 3, rows: count + 1 });
        await lease.release({});
      }
    },
  );

  it('uses the default limiter tables for an empty prefix', async () => {
    const { accounts, add, sql } = setup({
      limits: { maxConcurrent: 1 },
      concurrencyTablePrefix: '',
    });
    await add('a');
    const run = await limiterOf(accounts);
    await run.start();
    const { rows } = await sql.query(
      `SELECT state FROM runcell_concurrency_entries WHERE limiter = $1`,
      [run.lease.key],
    );
    expect(rows).toEqual([{ state: 'granted' }]);
  });

  it('writes the default limiter tables into the migration for an empty prefix', () => {
    const migration = accountsSql({ concurrencyTablePrefix: '' });
    expect(migration).toBe(accountsSql());
    expect(migration).toContain('"runcell_concurrency_limiters"');
  });

  it('counts the demand on each account as its limiter does', async () => {
    const { accounts, actor, fake, sql, tables } = setup({
      limits: { maxConcurrent: 4 },
    });
    await accounts.list(); // Create the tables.
    const { account } = await accounts.importAccount(
      { name: 'a', credential: fake.issue('a'), externalId: "o'ne, two" },
      { actor },
    );
    const names = [`account:${account.id}`, `account:o'ne "two", {}`, 'none'];
    const live = "now() + interval '1 hour'";
    const over = "now() - interval '1 hour'";
    const entries = [
      ['granted', live, 'NULL', live],
      ['granted', over, 'NULL', live], // Its heartbeat does not count.
      ['granted', live, 'NULL', over],
      ['waiting', live, 'NULL', 'NULL'],
      ['waiting', live, live, 'NULL'],
      ['waiting', live, over, 'NULL'],
      ['waiting', over, 'NULL', 'NULL'],
      ['expired', live, 'NULL', live],
    ];
    const table = `${tables.concurrencyTablePrefix}_entries`;
    for (const [index, name] of names.slice(0, 2).entries()) {
      for (const [state, heartbeat, deadline, lease] of entries.slice(index)) {
        await sql.query(
          `INSERT INTO ${table} (id, limiter, workload, state,
             heartbeat_expires_at, wait_deadline, lease_expires_at,
             request_id, run_id, root_run_id)
           VALUES (gen_random_uuid()::text, $1, 'default', $2,
             ${heartbeat}, ${deadline}, ${lease}, 'r', 'r', 'r')`,
          [name, state],
        );
      }
    }

    const demands = await openDatabase({
      ...tables,
      ensureSchema: false,
      limited: true,
    }).demands(names);
    const expected = await Promise.all(
      names.map(async name => {
        const { active, queued } = await createPostgresConcurrencyLimiter({
          db: tables.pool,
          name,
          tablePrefix: tables.concurrencyTablePrefix,
          maxConcurrent: 4,
        }).stats();
        return active + queued;
      }),
    );
    expect(names.map(name => demands.get(name) ?? 0)).toEqual(expected);
    expect(expected).toEqual([4, 3, 0]);
  });

  it('serves started runs first with that order', async () => {
    const { accounts, add } = setup({
      limits: { maxConcurrent: 1, queueOrder: 'started-first' },
    });
    await add('a');
    const { start, release } = await limiterOf(accounts);
    const held = await start();
    const served: boolean[] = [];
    const waiting = [false, true].map(async rootRunStarted => {
      const slot = await start({ rootRunStarted });
      served.push(rootRunStarted);
      await release(slot);
    });
    await sleep(300);
    await release(held);
    await Promise.all(waiting);
    expect(served).toEqual([true, false]);
  });

  it('skips an account whose slot another process holds', async () => {
    const { accounts, add, another } = setup({
      limits: { maxConcurrent: 1 },
      strategy: 'fill-first',
    });
    const { id: first } = await add('a');
    await add('b');
    const busy = await limiterOf(accounts);
    await busy.start();

    // This process has no runs, so it learns the demand from the database.
    const { lease } = await limiterOf(another());
    expect(busy.lease.key).toBe(`account:${first}`);
    expect(lease.key).not.toBe(busy.lease.key);
  });

  it('reports a lost connection once, and picks again on the next run', async () => {
    const database = createDatabase();
    /** Fails the next demand query. */
    let failure: Error | undefined;
    const pool: PostgresPool = {
      async connect() {
        const client = await database.pool.connect();
        return {
          query: (text, params) => {
            if (failure && text.includes('GROUP BY limiter')) {
              const error = failure;
              failure = undefined;
              return Promise.reject(error);
            }
            return client.query(text, params);
          },
          release: () => {
            client.release();
          },
        };
      },
    };
    const { accounts, add } = setup({
      ...database,
      pool,
      limits: { maxConcurrent: 2 },
    });
    const { id } = await add('a');

    failure = new Error('connection terminated');
    await expect(poolOf(accounts).acquire(request())).rejects.toThrow(
      'connection terminated',
    );
    // The pool has one connection: a leaked one would hang this.
    const lease = await poolOf(accounts).acquire(request());
    expect(lease.key).toBe(`account:${id}`);
    await lease.release({});
  });

  it('reports wrong settings at once', () => {
    expect(() => setup({ limits: { maxConcurrent: 0 } })).toThrow(
      ConcurrencyConfigError,
    );
    expect(() =>
      setup({ limits: { maxConcurrent: 1, requestsPerMinute: 0 } }),
    ).toThrow('requestsPerMinute');
    expect(() =>
      setup({
        limits: { maxConcurrent: 1 },
        concurrencyTablePrefix: 'x'.repeat(55),
      }),
    ).toThrow(ConcurrencyConfigError);
    expect(() =>
      setup({ limits: { maxConcurrent: 1, burstSeconds: -1 } }),
    ).toThrow('burstSeconds');
    expect(() =>
      setup({
        limits: { maxConcurrent: 1, workloads: { a: { rateMultiplier: 0 } } },
      }),
    ).toThrow('rateMultiplier');
    const accounts = createAccounts({
      ...createDatabase(),
      encryptionKey: 'secret',
      limits: { maxConcurrent: 1, workloads: { chat: {}, batch: {} } },
    });
    // @ts-expect-error -- Workload names are types.
    expect(() => accounts.credentials({ workload: 'typo' })).toThrow(
      ConcurrencyConfigError,
    );
    expect(() => accounts.credentials()).toThrow(ConcurrencyConfigError);
  });
});

describe('limits of one account', () => {
  it('replace the common limits in every process', async () => {
    const { accounts, actor, add, another, events } = setup({
      limits: { maxConcurrent: 1, requestsPerMinute: 6000 },
    });
    const { id } = await add('a');
    events.length = 0;
    const account = await accounts.setLimits(
      id,
      { maxConcurrent: 2, requestsPerMinute: 300 },
      { actor },
    );
    expect(account.limits).toEqual({
      maxConcurrent: 2,
      requestsPerMinute: 300,
    });
    expect(events).toEqual([
      { type: 'account.limits_changed', account, actor },
    ]);

    // Two slots, and one request each 200 ms after a burst of two.
    const { release, start } = await limiterOf(another());
    const first = await start();
    await expect(start()).resolves.toBeDefined();
    await release(first);
    await expect(timed(() => start())).resolves.toBeGreaterThan(150);

    await accounts.setLimits(id, {}, { actor });
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ limits: { maxConcurrent: null, requestsPerMinute: null } }],
    });
    expect(events).toHaveLength(2);
    await accounts.setLimits(id, {}, { actor });
    expect(events).toHaveLength(2);
  });

  it('serve the requests that wait when a limit grows', async () => {
    const { accounts, actor, add, another } = setup({
      limits: { maxConcurrent: 1 },
    });
    const { id } = await add('a');
    const { start } = await limiterOf(accounts);
    const elsewhere = await limiterOf(another());
    await start();
    const waiting = start({ timeoutMs: 5000 });
    const waitingElsewhere = elsewhere.start({ timeoutMs: 5000 });
    await new Promise(resolve => setTimeout(resolve, 200));
    await accounts.setLimits(id, { maxConcurrent: 3 }, { actor });
    // No new request, no release: the change alone gives them their slots.
    await expect(waiting).resolves.toBeDefined();
    await expect(waitingElsewhere).resolves.toBeDefined();
  });

  it('serve every request that waits when a limit grows by less', async () => {
    const { accounts, actor, add, another } = setup({
      limits: { maxConcurrent: 1 },
    });
    const { id } = await add('a');
    const { release, start } = await limiterOf(accounts);
    const elsewhere = await limiterOf(another());
    await start();
    const waiting = [
      start({ timeoutMs: 10_000 }),
      elsewhere.start({ timeoutMs: 10_000 }),
    ];
    await sleep(200);
    await accounts.setLimits(id, { maxConcurrent: 2 }, { actor });
    // One gets the new slot. The other gets it after that one, without a
    // request that asks with the new limits.
    const granted = await Promise.race(waiting);
    await sleep(300);
    await release(granted);
    await expect(Promise.all(waiting)).resolves.toHaveLength(2);
  });

  it('hold back the requests that wait when a limit shrinks', async () => {
    const { accounts, actor, add, another } = setup({
      limits: { maxConcurrent: 2 },
    });
    const { id } = await add('a');
    const { release, start } = await limiterOf(accounts);
    const elsewhere = await limiterOf(another());
    const first = await start();
    const second = await start();
    const waiting = elsewhere.start({ timeoutMs: 10_000 });
    await sleep(200);
    await accounts.setLimits(id, { maxConcurrent: 1 }, { actor });
    await sleep(1500);
    await release(first);
    await sleep(500);
    // Still one slot too many for the new limit.
    await expect(
      Promise.race([waiting.then(() => 'granted'), sleep(0, 'waiting')]),
    ).resolves.toBe('waiting');
    await release(second);
    await expect(waiting).resolves.toBeDefined();
  });

  it('keep the start time of a request that has its slot', async () => {
    const { accounts, actor, add } = setup({
      limits: { maxConcurrent: 2, requestsPerMinute: 30, burstSeconds: 0 },
    });
    const { id } = await add('a');
    const { release, start } = await limiterOf(accounts);
    await release(await start());
    // Starts after 2 s. Asking again would mean 4 s, which is too long.
    const waiting = start({ timeoutMs: 2500 });
    await sleep(200);
    await accounts.setLimits(id, { maxConcurrent: 3 }, { actor });
    await expect(waiting).resolves.toBeDefined();
  });

  it('do not give a request that waits more time', async () => {
    const { accounts, actor, add } = setup({
      limits: {
        maxConcurrent: 2,
        workloads: { default: { maxWaitMs: 1500 } },
      },
    });
    const { id } = await add('a');
    const { start } = await limiterOf(accounts);
    await start();
    await start();
    const wait = timed(async () => {
      await expect(start()).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
    });
    await sleep(200);
    await accounts.setLimits(id, { maxConcurrent: 1 }, { actor });
    await expect(wait).resolves.toBeLessThan(2300);
  });

  it('reach a request that waits after they could not be read once', async () => {
    const { accounts, actor, add, another, tables } = setup({
      limits: { maxConcurrent: 1 },
    });
    const { id } = await add('a');
    let failures = 0;
    let isDown = false;
    const pool: PostgresPool = {
      async connect() {
        const client = await tables.pool.connect();
        return {
          release: () => {
            client.release();
          },
          query: (text, values) => {
            if (isDown && text.includes(`"${tables.table}"`)) {
              isDown = false;
              failures += 1;
              return Promise.reject(new Error('connection lost'));
            }
            return client.query(text, values);
          },
        };
      },
    };
    const { start } = await limiterOf(another({ pool }));
    await start();
    const waiting = start({ timeoutMs: 6000 });
    await sleep(300);
    isDown = true;
    await sleep(1200);
    expect(failures).toBe(1);
    await accounts.setLimits(id, { maxConcurrent: 2 }, { actor });
    await expect(waiting).resolves.toBeDefined();
  });

  it('do not hold a request back for the count of its start', async () => {
    const { pool, concurrencyTablePrefix } = createDatabase();
    const limiter = createAccountLimiter({
      name: 'a',
      pool,
      limits: { maxConcurrent: 1 },
      tablePrefix: concurrencyTablePrefix,
      ensureSchema: true,
      reserveStart: () => Promise.resolve({ waitMs: 0, isReserved: true }),
      countStart: () => new Promise(() => undefined),
    });
    const request = {
      workload: undefined,
      runId: 'run',
      rootRunId: 'run',
      parentRunId: undefined,
      requestId: 'request',
      metadata: {},
      timeoutMs: undefined,
      signal: new AbortController().signal,
    };
    const askedAt = performance.now();
    const slot = await limiter.takeSlot(request, askedAt);
    await expect(
      Promise.race([
        limiter.start(slot, request, askedAt).then(() => 'started'),
        sleep(1000, 'held back'),
      ]),
    ).resolves.toBe('started');
  });

  it('say that the account of a waiting request was removed', async () => {
    const { accounts, actor, add } = setup({ limits: { maxConcurrent: 1 } });
    const { id } = await add('a');
    const { start } = await limiterOf(accounts);
    await accounts.disable(id, { actor, reason: 'old' });
    await accounts.remove(id, { actor, confirm: 'a' });
    await expect(start()).rejects.toBeInstanceOf(AccountNotFoundError);
  });

  it('apply to the next requests of a lease that a run holds', async () => {
    const { accounts, actor, add } = setup({ limits: { maxConcurrent: 2 } });
    const { id } = await add('a');
    const { lease, release, start } = await limiterOf(accounts);
    await release(await start());
    await release(await start());
    await accounts.setLimits(id, { maxConcurrent: 1 }, { actor });
    await start();
    await expect(start({ timeoutMs: 300 })).rejects.toBeInstanceOf(
      ConcurrencyTimeoutError,
    );
    await expect(lease.concurrency?.limiter.stats?.()).resolves.toMatchObject({
      active: 1,
    });
  });

  it('count an account as full by the limits in force', async () => {
    const { accounts, add, sql, tables } = setup({
      limits: { maxConcurrent: 4, workloads: { chat: { reserved: 3 } } },
      strategy: 'fill-first',
    });
    const { id } = await add('a');
    await add('b');
    // Stored by a deployment whose workloads allowed it. This one falls
    // back to the common 4, so `a` has room for two more runs.
    await sql.query(
      `UPDATE "${tables.table}" SET max_concurrent = 2 WHERE id = $1`,
      [id],
    );
    const keys: string[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      keys.push((await limiterOf(accounts, 'chat')).lease.key);
    }
    expect(keys).toEqual([`account:${id}`, `account:${id}`, `account:${id}`]);
  });

  it('count an account as full by its limits in another process', async () => {
    const { accounts, actor, add, another } = setup({
      limits: { maxConcurrent: 2 },
      strategy: 'fill-first',
    });
    const { id: first } = await add('a');
    const { id: second } = await add('b');
    await accounts.setLimits(first, { maxConcurrent: 1 }, { actor });
    const busy = await limiterOf(accounts);
    expect(busy.lease.key).toBe(`account:${first}`);
    await busy.start();

    // One of two common slots is free, but not one of the account's own.
    const { lease } = await limiterOf(another());
    expect(lease.key).toBe(`account:${second}`);
  });

  it('are stored on the upgraded table of 0.1.0', async () => {
    const { accounts, actor, add, sql, tables } = setup({
      limits: { maxConcurrent: 1 },
    });
    await sql.exec(accountsSql010(tables.table));
    const { id } = await add('a');
    await accounts.setLimits(id, { maxConcurrent: 2 }, { actor });
    const { release, start } = await limiterOf(accounts);
    await release(await start());
    await expect(accounts.stats()).resolves.toMatchObject([
      { maxConcurrent: 2, startedLastMinute: 1 },
    ]);
  });

  it('refuse limits that the workloads or the setup do not allow', async () => {
    const { accounts, actor, add } = setup({
      limits: {
        maxConcurrent: 4,
        workloads: { chat: { reserved: 2 }, batch: { maxConcurrent: 3 } },
      },
    });
    const { id } = await add('a');
    const set = (limits: Parameters<Accounts['setLimits']>[1]) =>
      accounts.setLimits(id, limits, { actor });
    await expect(set({ maxConcurrent: 2 })).rejects.toBeInstanceOf(
      ConcurrencyConfigError,
    );
    await expect(set({ maxConcurrent: 1.5 })).rejects.toBeInstanceOf(
      ConcurrencyConfigError,
    );
    await expect(set({ requestsPerMinute: 0 })).rejects.toThrow(
      'requestsPerMinute',
    );
    await expect(set({ maxConcurrent: 3 })).resolves.toMatchObject({
      limits: { maxConcurrent: 3 },
    });
    await expect(
      accounts.setLimits('missing', {}, { actor }),
    ).rejects.toBeInstanceOf(AccountNotFoundError);

    const { accounts: unlimited } = setup();
    await expect(unlimited.setLimits(id, {}, { actor })).rejects.toThrow(
      '"limits"',
    );
  });
});
