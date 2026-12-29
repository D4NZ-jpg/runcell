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
  type ConcurrencyLease,
  type ConcurrencyLimiter,
  type ConcurrencyLimits,
  type ConcurrencyRequest,
  type ConcurrencyStats,
  type ConcurrencyWorkload,
} from 'runcell/concurrency';
import type { SlotCount } from './database.js';
import type { AccountOwnLimits } from './protocol.js';

export interface AccountWorkload extends ConcurrencyWorkload {
  /**
   * Share of `requestsPerMinute` that this workload may start, above 0. The
   * account's rate still caps it, so a share above 1 changes nothing.
   */
  rateMultiplier?: number;
}

/**
 * Limits for the requests of one account, shared by all processes. Every
 * account gets the same limits, unless it has its own.
 */
export interface AccountLimits<
  W extends string = string,
> extends ConcurrencyLimits<W> {
  /**
   * Requests that may start in a minute. They start evenly spaced, after a
   * burst. Omit for no rate limit.
   */
  requestsPerMinute?: number;
  /**
   * How many seconds of the rate may start at once when the account was
   * idle. Defaults to a burst of `maxConcurrent` requests.
   */
  burstSeconds?: number;
  workloads?: Readonly<Record<W, AccountWorkload>>;
}

/**
 * Reserve the account's next start time. Returns the wait until then, or
 * until the workload may ask for one when it may not yet, or `undefined`
 * when the wait is longer than `maxWaitMs`.
 */
export type ReserveStart = (options: {
  spacingMs: number;
  burstMs: number;
  maxWaitMs: number | undefined;
  /** A workload with a share of the rate, and the spacing of its share. */
  workload: { name: string; spacingMs: number } | undefined;
}) => Promise<{ waitMs: number; isReserved: boolean } | undefined>;

/**
 * Throw `ConcurrencyConfigError` for wrong limits. The result does the same
 * for a workload that they do not have.
 */
export function validateLimits<W extends string>(
  limits: AccountLimits<W>,
): (workload: W | undefined) => void {
  const { requestsPerMinute, burstSeconds, workloads } = limits;
  if (!(
    requestsPerMinute === undefined ||
    (Number.isFinite(requestsPerMinute) && requestsPerMinute > 0)
  )) {
    throw new ConcurrencyConfigError(
      '"limits.requestsPerMinute" must be a positive number.',
    );
  }
  if (!(
    burstSeconds === undefined ||
    (Number.isFinite(burstSeconds) && burstSeconds >= 0)
  )) {
    throw new ConcurrencyConfigError(
      '"limits.burstSeconds" must be a number of at least 0.',
    );
  }
  for (const [name, workload] of Object.entries<AccountWorkload>(
    workloads ?? {},
  )) {
    const share = workload.rateMultiplier;
    if (!(share === undefined || (Number.isFinite(share) && share > 0))) {
      throw new ConcurrencyConfigError(
        `"rateMultiplier" of workload "${name}" must be a positive number.`,
        { workload: name },
      );
    }
  }
  const resolved = resolveConcurrencyLimits(slotLimitsOf(limits));
  return workload => {
    resolveWorkload(resolved, workload);
  };
}

/** The common limits with the account's own in place of them. */
export function limitsOf<W extends string>(
  common: AccountLimits<W>,
  own: AccountOwnLimits,
): AccountLimits<W> {
  const { maxConcurrent, requestsPerMinute } = own;
  return {
    ...common,
    ...(maxConcurrent === null ? {} : { maxConcurrent }),
    ...(requestsPerMinute === null ? {} : { requestsPerMinute }),
  };
}

/** The limits of the slots: what the concurrency package understands. */
function slotLimitsOf<W extends string>({
  requestsPerMinute: _rate,
  burstSeconds: _burst,
  workloads,
  ...limits
}: AccountLimits<W>): ConcurrencyLimits<W> {
  if (!workloads) return limits;
  const slots = Object.entries<AccountWorkload>(workloads).map(
    ([name, { rateMultiplier: _share, ...workload }]) => [name, workload],
  );
  return {
    ...limits,
    workloads: Object.fromEntries(slots) as Record<W, ConcurrencyWorkload>,
  };
}

/** What the limiter's `stats()` reports for these counts. */
export function slotStatsOf(
  workloads: readonly string[],
  counts: readonly SlotCount[],
): ConcurrencyStats {
  const stats: ConcurrencyStats = { active: 0, queued: 0, workloads: {} };
  for (const name of workloads) {
    stats.workloads[name] = { active: 0, queued: 0 };
  }
  for (const { workload, isGranted, n } of counts) {
    // Another deployment may use a workload that this one does not have.
    const own = (stats.workloads[workload] ??= { active: 0, queued: 0 });
    const kind = isGranted ? 'active' : 'queued';
    own[kind] += n;
    stats[kind] += n;
  }
  return stats;
}

