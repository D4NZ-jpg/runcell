import {
  ConcurrencyQueueFullError,
  type ConcurrencyLease,
  type ConcurrencyRequest,
} from 'runcell/concurrency';
import { expect, it } from 'vitest';
import { createLeaseLimiter } from './lease-limiter.js';
import type { AccountLimiter } from './limits.js';

const full = () => new ConcurrencyQueueFullError('full', { limiter: 'a' });

/** Waits for a slot at first, then finds the queue full `timesFull` times. */
function setup(timesFull: number, remainingMs?: number) {
  let maxConcurrent = 1;
  let asked = 0;
  const slot: ConcurrencyLease = {
    id: 'slot',
    workload: undefined,
    ttlMs: 30_000,
  };
  const limiter: AccountLimiter<string> = {
    name: 'a',
    maxConcurrent,
    remainingMs: () => remainingMs,
    takeSlot({ signal }) {
      asked += 1;
      if (asked === 1) {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            reject(signal.reason as Error);
          });
        });
      }
      return asked <= 1 + timesFull
        ? Promise.reject(full())
        : Promise.resolve(slot);
    },
    start: lease => Promise.resolve(lease),
    renew: lease => Promise.resolve(lease),
    release: () => Promise.resolve(),
    stats: () => Promise.reject(new Error('not used')),
  };
  const request: ConcurrencyRequest = {
    workload: undefined,
    runId: 'run',
    rootRunId: 'run',
    parentRunId: undefined,
    requestId: 'request',
    metadata: {},
    timeoutMs: undefined,
    signal: new AbortController().signal,
  };
  const leaseLimiter = createLeaseLimiter<string>({
    name: 'a',
    workloads: undefined,
    validateWorkload: () => undefined,
    ownLimits: () =>
      Promise.resolve({ maxConcurrent, requestsPerMinute: null }),
    limiterOf: () => limiter,
    latest: () => limiter,
  });
  return {
    slot,
    acquire: () => {
      const acquired = leaseLimiter.acquire(request);
      maxConcurrent = 2;
      return acquired;
    },
  };
}

it('keeps waiting when its place in a full queue is taken while limits change', async () => {
  const { acquire, slot } = setup(2);
  await expect(acquire()).resolves.toBe(slot);
});

it('ends that wait with the time of the request', async () => {
  const { acquire } = setup(2, 0);
  await expect(acquire()).rejects.toBeInstanceOf(ConcurrencyQueueFullError);
});
