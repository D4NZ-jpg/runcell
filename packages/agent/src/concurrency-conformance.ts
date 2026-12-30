import { randomUUID } from 'node:crypto';
import type {
  ConcurrencyLease,
  ConcurrencyLimiter,
  ConcurrencyQueueOrder,
} from './concurrency.js';

/** Settings the suite asks a limiter factory to honor. */
export interface ConcurrencyConformanceSetup {
  /** `maxConcurrent`: maximum valid active leases. */
  capacity: number;
  /** Lease validity without renewal, in milliseconds. */
  leaseTtlMs: number;
  /** The `queueOrder` option of the suite. */
  queueOrder?: ConcurrencyQueueOrder;
}

export interface ConcurrencyConformanceOptions {
  /**
   * Create a fresh, empty limiter with `capacity` slots for requests with
   * `workload: undefined`, whose leases expire after `leaseTtlMs` without
   * renewal.
   */
  createLimiter(
    setup: ConcurrencyConformanceSetup,
  ): ConcurrencyLimiter | Promise<ConcurrencyLimiter>;
  /** Dispose a limiter after a case. */
  disposeLimiter?(limiter: ConcurrencyLimiter): void | Promise<void>;
  /**
   * Lease TTL used by expiry cases, in milliseconds. Raise it for backends
   * with coarse clocks or slow round trips. Defaults to 200.
   */
  leaseTtlMs?: number;
  /**
   * Also check that waiting requests get their slots in this order. Omit it
   * for a limiter with an order of its own.
   */
  queueOrder?: ConcurrencyQueueOrder;
}

/** One conformance check. Rejects with a descriptive error on violation. */
export interface ConcurrencyConformanceCase {
  name: string;
  run(): Promise<void>;
}

class ConformanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConcurrencyConformanceError';
  }
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new ConformanceError(message);
  }
}

const sleep = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

