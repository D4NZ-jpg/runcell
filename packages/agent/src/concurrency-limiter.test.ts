import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConcurrencyLease,
  ConcurrencyLimiter,
  ConcurrencyRequest,
} from './concurrency.js';
import { concurrencyConformanceCases } from './concurrency-conformance.js';
import { createConcurrencyLimiter } from './concurrency-limiter.js';
import {
  ConcurrencyConfigError,
  ConcurrencyQueueFullError,
  ConcurrencyTimeoutError,
} from './errors.js';

describe.each(['arrival', 'started-first'] as const)(
  'in-memory limiter conformance, order %s',
  queueOrder => {
    for (const testCase of concurrencyConformanceCases({
      queueOrder,
      createLimiter: ({ capacity, leaseTtlMs }) =>
        createConcurrencyLimiter({
          maxConcurrent: capacity,
          leaseTtlMs,
          queueOrder,
        }),
    })) {
      it(testCase.name, () => testCase.run(), 20_000);
    }
  },
);

let counter = 0;
// `W` comes from the limiter the request is passed to.
function request<W extends string>(
  workload: NoInfer<W> | undefined,
  extra: Partial<ConcurrencyRequest<W>> = {},
): ConcurrencyRequest<W> {
  counter += 1;
  return {
    workload,
    runId: `run-${counter}`,
    rootRunId: `run-${counter}`,
    parentRunId: undefined,
    requestId: `req-${counter}`,
    metadata: {},
    timeoutMs: undefined,
    signal: new AbortController().signal,
    ...extra,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createConcurrencyLimiter', () => {
  it('keeps the arrival order by default', async () => {
    for (const testCase of concurrencyConformanceCases({
      queueOrder: 'arrival',
      createLimiter: ({ capacity }) =>
        createConcurrencyLimiter({ maxConcurrent: capacity }),
    })) {
      if (testCase.name.includes('arrival order')) await testCase.run();
    }
  });

  it('rejects the request that finds the queue full, also of a started run', async () => {
    const limiter = createConcurrencyLimiter({
      maxConcurrent: 1,
      maxQueued: 1,
      queueOrder: 'started-first',
    });
    const holder = await limiter.acquire(request(undefined));
    const queued = limiter.acquire(request(undefined));
    await expect(
      limiter.acquire(request(undefined, { rootRunStarted: true })),
    ).rejects.toBeInstanceOf(ConcurrencyQueueFullError);
    await limiter.release(holder);
    await limiter.release(await queued);
  });

  it('grants waiters a slot that stats() found expired', async () => {
    vi.useFakeTimers();
    const limiter = createConcurrencyLimiter({
      maxConcurrent: 1,
      leaseTtlMs: 100,
    });
    await limiter.acquire(request(undefined));
    const cancel = new AbortController();
    const first = limiter.acquire(
      request(undefined, { signal: cancel.signal }),
    );
    const second = limiter.acquire(request(undefined));
    // The lease expires before its timer fires.
    vi.setSystemTime(Date.now() + 150);
    expect(await limiter.stats()).toMatchObject({ active: 1, queued: 1 });
    cancel.abort(new Error('cancelled'));
    await limiter.release(await first);
    await expect(second).resolves.toMatchObject({ workload: 'default' });
  });

  it('gives interactive work its reserved slots under a background backlog', async () => {
    const limiter = createConcurrencyLimiter({
      name: 'shared-model',
      maxConcurrent: 8,
      maxQueued: 200,
      workloads: {
        interactive: { reserved: 2, priority: 10, maxWaitMs: 60_000 },
        background: { maxConcurrent: 6, maxWaitMs: 300_000 },
      },
    });
    const background: Promise<
      ConcurrencyLease<'background' | 'interactive'>
    >[] = [];
    for (let i = 0; i < 12; i += 1) {
      background.push(limiter.acquire(request('background')));
    }
    await Promise.resolve();
    expect((await limiter.stats()).workloads.background).toEqual({
      active: 6,
      queued: 6,
    });

    const interactive = await Promise.all([
      limiter.acquire(request('interactive')),
      limiter.acquire(request('interactive')),
    ]);
    const stats = await limiter.stats();
    expect(stats.active).toBe(8);
    expect(stats.workloads.interactive.active).toBe(2);

    for (const lease of interactive) await limiter.release(lease);
    // Background stays at its ceiling; the freed reserved slots stay idle.
    expect((await limiter.stats()).workloads.background).toEqual({
      active: 6,
      queued: 6,
    });
  });

  it('rejects requests beyond the queue limit', async () => {
    const limiter = createConcurrencyLimiter({
      maxConcurrent: 1,
      maxQueued: 1,
    });
    await limiter.acquire(request(undefined));
    void limiter.acquire(request(undefined)).catch(() => undefined);
    await expect(limiter.acquire(request(undefined))).rejects.toBeInstanceOf(
      ConcurrencyQueueFullError,
    );
  });

  it('removes waiters at the workload wait limit or the run budget', async () => {
    const limiter = createConcurrencyLimiter({
      maxConcurrent: 1,
      workloads: { w: { maxWaitMs: 30 } },
    });
    await limiter.acquire(request('w'));
    await expect(limiter.acquire(request('w'))).rejects.toBeInstanceOf(
      ConcurrencyTimeoutError,
    );
    await expect(
      limiter.acquire(request('w', { timeoutMs: 5 })),
    ).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
    expect((await limiter.stats()).queued).toBe(0);
  });

  it('keeps wait limits and lease ttls beyond the 2^31-1 ms timer limit', async () => {
    vi.useFakeTimers();
    const limiter = createConcurrencyLimiter({
      maxConcurrent: 1,
      leaseTtlMs: 2 ** 32,
      workloads: { w: { maxWaitMs: 2_147_483_647 + 5 } },
    });
    await limiter.acquire(request('w'));
    let settled = false;
    const waiting = limiter.acquire(request('w')).catch((error: unknown) => {
      settled = true;
      return error;
    });
    await vi.advanceTimersByTimeAsync(2_147_483_647 + 4);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBeInstanceOf(ConcurrencyTimeoutError);
  });

  it('rejects a request at once even when a caller listener suppresses the abort event', async () => {
    const limiter = createConcurrencyLimiter({ maxConcurrent: 1 });
    const held = await limiter.acquire(request(undefined));
    const cancel = new AbortController();
    cancel.signal.addEventListener('abort', event => {
      event.stopImmediatePropagation();
    });
    const reason = new Error('cancelled');
    const queued = limiter.acquire(
      request(undefined, { signal: cancel.signal }),
    );
    cancel.abort(reason);
    await expect(queued).rejects.toBe(reason);
    expect(await limiter.stats()).toMatchObject({ active: 1, queued: 0 });
    await limiter.release(held);
  });

  it('rejects unknown workloads with the limiter name', async () => {
    const limiter = createConcurrencyLimiter({
      name: 'claude',
      maxConcurrent: 2,
      workloads: { a: {}, b: {} },
    });
    // Untyped callers (plain JavaScript) are still checked at runtime.
    const untyped = limiter as ConcurrencyLimiter;
    await expect(untyped.acquire(request<string>('c'))).rejects.toMatchObject({
      name: 'ConcurrencyConfigError',
      limiter: 'claude',
    });
    expect(() => {
      limiter.validateWorkload(undefined);
    }).toThrow(ConcurrencyConfigError);
  });

  it('keeps separate limiters independent', async () => {
    const a = createConcurrencyLimiter({ maxConcurrent: 1 });
    const b = createConcurrencyLimiter({ maxConcurrent: 1 });
    await a.acquire(request(undefined));
    await expect(b.acquire(request(undefined))).resolves.toMatchObject({
      workload: 'default',
    });
  });

  it('rejects invalid options', () => {
    expect(() => createConcurrencyLimiter({ maxConcurrent: 0 })).toThrow(
      ConcurrencyConfigError,
    );
    expect(() =>
      createConcurrencyLimiter({ maxConcurrent: 1, name: '' }),
    ).toThrow(ConcurrencyConfigError);
    expect(() =>
      createConcurrencyLimiter({ maxConcurrent: 1, leaseTtlMs: 0 }),
    ).toThrow(ConcurrencyConfigError);
  });
});
