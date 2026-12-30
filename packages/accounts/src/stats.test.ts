import { createPostgresConcurrencyLimiter } from '@runcell/postgres-concurrency';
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

  it('equals the stats of each limiter, in two queries', async () => {
    const limits = {
      maxConcurrent: 4,
      workloads: { chat: {}, batch: { maxConcurrent: 1 } },
      defaultWorkload: 'chat' as const,
    };
    const { accounts, actor, counts, pool, seed, sql, tables } = setup({
      limits,
    });
    await seed(12);
    const idOf = (n: number) => `account-seed-${n}`;
    await accounts.pause(idOf(2), {
      actor,
      until: new Date(Date.now() + 60_000),
    });
    await accounts.setLimits(idOf(3), { maxConcurrent: 2 }, { actor });
    await accounts.disable(idOf(4), { actor, reason: 'test' });

    // Entries in every state, live and expired, also of a workload that is
    // not configured here. Accounts 11 and 12 never ran.
    const pick = <T>(values: readonly T[]) =>
      values[Math.floor(Math.random() * values.length)];
    const entries = Array.from({ length: 400 }, (_, index) => ({
      id: `entry-${index}`,
      limiter: `account:${idOf(1 + Math.floor(Math.random() * 10))}`,
      workload: pick(['chat', 'batch', 'gone']),
      state: pick(['granted', 'waiting', 'expired']),
      wait: pick([null, -60, 60]),
      heartbeat: pick([-60, 60]),
      lease: pick([null, -60, 60]),
    }));
    const prefix = tables.concurrencyTablePrefix;
    await sql.query(
      `INSERT INTO "${prefix}_entries" (id, limiter, workload, state,
         wait_deadline, heartbeat_expires_at, lease_expires_at,
         request_id, run_id, root_run_id)
       SELECT id, limiter, workload, state, now() + wait * interval '1 second',
         now() + heartbeat * interval '1 second',
         now() + lease * interval '1 second', id, id, id
       FROM jsonb_to_recordset($1::jsonb) AS entry (id text, limiter text,
         workload text, state text, wait int, heartbeat int, lease int)`,
      [JSON.stringify(entries)],
    );
    // Its entries stay behind.
    await accounts.disable(idOf(5), { actor, reason: 'test' });
    await accounts.remove(idOf(5), { actor, confirm: 'seed-5' });

    counts.reset();
    const stats = await accounts.stats();
    expect(counts.queries).toBe(2);

    expect(stats.map(({ id }) => id).sort()).toEqual(
      [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12].map(idOf).sort(),
    );
    for (const { id, active, queued, workloads } of stats) {
      const limiter = createPostgresConcurrencyLimiter({
        ...limits,
        name: `account:${id}`,
        db: pool,
        tablePrefix: prefix,
        ensureSchema: false,
      });
      expect({ active, queued, workloads }).toEqual(await limiter.stats());
    }
    expect(stats.some(({ active }) => active)).toBe(true);
    expect(stats.some(({ queued }) => queued)).toBe(true);
  });

  it('runs one query without limits or accounts', async () => {
    const unlimited = setup();
    await unlimited.seed(3);
    const empty = setup({ limits: { maxConcurrent: 1 } });
    await empty.accounts.list();
    for (const { accounts, counts } of [unlimited, empty]) {
      counts.reset();
      await accounts.stats();
      expect(counts.queries).toBe(1);
    }
  });
});
