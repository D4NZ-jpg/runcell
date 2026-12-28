import { describe, expect, it } from 'vitest';
import { poolOf, setup } from './testing.fixture.js';

let requests = 0;

/** A lease of the account that a new run gets, and a way to start requests. */
async function leaseOf(accounts: ReturnType<typeof setup>['accounts']) {
  const lease = await poolOf(accounts).acquire({
    provider: 'fake',
    runId: 'run',
    triedKeys: [],
  });
  const limiter = lease.concurrency?.limiter;
  return {
    lease,
    start: (options: { timeoutMs?: number; signal?: AbortSignal } = {}) => {
      if (!limiter) throw new Error('expected a limit');
      return limiter.acquire({
        workload: undefined,
        runId: 'run',
        rootRunId: 'run',
        parentRunId: undefined,
        requestId: `request-${(requests += 1)}`,
        metadata: {},
        timeoutMs: options.timeoutMs,
        signal: options.signal ?? new AbortController().signal,
      });
    },
  };
}

describe('stats', () => {
  it('reports what is known without limits', async () => {
    const { accounts, add } = setup();
    const { id } = await add('a');
    const { lease } = await leaseOf(accounts);
    lease.onResponse?.({ status: 429, headers: { 'retry-after': '1' } });
    lease.onResponse?.({ status: 200, headers: {} });
    await lease.release({});
    await expect(accounts.stats()).resolves.toEqual([
      {
        id,
        name: 'a',
        active: null,
        queued: null,
        workloads: null,
        maxConcurrent: null,
        requestsPerMinute: null,
        startedLastMinute: null,
        rejectedLast5Minutes: 1,
      },
    ]);
  });

  it('reports the requests and limits of each account', async () => {
    const { accounts, actor, add, sql, tables } = setup({
      limits: { maxConcurrent: 1, requestsPerMinute: 60 },
      strategy: 'fill-first',
    });
    const { id } = await add('a');
    const { id: idleId } = await add('idle');
    const { id: neverId } = await add('never');
    await accounts.setLimits(idleId, { maxConcurrent: 3 }, { actor });
    const { lease, start } = await leaseOf(accounts);
    const held = await start();
    const waiting = start({ timeoutMs: 5000 });
    await new Promise(resolve => setTimeout(resolve, 200));
    lease.onResponse?.({ status: 429, headers: { 'retry-after': '1' } });
    await new Promise(resolve => setTimeout(resolve, 50));

    await expect(accounts.stats()).resolves.toEqual([
      {
        id,
        name: 'a',
        active: 1,
        queued: 1,
        workloads: { default: { active: 1, queued: 1 } },
        maxConcurrent: 1,
        requestsPerMinute: 60,
        startedLastMinute: 1,
        rejectedLast5Minutes: 1,
      },
      {
        id: idleId,
        name: 'idle',
        active: 0,
        queued: 0,
        workloads: { default: { active: 0, queued: 0 } },
        maxConcurrent: 3,
        requestsPerMinute: 60,
        startedLastMinute: 0,
        rejectedLast5Minutes: 0,
      },
      {
        id: neverId,
        name: 'never',
        active: 0,
        queued: 0,
        workloads: { default: { active: 0, queued: 0 } },
        maxConcurrent: 1,
        requestsPerMinute: 60,
        startedLastMinute: 0,
        rejectedLast5Minutes: 0,
      },
    ]);
    // Reading the stats of an account that never ran leaves no trace of it.
    const { rows } = await sql.query(
      `SELECT limiter FROM "${tables.concurrencyTablePrefix}_limiters"`,
    );
    expect(rows).toContainEqual({ limiter: `account:${id}` });
    expect(rows).not.toContainEqual({ limiter: `account:${neverId}` });

    await lease.concurrency?.limiter.release(held);
    await lease.concurrency?.limiter.release(await waiting);
  });

  it('counts a 429 once when the run then fails for it', async () => {
    const { accounts, add } = setup();
    await add('a');
    const { lease } = await leaseOf(accounts);
    lease.onResponse?.({ status: 429, headers: { 'retry-after': '1' } });
    await new Promise(resolve => setTimeout(resolve, 1100));
    await lease.release({ error: new Error('slow down') });
    await expect(accounts.stats()).resolves.toMatchObject([
      { rejectedLast5Minutes: 1 },
    ]);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ status: 'paused' }],
    });
  });

  it('counts a request when it starts, not when it reserves a start', async () => {
    const { accounts, add } = setup({
      limits: { maxConcurrent: 2, requestsPerMinute: 60, burstSeconds: 0 },
    });
    await add('a');
    const { lease, start } = await leaseOf(accounts);
    const limiter = lease.concurrency?.limiter;
    const held = await start();
    const controller = new AbortController();
    // The slot is free, so this request only waits for the rate.
    const waiting = start({ signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 300));
    await expect(accounts.stats()).resolves.toMatchObject([
      { active: 2, queued: 0, startedLastMinute: 1 },
    ]);

    controller.abort(new Error('cancelled'));
    await expect(waiting).rejects.toThrow('cancelled');
    await expect(accounts.stats()).resolves.toMatchObject([
      { active: 1, startedLastMinute: 1 },
    ]);
    await limiter?.release(held);
  });
});
