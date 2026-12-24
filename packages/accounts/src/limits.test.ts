import {
  ConcurrencyConfigError,
  ConcurrencyTimeoutError,
} from 'runcell/concurrency';
import { describe, expect, it } from 'vitest';
import { createAccounts, type Accounts } from './accounts.js';
import { createDatabase, poolOf, setup } from './testing.fixture.js';

let requests = 0;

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
    start: (options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
      limiter.acquire({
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

  it('reports wrong settings at once', () => {
    expect(() => setup({ limits: { maxConcurrent: 0 } })).toThrow(
      ConcurrencyConfigError,
    );
    expect(() =>
      setup({ limits: { maxConcurrent: 1, requestsPerMinute: 0 } }),
    ).toThrow('requestsPerMinute');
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
