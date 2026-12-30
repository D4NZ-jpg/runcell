import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConcurrencyEvent,
  ConcurrencyLease,
  ConcurrencyLimiter,
  ConcurrencyRequest,
} from './concurrency.js';
import {
  combineRunConcurrency,
  createRunConcurrency,
  type RunConcurrency,
} from './concurrency-controller.js';
import {
  ConcurrencyConfigError,
  ConcurrencyLeaseLostError,
  ConcurrencyLimiterError,
  ConcurrencyQueueFullError,
  ConcurrencyTimeoutError,
} from './errors.js';
import { createRunContext, type RunContext } from './run-context.js';

const lease = (id = 'lease-1', ttlMs = 10_000): ConcurrencyLease => ({
  id,
  workload: undefined,
  ttlMs,
});

function setup(
  overridesLimiter: Partial<ConcurrencyLimiter>,
  overrides: Partial<RunContext> = {},
  observe: (event: ConcurrencyEvent) => void = () => undefined,
) {
  const events: ConcurrencyEvent[] = [];
  const limiter: ConcurrencyLimiter = {
    name: 'claude',
    acquire: () => Promise.resolve(lease()),
    renew: l => Promise.resolve(l),
    release: () => Promise.resolve(),
    ...overridesLimiter,
  };
  const concurrency = createRunConcurrency(
    {
      runId: 'run',
      rootRunId: 'root',
      parentRunId: 'parent',
      signal: undefined,
      deadline: undefined,
      lineage: { isStarted: false },
      ...overrides,
      concurrency: { limiter, workload: undefined, metadata: { tenant: 't' } },
    },
    event => {
      events.push(event);
      observe(event);
    },
  );
  return { run: concurrency, events, limiter };
}

