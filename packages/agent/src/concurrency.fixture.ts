import { createConcurrencyLimiter, type ConcurrencyLimiter } from './index.js';

/** A limiter that counts held slots, so tests can check the limit directly. */
export function trackedLimiter(capacity: number, name?: string) {
  const inner = createConcurrencyLimiter({ maxConcurrent: capacity });
  const state = { active: 0, peak: 0, grants: 0 };
  const limiter: ConcurrencyLimiter<'default'> = {
    name: name ?? inner.name,
    workloads: inner.workloads,
    async acquire(request) {
      const lease = await inner.acquire(request);
      state.active += 1;
      state.grants += 1;
      state.peak = Math.max(state.peak, state.active);
      return lease;
    },
    renew: (lease, options) => inner.renew(lease, options),
    async release(lease) {
      state.active -= 1;
      await inner.release(lease);
    },
  };
  return { limiter, inner, state };
}
