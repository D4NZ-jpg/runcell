import { setTimeout as sleep } from 'node:timers/promises';
import {
  ConcurrencyQueueFullError,
  type ConcurrencyLimiter,
} from 'runcell/concurrency';
import type { AccountLimiter } from './limits.js';
import type { AccountOwnLimits } from './protocol.js';

/** How often a waiting request looks for a change of the account's limits. */
const WATCH_INTERVAL_MS = 1000;

/** How soon a request asks again whose place in the queue was taken. */
const REQUEUE_INTERVAL_MS = 100;

const limitsChanged = new Error('The limits of the account changed.');

/** What the limiter of a lease needs from the account's limiters. */
export interface LeaseLimiterOptions<W extends string> {
  name: string;
  workloads: readonly W[] | undefined;
  validateWorkload: (workload: W | undefined) => void;
  /** The account's own limits now, or `undefined` when it is gone. */
  ownLimits: () => Promise<AccountOwnLimits | undefined>;
  /** The limiter that applies the given own limits. */
  limiterOf: (own: AccountOwnLimits) => AccountLimiter<W>;
  /** The limiter made last, for the slots that it or an earlier one gave. */
  latest: () => AccountLimiter<W>;
}

/**
 * The limiter of a lease. A run keeps its lease for a whole attempt, so this
 * one reads the account's own limits before each request and uses the
 * limiter that applies them. While the request waits for a slot, it looks for
 * a change of the limits, and then asks again with the limiter of the new
 * ones: a request that keeps waiting with old limits would put them back in
 * force. A request that has its slot keeps it, and its start time.
 */
export function createLeaseLimiter<W extends string>({
  name,
  workloads,
  validateWorkload,
  ownLimits,
  limiterOf,
  latest,
}: LeaseLimiterOptions<W>): ConcurrencyLimiter<W> {
  return {
    name,
    ...(workloads ? { workloads } : {}),
    validateWorkload,
    async acquire(request) {
      const askedAt = performance.now();
      let hadPlace = false;
      for (;;) {
        const own = await ownLimits();
        const limiter = own ? limiterOf(own) : latest();
        const changed = new AbortController();
        const forward = () => {
          changed.abort(request.signal.reason);
        };
        if (request.signal.aborted) forward();
        request.signal.addEventListener('abort', forward, { once: true });
        void watch(own, ownLimits, changed);
        let slot;
        try {
          slot = await limiter.takeSlot(
            { ...request, signal: changed.signal },
            askedAt,
          );
        } catch (error) {
          const canRequeue =
            hadPlace &&
            error instanceof ConcurrencyQueueFullError &&
            limiter.remainingMs(request, askedAt) !== 0;
          if (error !== limitsChanged && !canRequeue) throw error;
          hadPlace = true;
          if (canRequeue) await sleep(REQUEUE_INTERVAL_MS);
        } finally {
          request.signal.removeEventListener('abort', forward);
          changed.abort(limitsChanged);
        }
        if (slot) return limiter.start(slot, request, askedAt);
      }
    },
    renew: (lease, options) => latest().renew(lease, options),
    release: lease => latest().release(lease),
    stats: () => latest().stats(),
  };
}

/**
 * Abort `changed` when the account's own limits are no longer `own`. Ends
 * when `changed` aborts. When the limits cannot be read, it looks again
 * after the next interval. Never rejects.
 */
async function watch(
  own: AccountOwnLimits | undefined,
  ownLimits: () => Promise<AccountOwnLimits | undefined>,
  changed: AbortController,
): Promise<void> {
  const { signal } = changed;
  for (;;) {
    try {
      await sleep(WATCH_INTERVAL_MS, undefined, { signal });
    } catch {
      return;
    }
    const now = await ownLimits().catch(() => undefined);
    if (now && JSON.stringify(now) !== JSON.stringify(own)) {
      changed.abort(limitsChanged);
    }
  }
}