/** Resolve to `'pending'` if the promise has not settled within `ms`. */
async function settledWithin<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ value: T } | { error: unknown } | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'pending'>(resolve => {
    timer = setTimeout(() => {
      resolve('pending');
    }, ms);
  });
  try {
    return await Promise.race([
      promise.then(
        value => ({ value }),
        (error: unknown) => ({ error }),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Framework-agnostic limiter conformance suite. Register each case with
 * your test runner:
 *
 * ```ts
 * for (const c of concurrencyConformanceCases({ createLimiter })) {
 *   it(c.name, c.run, 20_000);
 * }
 * ```
 *
 * The cases cover atomic capacity, blocking and hand-off, idempotent and
 * stale-safe release and renewal, expiry recovery, and cancellation-safe
 * acquisition. With `queueOrder`, they also cover the order of the queue.
 */
export function concurrencyConformanceCases(
  options: ConcurrencyConformanceOptions,
): ConcurrencyConformanceCase[] {
  const ttl = options.leaseTtlMs ?? 200;
  const settle = Math.max(50, Math.round(ttl / 2));

  const withLimiter =
    (
      capacity: number,
      leaseTtlMs: number,
      body: (a: ConcurrencyLimiter) => Promise<void>,
    ) =>
    async () => {
      const limiter = await options.createLimiter({
        capacity,
        leaseTtlMs,
        ...(options.queueOrder ? { queueOrder: options.queueOrder } : {}),
      });
      try {
        await body(limiter);
      } finally {
        await options.disposeLimiter?.(limiter);
      }
    };

  const acquire = (
    limiter: ConcurrencyLimiter,
    signal = new AbortController().signal,
    rootRunStarted = false,
  ) => {
    const runId = randomUUID();
    return limiter.acquire({
      workload: undefined,
      runId,
      rootRunId: runId,
      parentRunId: undefined,
      rootRunStarted,
      requestId: randomUUID(),
      metadata: {},
      timeoutMs: undefined,
      signal,
    });
  };
  const renew = (limiter: ConcurrencyLimiter, lease: ConcurrencyLease) =>
    limiter.renew(lease, { signal: new AbortController().signal });

  // Long TTL for cases that must not observe expiry.
  const longTtl = Math.max(ttl * 50, 10_000);

  /** Queue `n1` (new), `s1` (started), `n2` and `s2`; return the grant order. */
  const servedOrder = async (limiter: ConcurrencyLimiter) => {
    const holder = await acquire(limiter);
    const served: string[] = [];
    const queued = ['n1', 's1', 'n2', 's2'].map(async label => {
      const lease = await acquire(limiter, undefined, label.startsWith('s'));
      served.push(label);
      await limiter.release(lease);
    });
    await sleep(settle);
    await limiter.release(holder);
    await Promise.all(queued);
    return served.join(' ');
  };

  const orderCases: Record<
    ConcurrencyQueueOrder,
    ConcurrencyConformanceCase[]
  > = {
    arrival: [
      {
        name: 'serves waiting requests in arrival order',
        run: withLimiter(1, longTtl, async limiter => {
          const served = await servedOrder(limiter);
          check(served === 'n1 s1 n2 s2', `served in the order ${served}`);
        }),
      },
    ],
    'started-first': [
      {
        name: 'serves started runs before new ones, each in arrival order',
        run: withLimiter(1, longTtl, async limiter => {
          const served = await servedOrder(limiter);
          check(served === 's1 s2 n1 n2', `served in the order ${served}`);
        }),
      },
      {
        name: 'started runs cannot hold back a new run forever',
        run: withLimiter(1, longTtl, async limiter => {
          const holder = await acquire(limiter);
          const served: string[] = [];
          // At each release, two requests of started runs are waiting.
          const started = Array.from({ length: 3 }, async () => {
            while (!served.includes('n') && served.length < 100) {
              const lease = await acquire(limiter, undefined, true);
              served.push('s');
              await sleep(1);
              await limiter.release(lease);
            }
          });
          const newRun = acquire(limiter).then(async lease => {
            served.push('n');
            await limiter.release(lease);
          });
          await sleep(settle);
          await limiter.release(holder);
          await Promise.all([...started, newRun]);
          const before = served.indexOf('n');
          check(
            before === 9,
            `${before} slots in a row went to started runs, not 9`,
          );
        }),
      },
    ],
  };
  orderCases['started-first'].push({
    name: 'keeps a slot for a new run when many slots are free at once',
    run: withLimiter(12, ttl, async limiter => {
      // Never renewed or released, so the slots expire together.
      await Promise.all(Array.from({ length: 12 }, () => acquire(limiter)));
      const stop = new AbortController();
      const served: string[] = [];
      const queued = ['n', ...Array.from({ length: 14 }, () => 's')].map(
        async label => {
          const lease = await acquire(limiter, stop.signal, label === 's');
          served.push(label);
          return lease;
        },
      );
      const end = Date.now() + ttl * 20;
      while (served.length < 12 && Date.now() < end) await sleep(1);
      const first = served.slice(0, 12);
      stop.abort(new Error('The case has ended.'));
      for (const result of await Promise.allSettled(queued)) {
        if (result.status === 'fulfilled') await limiter.release(result.value);
      }
      check(first.length === 12, 'the expired slots were not granted');
      check(
        first.includes('n'),
        'started runs got all slots of one allocation',
      );
    }),
  });

  return [
    ...(options.queueOrder ? orderCases[options.queueOrder] : []),
    {
      name: 'grants a lease with a unique id and a positive ttl',
      run: withLimiter(2, longTtl, async limiter => {
        const a = await acquire(limiter);
        const b = await acquire(limiter);
        check(typeof a.id === 'string' && a.id.length > 0, 'lease id is empty');
        check(a.id !== b.id, 'two grants share a lease id');
        check(a.ttlMs > 0, `lease ttlMs is ${a.ttlMs}`);
        await limiter.release(a);
        await limiter.release(b);
      }),
    },
    {
      name: 'never exceeds capacity under concurrent acquisition',
      run: withLimiter(2, longTtl, async limiter => {
        let active = 0;
        let peak = 0;
        const worker = async () => {
          for (let i = 0; i < 3; i += 1) {
            const lease = await acquire(limiter);
            active += 1;
            peak = Math.max(peak, active);
            await sleep(5);
            active -= 1;
            await limiter.release(lease);
          }
        };
        await Promise.all(Array.from({ length: 6 }, worker));
        check(peak <= 2, `observed ${peak} concurrent leases with capacity 2`);
        check(peak === 2, `capacity was never fully used (peak ${peak})`);
      }),
    },
    {
      name: 'blocks when full and grants after release',
      run: withLimiter(1, longTtl, async limiter => {
        const first = await acquire(limiter);
        const second = acquire(limiter);
        check(
          (await settledWithin(second, settle)) === 'pending',
          'second acquire was granted while the limiter was full',
        );
        await limiter.release(first);
        const granted = await settledWithin(second, longTtl);
        check(
          granted !== 'pending' && 'value' in granted,
          'waiting acquire was not granted after release',
        );
        await limiter.release(granted.value);
      }),
    },
    {
      name: 'release is idempotent',
      run: withLimiter(1, longTtl, async limiter => {
        const first = await acquire(limiter);
        await limiter.release(first);
        await limiter.release(first);
        const second = await acquire(limiter);
        // A duplicate release of `first` must not free `second`'s slot.
        await limiter.release(first);
        const third = acquire(limiter);
        check(
          (await settledWithin(third, settle)) === 'pending',
          'duplicate release freed capacity held by another lease',
        );
        await limiter.release(second);
        const granted = await settledWithin(third, longTtl);
        check(
          granted !== 'pending' && 'value' in granted,
          'third acquire not granted',
        );
        await limiter.release(granted.value);
      }),
    },
    {
      name: 'renewal extends a held lease past its original expiry',
      run: withLimiter(1, ttl, async limiter => {
        const lease = await acquire(limiter);
        let current: ConcurrencyLease = lease;
        const end = Date.now() + ttl * 3;
        while (Date.now() < end) {
          await sleep(Math.max(10, Math.round(ttl / 4)));
          const renewed = await renew(limiter, current);
          check(
            renewed !== undefined,
            'renewal of a held lease returned undefined',
          );
          check(renewed.id === lease.id, 'renewal changed the lease id');
          current = renewed;
        }
        const other = acquire(limiter);
        check(
          (await settledWithin(other, settle)) === 'pending',
          'a renewed lease lost its capacity',
        );
        await limiter.release(current);
        const granted = await settledWithin(other, longTtl);
        check(
          granted !== 'pending' && 'value' in granted,
          'acquire not granted after release',
        );
        await limiter.release(granted.value);
      }),
    },
    {
      name: 'expired leases become reclaimable',
      run: withLimiter(1, ttl, async limiter => {
        await acquire(limiter);
        // Never renewed or released, as if the worker crashed.
        const next = await settledWithin(acquire(limiter), ttl * 10);
        check(
          next !== 'pending' && 'value' in next,
          'capacity of an expired lease was not reclaimed',
        );
        await limiter.release(next.value);
      }),
    },
    {
      name: 'stale renew and release cannot affect a replacement lease',
      run: withLimiter(1, ttl, async limiter => {
        const stale = await acquire(limiter);
        const replacement = await settledWithin(acquire(limiter), ttl * 10);
        check(
          replacement !== 'pending' && 'value' in replacement,
          'replacement lease was not granted after expiry',
        );
        const fresh = replacement.value;
        check(fresh.id !== stale.id, 'replacement lease reused the stale id');
        check(
          (await renew(limiter, stale)) === undefined,
          'renewing an expired lease succeeded',
        );
        await limiter.release(stale);
        const contender = acquire(limiter);
        check(
          (await settledWithin(contender, Math.min(settle, ttl / 2))) ===
            'pending',
          'a stale release freed the replacement lease',
        );
        const renewed = await renew(limiter, fresh);
        check(
          renewed !== undefined,
          'replacement lease was lost after stale operations',
        );
        await limiter.release(fresh);
        const granted = await settledWithin(contender, longTtl);
        check(
          granted !== 'pending' && 'value' in granted,
          'contender not granted',
        );
        await limiter.release(granted.value);
      }),
    },
    {
      name: 'renew and release of an unknown lease are harmless',
      run: withLimiter(1, longTtl, async limiter => {
        const unknown: ConcurrencyLease = {
          id: randomUUID(),
          workload: undefined,
          ttlMs: 1000,
        };
        check(
          (await renew(limiter, unknown)) === undefined,
          'renewing an unknown lease returned a lease',
        );
        await limiter.release(unknown);
        const lease = await acquire(limiter);
        await limiter.release(lease);
      }),
    },
    {
      name: 'an already-aborted acquisition rejects without granting',
      run: withLimiter(1, longTtl, async limiter => {
        const controller = new AbortController();
        controller.abort(new Error('cancelled'));
        const result = await settledWithin(
          acquire(limiter, controller.signal),
          longTtl,
        );
        check(
          result !== 'pending' && 'error' in result,
          'aborted acquisition did not reject',
        );
        const lease = await settledWithin(acquire(limiter), settle * 4);
        check(
          lease !== 'pending' && 'value' in lease,
          'an aborted acquisition consumed capacity',
        );
        await limiter.release(lease.value);
      }),
    },
    {
      name: 'cancelling a queued acquisition removes it and leaks no permit',
      run: withLimiter(1, longTtl, async limiter => {
        const holder = await acquire(limiter);
        const controller = new AbortController();
        const reason = new Error('cancelled while queued');
        const cancelled = acquire(limiter, controller.signal);
        const behind = acquire(limiter);
        check(
          (await settledWithin(cancelled, settle)) === 'pending',
          'queued acquisition was granted while the limiter was full',
        );
        controller.abort(reason);
        const outcome = await settledWithin(cancelled, longTtl);
        check(
          outcome !== 'pending' && 'error' in outcome,
          'cancelled acquisition did not reject',
        );
        await limiter.release(holder);
        const granted = await settledWithin(behind, longTtl);
        check(
          granted !== 'pending' && 'value' in granted,
          'request queued behind a cancelled one was not granted',
        );
        await limiter.release(granted.value);
        const after = await settledWithin(acquire(limiter), longTtl);
        check(
          after !== 'pending' && 'value' in after,
          'capacity leaked after cancellation',
        );
        await limiter.release(after.value);
      }),
    },
  ];
}