const types = (events: ConcurrencyEvent[]) => events.map(e => e.type);
const admit = (run: RunConcurrency, signal?: AbortSignal) =>
  run.gate.admit({ model: { provider: 'x', id: 'y' }, signal });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createRunConcurrency', () => {
  it('passes lineage, metadata, and deadline to the adapter and releases once', async () => {
    const acquire = vi.fn((_: ConcurrencyRequest) => Promise.resolve(lease()));
    const release = vi.fn(() => Promise.resolve());
    const { run, events } = setup(
      { acquire, release },
      { deadline: Date.now() + 5_000 },
    );
    const permit = await admit(run);
    const [request] = acquire.mock.calls[0] ?? [];
    if (!request) throw new Error('acquire was not called');
    expect(request).toMatchObject({
      runId: 'run',
      rootRunId: 'root',
      parentRunId: 'parent',
      metadata: { tenant: 't' },
    });
    expect(request.timeoutMs).toBeGreaterThan(4_000);
    expect(request.timeoutMs).toBeLessThanOrEqual(5_000);
    await Promise.all([permit.release('completed'), permit.release('failed')]);
    await permit.release('cancelled');
    expect(release).toHaveBeenCalledTimes(1);
    expect(types(events)).toEqual(['wait-started', 'acquired', 'released']);
    expect(events[2]).toMatchObject({
      outcome: 'completed',
      requestId: request.requestId,
    });
  });

  it('marks the requests of a root run after the first complete answer', async () => {
    const seen: unknown[] = [];
    const limiter: Partial<ConcurrencyLimiter> = {
      acquire: request => {
        seen.push(request.rootRunStarted);
        return Promise.resolve(lease());
      },
    };
    const lineage = { isStarted: false };
    const parent = setup(limiter, { lineage }).run;
    const child = setup(limiter, { lineage }).run;
    const other = setup(limiter).run;
    await (await admit(parent)).release('failed');
    await (await admit(parent)).release('completed');
    await (await admit(child)).release('completed');
    await (await admit(parent)).release('completed');
    await (await admit(other)).release('completed');
    expect(seen).toEqual([false, false, true, true, false]);
  });

  it('times out at the effective deadline without granting', async () => {
    const acquire = vi.fn(
      ({ signal }: ConcurrencyRequest) =>
        new Promise<ConcurrencyLease>((_, reject) => {
          signal.addEventListener('abort', () => {
            reject(signal.reason as Error);
          });
        }),
    );
    const { run, events } = setup({ acquire }, { deadline: Date.now() + 20 });
    const error = await admit(run).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConcurrencyTimeoutError);
    expect(error).toMatchObject({ runId: 'run', limiter: 'claude' });
    expect(types(events)).toEqual(['wait-started', 'timed-out']);
    // The run is poisoned: later requests are denied with the same error.
    await expect(admit(run)).rejects.toBe(error);
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it('reports a caller timeout signal as cancellation, not as the run budget', async () => {
    const acquire = vi.fn(() => new Promise<ConcurrencyLease>(() => undefined));
    const { run, events } = setup(
      { acquire },
      { deadline: Date.now() + 60_000 },
    );
    const controller = new AbortController();
    const pending = admit(run, controller.signal);
    const reason = new DOMException('caller gave up', 'TimeoutError');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(run.failure()).toBeUndefined();
    expect(types(events)).toEqual(['wait-started', 'wait-cancelled']);
  });

  it('times out when the run budget expires while queued', async () => {
    const budget = createRunContext({
      concurrency: undefined,
      runConcurrency: undefined,
      timeoutMs: 30,
      signal: undefined,
      parent: undefined,
    });
    const { run, events } = setup(
      {
        acquire: ({ signal }) =>
          new Promise<ConcurrencyLease>((_, reject) => {
            signal.addEventListener('abort', () => {
              reject(signal.reason as Error);
            });
          }),
      },
      budget.context,
    );
    const error = await admit(run).catch((e: unknown) => e);
    budget.dispose();
    expect(error).toBeInstanceOf(ConcurrencyTimeoutError);
    expect(run.failure()).toBe(error);
    expect(types(events)).toEqual(['wait-started', 'timed-out']);
  });

  it('does not grant after a slow wait-started observer spent the budget', async () => {
    vi.useFakeTimers();
    const acquire = vi.fn(() => Promise.resolve(lease()));
    const release = vi.fn(() => Promise.resolve());
    const { run, events } = setup(
      { acquire, release },
      { deadline: Date.now() + 50 },
      event => {
        if (event.type === 'wait-started') vi.setSystemTime(Date.now() + 100);
      },
    );
    await expect(admit(run)).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
    expect(types(events)).toEqual(['wait-started', 'timed-out']);
    expect(release).toHaveBeenCalledTimes(acquire.mock.calls.length);
  });

  it('returns a grant that lands after the deadline', async () => {
    vi.useFakeTimers();
    const release = vi.fn(() => Promise.resolve());
    const { run, events } = setup(
      {
        acquire: () => {
          vi.setSystemTime(Date.now() + 100);
          return Promise.resolve(lease('late'));
        },
        release,
      },
      { deadline: Date.now() + 50 },
    );
    await expect(admit(run)).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
    expect(release).toHaveBeenCalledWith(lease('late'));
    expect(types(events)).toEqual(['wait-started', 'timed-out']);
  });

  it('waits for a deadline beyond the 2^31-1 ms timer limit', async () => {
    vi.useFakeTimers();
    const { run, events } = setup(
      { acquire: () => new Promise<ConcurrencyLease>(() => undefined) },
      { deadline: Date.now() + 2_147_483_647 + 5 },
    );
    const pending = admit(run).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_147_483_647 + 4);
    expect(types(events)).toEqual(['wait-started']);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeInstanceOf(ConcurrencyTimeoutError);
  });

  it('times out at once when the run budget is already spent', async () => {
    const acquire = vi.fn();
    const { run } = setup({ acquire }, { deadline: Date.now() - 1 });
    await expect(admit(run)).rejects.toBeInstanceOf(ConcurrencyTimeoutError);
    expect(acquire).not.toHaveBeenCalled();
  });

  it('treats adapter rejections as backend failures and fails closed', async () => {
    const cause = new Error('connection refused');
    const { run, events } = setup({
      acquire: () => Promise.reject(cause),
    });
    const error = await admit(run).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConcurrencyLimiterError);
    expect((error as Error).cause).toBe(cause);
    expect(types(events)).toEqual(['wait-started', 'limiter-error']);
  });

  it('keeps queue-full and config errors typed', async () => {
    const full = setup({
      acquire: () => Promise.reject(new ConcurrencyQueueFullError('full')),
    });
    await expect(admit(full.run)).rejects.toBeInstanceOf(
      ConcurrencyQueueFullError,
    );
    expect(types(full.events)).toContain('queue-full');
    const config = setup({
      acquire: () => Promise.reject(new ConcurrencyConfigError('unknown pool')),
    });
    await expect(admit(config.run)).rejects.toBeInstanceOf(
      ConcurrencyConfigError,
    );
    expect(types(config.events)).toContain('config-error');
  });

  it('stops waiting on cancellation and returns a late grant', async () => {
    let grant!: (l: ConcurrencyLease) => void;
    const release = vi.fn(() => Promise.resolve());
    const { run, events } = setup({
      // Ignores the signal, as a misbehaving backend might.
      acquire: () =>
        new Promise<ConcurrencyLease>(resolve => (grant = resolve)),
      release,
    });
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const pending = admit(run, controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(run.failure()).toBeUndefined();
    grant(lease('late'));
    await vi.waitFor(() => {
      expect(release).toHaveBeenCalledWith(lease('late'));
    });
    expect(types(events)).toEqual(['wait-started', 'wait-cancelled']);
  });

  it('releases a permit granted concurrently with cancellation', async () => {
    const controller = new AbortController();
    const release = vi.fn(() => Promise.resolve());
    const { run } = setup({
      acquire: () => {
        // Grant and cancellation land in the same tick.
        const granted = Promise.resolve(lease('raced'));
        void granted.then(() => {
          controller.abort(new Error('cancelled'));
        });
        return granted;
      },
      release,
    });
    await admit(run, controller.signal).then(
      permit => permit.release('completed'),
      () => undefined,
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('renews before expiry and stops renewing after release', async () => {
    vi.useFakeTimers();
    const renew = vi.fn((l: ConcurrencyLease) => Promise.resolve(l));
    const { run } = setup({
      acquire: () => Promise.resolve(lease('l', 100)),
      renew,
    });
    const permit = await admit(run);
    await vi.advanceTimersByTimeAsync(260);
    expect(renew.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(permit.signal.aborted).toBe(false);
    await permit.release('completed');
    const count = renew.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(renew.mock.calls.length).toBe(count);
  });

  it('denies a grant that a slow acquired observer outlived', async () => {
    const release = vi.fn(() => Promise.resolve());
    const { run, events } = setup(
      { acquire: () => Promise.resolve(lease('l', 100)), release },
      {},
      event => {
        // Blocks past the lease without any timer getting to run.
        if (event.type === 'acquired') {
          vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 110);
        }
      },
    );
    await expect(admit(run)).rejects.toBeInstanceOf(ConcurrencyLeaseLostError);
    expect(run.failure()).toBeInstanceOf(ConcurrencyLeaseLostError);
    await vi.waitFor(() => {
      expect(types(events)).toEqual([
        'wait-started',
        'acquired',
        'lease-lost',
        'released',
      ]);
    });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('renews before its own expiry estimate when renewals are slow', async () => {
    vi.useFakeTimers();
    const renewed = (): ConcurrencyLease => ({
      ...lease('l', 100),
      renewAfterMs: 80,
    });
    const { run, events } = setup({
      acquire: () => Promise.resolve(renewed()),
      renew: () =>
        new Promise(resolve => {
          setTimeout(() => {
            resolve(renewed());
          }, 30);
        }),
    });
    const permit = await admit(run);
    await vi.advanceTimersByTimeAsync(500);
    expect(permit.signal.aborted).toBe(false);
    expect(types(events)).not.toContain('lease-lost');
  });

  it('renews a lease whose ttl is beyond the 2^31-1 ms timer limit on time', async () => {
    vi.useFakeTimers();
    const renew = vi.fn((l: ConcurrencyLease) => Promise.resolve(l));
    const { run } = setup({
      acquire: () => Promise.resolve(lease('l', 2 ** 32)),
      renew,
    });
    const permit = await admit(run);
    await vi.advanceTimersByTimeAsync(2 ** 31 - 1);
    expect(renew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(permit.signal.aborted).toBe(false);
    await permit.release('completed');
  });

  it('cancels a renewal in flight when the permit is released', async () => {
    vi.useFakeTimers();
    const renewSignals: AbortSignal[] = [];
    const { run, events } = setup({
      acquire: () =>
        Promise.resolve({ ...lease('l', 2 ** 32), renewAfterMs: 1 }),
      // Pending until the controller gives up on it.
      renew: (_l, { signal }) =>
        new Promise((_, reject) => {
          renewSignals.push(signal);
          signal.addEventListener('abort', () => {
            reject(signal.reason as Error);
          });
        }),
    });
    const permit = await admit(run);
    await vi.advanceTimersByTimeAsync(1);
    expect(renewSignals).toHaveLength(1);
    await permit.release('completed');
    expect(renewSignals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 ** 32);
    expect(renewSignals).toHaveLength(1);
    expect(types(events)).toEqual(['wait-started', 'acquired', 'released']);
  });

  it('treats a lease the backend no longer holds as lost', async () => {
    const release = vi.fn(() => Promise.resolve());
    const { run, events } = setup({
      acquire: () => Promise.resolve(lease('l', 40)),
      renew: () => Promise.resolve(undefined),
      release,
    });
    const permit = await admit(run);
    await vi.waitFor(() => {
      expect(permit.signal.aborted).toBe(true);
    });
    expect(permit.signal.reason).toBeInstanceOf(ConcurrencyLeaseLostError);
    expect(run.failure()).toBeInstanceOf(ConcurrencyLeaseLostError);
    await vi.waitFor(() => {
      expect(release).toHaveBeenCalledTimes(1);
    });
    expect(types(events)).toContain('lease-lost');
    expect(events.at(-1)).toMatchObject({
      type: 'released',
      outcome: 'lease-lost',
    });
    await expect(admit(run)).rejects.toBeInstanceOf(ConcurrencyLeaseLostError);
  });

  it('retries failed renewals until expiry, then loses the lease', async () => {
    vi.useFakeTimers();
    const renew = vi.fn(() => Promise.reject(new Error('blip')));
    const { run, events } = setup({
      acquire: () => Promise.resolve(lease('l', 200)),
      renew,
    });
    const permit = await admit(run);
    await vi.advanceTimersByTimeAsync(150);
    expect(permit.signal.aborted).toBe(false);
    expect(types(events)).toContain('renewal-failed');
    await vi.advanceTimersByTimeAsync(100);
    expect(permit.signal.aborted).toBe(true);
    expect(renew.mock.calls.length).toBeGreaterThan(1);
  });

  it('survives a transient renewal failure', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { run } = setup({
      acquire: () => Promise.resolve(lease('l', 200)),
      renew: l =>
        ++calls === 1 ? Promise.reject(new Error('blip')) : Promise.resolve(l),
    });
    const permit = await admit(run);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(permit.signal.aborted).toBe(false);
    await permit.release('completed');
  });

  it('emits release-failed when release fails or hangs', async () => {
    const { run, events } = setup({
      release: () => Promise.reject(new Error('db down')),
    });
    const permit = await admit(run);
    await permit.release('completed');
    expect(types(events)).toEqual([
      'wait-started',
      'acquired',
      'release-failed',
      'released',
    ]);

    vi.useFakeTimers();
    const hanging = setup({
      release: () => new Promise<void>(() => undefined),
    });
    const second = await admit(hanging.run);
    const released = second.release('completed');
    await vi.advanceTimersByTimeAsync(5_000);
    await released;
    expect(types(hanging.events)).toContain('release-failed');
  });

  it('dispose releases outstanding permits', async () => {
    const release = vi.fn(() => Promise.resolve());
    const { run, events } = setup({ release });
    await admit(run);
    await run.dispose();
    await run.dispose();
    expect(release).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({
      type: 'released',
      outcome: 'cancelled',
    });
  });

  it('rejects an invalid lease from the adapter', async () => {
    const { run } = setup({
      acquire: () => Promise.resolve({ id: 'x', ttlMs: 0 } as ConcurrencyLease),
    });
    await expect(admit(run)).rejects.toBeInstanceOf(ConcurrencyLimiterError);
  });
});

describe('combineRunConcurrency', () => {
  function combined(
    first: Partial<ConcurrencyLimiter>,
    second: Partial<ConcurrencyLimiter>,
  ) {
    const run = combineRunConcurrency([setup(first).run, setup(second).run]);
    if (!run) throw new Error('expected a combined limit');
    return run;
  }

  it('takes a slot from each limit in order and returns both', async () => {
    const calls: string[] = [];
    const limiter = (name: string): Partial<ConcurrencyLimiter> => ({
      acquire: () => {
        calls.push(`acquire ${name}`);
        return Promise.resolve(lease(name));
      },
      release: ({ id }) => {
        calls.push(`release ${id}`);
        return Promise.resolve();
      },
    });
    const permit = await admit(combined(limiter('agent'), limiter('login')));
    expect(calls).toEqual(['acquire agent', 'acquire login']);
    await permit.release('completed');
    expect(calls.slice(2).sort()).toEqual(['release agent', 'release login']);
  });

  it('returns the first slot when the second limit fails', async () => {
    const release = vi.fn(() => Promise.resolve());
    const run = combined(
      { release },
      {
        acquire: () => Promise.reject(new ConcurrencyQueueFullError('full')),
      },
    );
    await expect(admit(run)).rejects.toBeInstanceOf(ConcurrencyQueueFullError);
    expect(release).toHaveBeenCalledTimes(1);
    expect(run.failure()).toBeInstanceOf(ConcurrencyQueueFullError);
  });

  it('stops the request when either slot is lost', async () => {
    const release = vi.fn(() => Promise.resolve());
    const run = combined(
      { release },
      {
        acquire: () => Promise.resolve(lease('short', 20)),
        renew: () => Promise.resolve(undefined),
      },
    );
    const permit = await admit(run);
    await vi.waitFor(() => {
      expect(permit.signal.aborted).toBe(true);
    });
    expect(run.failure()).toBeInstanceOf(ConcurrencyLeaseLostError);
    await run.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('stops waiting for the second slot when the first one is lost', async () => {
    const run = combined(
      {
        acquire: () => Promise.resolve(lease('short', 20)),
        renew: () => Promise.resolve(undefined),
      },
      { acquire: () => new Promise(() => undefined) },
    );
    await expect(admit(run)).rejects.toBeInstanceOf(ConcurrencyLeaseLostError);
    expect(run.failure()).toBeInstanceOf(ConcurrencyLeaseLostError);
  });
});
