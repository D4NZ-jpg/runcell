/**
 * One `createAccounts()` whose pool reaches a schema for each tenant, chosen by
 * the async context. The schemas are copies, so their accounts have the same id.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PostgresPool } from '@runcell/postgres-credentials';
import type { ConcurrencyRequest } from 'runcell/concurrency';
import { describe, expect, it } from 'vitest';
import { createAccounts } from './accounts.js';
import { createDatabase, createProvider, poolOf } from './testing.fixture.js';

const NAMES = ['a', 'b'] as const;
type Name = (typeof NAMES)[number];

async function createTenants() {
  const { counts: _, ...database } = createDatabase();
  const context = new AsyncLocalStorage<string>();
  const outage = { isOn: false };
  const pool: PostgresPool = {
    async connect() {
      if (outage.isOn) {
        throw Object.assign(new Error('no database'), { code: 'ECONNREFUSED' });
      }
      const schema = context.getStore() ?? 'public';
      const client = await database.pool.connect();
      await client.query(`SET search_path TO ${schema}`);
      return {
        query: (text, values) => client.query(text, values),
        release: () => {
          // The tests share one connection.
          void client.query('RESET search_path').then(() => {
            client.release();
          });
        },
      };
    },
  };
  const fake = createProvider();
  const create = () =>
    createAccounts({
      ...database,
      pool,
      encryptionKey: 'secret',
      providers: [fake.provider],
      limits: { maxConcurrent: 1 },
    });
  const run = <T>(name: Name, action: () => Promise<T>) =>
    context.run(`${database.table}_${name}`, action);

  for (const name of NAMES) {
    const admin = await database.pool.connect();
    await admin.query(`CREATE SCHEMA ${database.table}_${name}`);
    admin.release();
    await run(name, async () => {
      fake.approve(name);
      // An instance creates the tables only once, so each tenant has its own.
      await create().importAccount(
        { name, credential: fake.issue(name) },
        { actor: 'test' },
      );
      const client = await pool.connect();
      await client.query(
        `UPDATE ${database.credentialsTable} SET key = 'account:same'`,
      );
      await client.query(`UPDATE ${database.table} SET id = 'same'`);
      client.release();
    });
  }

  const accounts = create();
  const leaseOf = (name: Name) =>
    run(name, () =>
      poolOf(accounts, {}).acquire({
        provider: 'fake',
        runId: `run-${name}`,
        triedKeys: [],
      }),
    );
  const leases = { a: await leaseOf('a'), b: await leaseOf('b') };
  let requests = 0;
  return {
    outage,
    /** The provider account of the login that a run of the tenant gets. */
    login: (name: Name, method: 'readShared' | 'withLock') =>
      run(name, async () => {
        const { store, key } = leases[name];
        const blob =
          method === 'readShared'
            ? await store.readShared?.(key)
            : await store.withLock(key, current =>
                Promise.resolve({ result: current }),
              );
        return (blob?.fake as { accountId?: string } | undefined)?.accountId;
      }),
    start: (name: Name, signal = new AbortController().signal) =>
      run(name, async () => {
        const limiter = leases[name].concurrency?.limiter;
        if (!limiter) throw new Error('expected a limit');
        const request: ConcurrencyRequest = {
          workload: undefined,
          runId: name,
          rootRunId: name,
          parentRunId: undefined,
          requestId: `${name}-${(requests += 1)}`,
          metadata: {},
          timeoutMs: undefined,
          signal,
        };
        const slot = await limiter.acquire(request);
        return { release: () => run(name, () => limiter.release(slot)) };
      }),
  };
}

describe('tenants with copies of one schema', () => {
  it.each(['readShared', 'withLock'] as const)(
    'get their own login from parallel %s calls, and in an outage',
    async method => {
      const { login, outage } = await createTenants();
      const callers = Array.from({ length: 20 }, (_, i): Name =>
        i % 2 ? 'b' : 'a',
      );
      const read = () =>
        Promise.all(callers.map(caller => login(caller, method)));

      expect(await read()).toEqual(callers);
      outage.isOn = true;
      expect(await read()).toEqual(callers);
    },
  );

  it('wait in their own queue', async () => {
    const { start } = await createTenants();
    await start('a');
    const held = await start('b');
    const controller = new AbortController();
    const ended: string[] = [];
    const wait = (name: Name) =>
      start(name, controller.signal).then(
        () => ended.push(`${name} got a slot`),
        (error: unknown) => ended.push(`${name}: ${(error as Error).message}`),
      );
    const waiting = wait('a');
    await sleep(100);
    const next = wait('b');
    // Longer than several checks of the queue.
    await sleep(1_000);
    expect(ended).toEqual([]);

    await held.release();
    await next;
    expect(ended).toEqual(['b got a slot']);
    controller.abort(new Error('done'));
    await waiting;
    expect(ended).toEqual(['b got a slot', 'a: done']);
  });
});
