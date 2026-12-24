import { setTimeout as sleep } from 'node:timers/promises';
import {
  createPostgresConcurrencyLimiter,
  type PostgresPool,
} from '@runcell/postgres-concurrency';
import {
  ConcurrencyConfigError,
  ConcurrencyTimeoutError,
  resolveConcurrencyLimits,
  resolveWorkload,
  type ConcurrencyLimiter,
  type ConcurrencyLimits,
} from 'runcell/concurrency';

/**
 * Limits for the requests of one account, shared by all processes. Every
 * account gets the same limits.
 */
export interface AccountLimits<
  W extends string = string,
> extends ConcurrencyLimits<W> {
  /**
   * Requests that may start in a minute. They start evenly spaced, after a
   * burst of at most `maxConcurrent`. Omit for no rate limit.
   */
  requestsPerMinute?: number;
}

/**
 * Reserve the account's next start time. Returns the wait until then, or
 * `undefined` when it is longer than `maxWaitMs`.
 */
export type ReserveStart = (options: {
  spacingMs: number;
  burstMs: number;
  maxWaitMs: number | undefined;
}) => Promise<number | undefined>;

/**
 * Throw `ConcurrencyConfigError` for wrong limits. The result does the same
 * for a workload that they do not have.
 */
export function validateLimits<W extends string>({
  requestsPerMinute,
  ...limits
}: AccountLimits<W>): (workload: W | undefined) => void {
  const isValid =
    requestsPerMinute === undefined ||
    (Number.isFinite(requestsPerMinute) && requestsPerMinute > 0);
  if (!isValid) {
    throw new ConcurrencyConfigError(
      '"limits.requestsPerMinute" must be a positive number.',
    );
  }
  const resolved = resolveConcurrencyLimits(limits);
  return workload => {
    resolveWorkload(resolved, workload);
  };
}

export function createAccountLimiter<W extends string>(options: {
  name: string;
  pool: PostgresPool;
  limits: AccountLimits<W>;
  tablePrefix: string | undefined;
  ensureSchema: boolean;
  reserveStart: ReserveStart;
}) {
  const { name, pool, reserveStart, tablePrefix, ensureSchema } = options;
  const { requestsPerMinute, ...limits } = options.limits;
  const spacingMs = requestsPerMinute ? 60_000 / requestsPerMinute : 0;
  const slots = createPostgresConcurrencyLimiter<W>({
    ...limits,
    name,
    db: pool,
    ensureSchema,
    // A deployment can then change the limits without a new limiter name.
    onConflict: 'replace',
    ...(tablePrefix ? { tablePrefix } : {}),
  });

  const limiter: ConcurrencyLimiter<W> = {
    ...slots,
    /** Take a slot, then hold it until the account may start a request. */
    async acquire(request) {
      const { signal } = request;
      const startedAt = performance.now();
      let lease = await slots.acquire(request);
      try {
        const workload =
          lease.workload && slots.limits.workloads[lease.workload];
        const budgets = [request.timeoutMs, workload?.maxWaitMs].filter(
          budget => budget !== undefined,
        );
        const askedAt = performance.now();
        const waitMs = await reserveStart({
          spacingMs,
          burstMs: spacingMs * (slots.limits.maxConcurrent - 1),
          maxWaitMs: budgets.length
            ? Math.max(0, Math.min(...budgets) - (askedAt - startedAt))
            : undefined,
        });
        if (waitMs === undefined) {
          throw new ConcurrencyTimeoutError(
            `"${name}" cannot start another request within the wait limit.`,
            { limiter: name },
          );
        }
        const now = () => performance.now();
        const startAt = now() + waitMs;
        if (waitMs <= 0) {
          return { ...lease, ttlMs: lease.ttlMs - (now() - askedAt) };
        }
        while (now() < startAt) {
          await sleep(Math.min(startAt - now(), lease.ttlMs / 2), undefined, {
            signal,
          });
          const renewed = await slots.renew(lease, { signal });
          if (!renewed) throw new Error(`The slot of "${name}" expired.`);
          lease = renewed;
        }
        return lease;
      } catch (error) {
        await slots.release(lease).catch(() => undefined);
        throw signal.aborted ? signal.reason : error;
      }
    },
  };
  return { limiter, stats: () => slots.stats() };
}