/** The slots and the request rate of one account, with fixed limits. */
export interface AccountLimiter<W extends string> extends Pick<
  ConcurrencyLimiter<W>,
  'name' | 'workloads' | 'validateWorkload' | 'renew' | 'release'
> {
  maxConcurrent: number;
  stats(): Promise<ConcurrencyStats<W>>;
  /** What is left of the time that the request may wait since `askedAt`. */
  remainingMs(
    request: ConcurrencyRequest<W>,
    askedAt: number,
  ): number | undefined;
  /** Wait for a slot. The time to wait counts from `askedAt`. */
  takeSlot(
    request: ConcurrencyRequest<W>,
    askedAt: number,
  ): Promise<ConcurrencyLease<W>>;
  /**
   * Hold the slot until the account may start a request. A workload with a
   * share of the rate first waits until its share allows a start, then asks
   * for the account's time. Returns the slot when it fails.
   */
  start(
    slot: ConcurrencyLease<W>,
    request: ConcurrencyRequest<W>,
    askedAt: number,
  ): Promise<ConcurrencyLease<W>>;
}

export function createAccountLimiter<W extends string>(options: {
  name: string;
  pool: PostgresPool;
  limits: AccountLimits<W>;
  tablePrefix: string | undefined;
  ensureSchema: boolean;
  reserveStart: ReserveStart;
  /** A request started. */
  countStart: () => Promise<unknown>;
}): AccountLimiter<W> {
  const { name, pool, reserveStart, countStart, tablePrefix, ensureSchema } =
    options;
  const { requestsPerMinute, burstSeconds, workloads } = options.limits;
  const spacingMs = requestsPerMinute ? 60_000 / requestsPerMinute : 0;
  const slots = createPostgresConcurrencyLimiter<W>({
    ...slotLimitsOf(options.limits),
    name,
    db: pool,
    ensureSchema,
    // A deployment can then change the limits without a new limiter name.
    onConflict: 'replace',
    ...(tablePrefix ? { tablePrefix } : {}),
  });
  const burstMs =
    burstSeconds === undefined
      ? spacingMs * (slots.limits.maxConcurrent - 1)
      : Math.max(0, burstSeconds * 1000 - spacingMs);

  const remainingMs = (request: ConcurrencyRequest<W>, askedAt: number) => {
    const { settings } = resolveWorkload(slots.limits, request.workload);
    const budgets = [request.timeoutMs, settings.maxWaitMs].filter(
      budget => budget !== undefined,
    );
    return budgets.length
      ? Math.max(0, Math.min(...budgets) - (performance.now() - askedAt))
      : undefined;
  };

  return {
    ...slots,
    maxConcurrent: slots.limits.maxConcurrent,
    remainingMs,
    takeSlot: (request, askedAt) =>
      slots.acquire({ ...request, timeoutMs: remainingMs(request, askedAt) }),
    async start(slot, request, askedAt) {
      const { signal } = request;
      let lease = slot;
      try {
        const share = lease.workload
          ? workloads?.[lease.workload]?.rateMultiplier
          : undefined;
        const turn =
          lease.workload && share && spacingMs
            ? { name: lease.workload, spacingMs: spacingMs / share }
            : undefined;
        for (;;) {
          const reservedAt = performance.now();
          const start = await reserveStart({
            spacingMs,
            burstMs,
            workload: turn,
            maxWaitMs: remainingMs(request, askedAt),
          });
          if (start === undefined) {
            throw new ConcurrencyTimeoutError(
              `"${name}" cannot start another request within the wait limit.`,
              { limiter: name },
            );
          }
          const now = () => performance.now();
          const startAt = now() + start.waitMs;
          if (start.waitMs <= 0) {
            lease = { ...lease, ttlMs: lease.ttlMs - (now() - reservedAt) };
          }
          while (now() < startAt) {
            await sleep(Math.min(startAt - now(), lease.ttlMs / 2), undefined, {
              signal,
            });
            const renewed = await slots.renew(lease, { signal });
            if (!renewed) throw new Error(`The slot of "${name}" expired.`);
            lease = renewed;
          }
          if (start.isReserved) break;
        }
        // A slow or failed count must not hold back the request.
        void countStart().catch(() => undefined);
        return lease;
      } catch (error) {
        await slots.release(lease).catch(() => undefined);
        throw signal.aborted ? signal.reason : error;
      }
    },
  };
}
