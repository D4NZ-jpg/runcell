import type {
  ConcurrencyLimits,
  ConcurrencyQueueOrder,
} from './concurrency.js';
import { ConcurrencyConfigError } from './errors.js';

/**
 * Validated limiter settings and the allocation algorithm every built-in
 * limiter shares, so in-memory and distributed limiters behave identically.
 * Exported from `runcell/concurrency` for custom limiter authors.
 */

export interface ResolvedWorkload {
  maxConcurrent: number;
  reserved: number;
  priority: number;
  maxWaitMs: number | undefined;
}

export interface ResolvedConcurrencyLimits<W extends string = string> {
  maxConcurrent: number;
  maxQueued: number | undefined;
  /** Omitted for `'arrival'`, the default. */
  queueOrder?: ConcurrencyQueueOrder;
  defaultWorkload: W | undefined;
  workloads: Readonly<Record<W, ResolvedWorkload>>;
}

/** The workload of a limiter configured without `workloads`. */
export const DEFAULT_WORKLOAD = 'default';

function fail(message: string, workload?: string): never {
  throw new ConcurrencyConfigError(
    message,
    workload !== undefined ? { workload } : {},
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function describe(value: unknown): string {
  try {
    // `JSON.stringify` returns undefined for undefined and functions.
    const text = JSON.stringify(value) as string | undefined;
    return text ?? typeof value;
  } catch {
    // Not serializable (a bigint, a cycle).
    return typeof value;
  }
}

function intAtLeast(
  minimum: 0 | 1,
  value: unknown,
  label: string,
  workload?: string,
): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    fail(
      `${label} must be a ${minimum === 0 ? 'non-negative' : 'positive'} integer, received: ${describe(value)}`,
      workload,
    );
  }
  return value as number;
}

/**
 * Validate limiter settings and fill defaults. Throws
 * `ConcurrencyConfigError` for non-integer or out-of-range limits, a
 * workload ceiling above `maxConcurrent`, a reservation above its workload
 * ceiling, reservations that add up to more than `maxConcurrent`, and an
 * unknown `defaultWorkload` or `queueOrder`.
 */
export function resolveConcurrencyLimits<W extends string>(
  limits: ConcurrencyLimits<W>,
): ResolvedConcurrencyLimits<W> {
  if (!isRecord(limits)) {
    fail('Concurrency limiter options must be an object.');
  }
  const maxConcurrent = intAtLeast(1, limits.maxConcurrent, '"maxConcurrent"');
  const maxQueued =
    limits.maxQueued === undefined
      ? undefined
      : intAtLeast(0, limits.maxQueued, '"maxQueued"');

  const queueOrder: unknown = limits.queueOrder ?? 'arrival';
  if (queueOrder !== 'arrival' && queueOrder !== 'started-first') {
    fail(
      `"queueOrder" must be "arrival" or "started-first", received: ${describe(queueOrder)}`,
    );
  }

  const rawWorkloads: unknown = limits.workloads;
  const entries: [string, unknown][] =
    rawWorkloads === undefined
      ? [[DEFAULT_WORKLOAD, {}]]
      : isRecord(rawWorkloads)
        ? Object.entries(rawWorkloads)
        : fail('"workloads" must be an object.');
  if (entries.length === 0) {
    fail('"workloads" must define at least one workload.');
  }

  const workloads: Record<string, ResolvedWorkload> = {};
  let totalReserved = 0;
  for (const [name, raw] of entries) {
    const label = `Workload "${name}"`;
    if (name.length === 0) {
      fail('Workload names must be non-empty.');
    }
    if (name === '__proto__') {
      // Assigning that key would change the prototype, not add a workload.
      fail(`${label} is not an allowed workload name.`, name);
    }
    if (!isRecord(raw)) {
      fail(`${label} must be an object.`, name);
    }
    const wMax =
      raw['maxConcurrent'] === undefined
        ? maxConcurrent
        : intAtLeast(1, raw['maxConcurrent'], `${label} maxConcurrent`, name);
    if (wMax > maxConcurrent) {
      fail(
        `${label} maxConcurrent (${wMax}) exceeds the limiter's maxConcurrent (${maxConcurrent}).`,
        name,
      );
    }
    const reserved =
      raw['reserved'] === undefined
        ? 0
        : intAtLeast(0, raw['reserved'], `${label} reserved`, name);
    if (reserved > wMax) {
      fail(
        `${label} reserved (${reserved}) exceeds its maxConcurrent (${wMax}).`,
        name,
      );
    }
    totalReserved += reserved;
    const priority = raw['priority'] ?? 0;
    if (!Number.isSafeInteger(priority)) {
      fail(
        `${label} priority must be an integer, received: ${describe(priority)}`,
        name,
      );
    }
    const maxWaitMs =
      raw['maxWaitMs'] === undefined
        ? undefined
        : intAtLeast(1, raw['maxWaitMs'], `${label} maxWaitMs`, name);
    workloads[name] = {
      maxConcurrent: wMax,
      reserved,
      priority: priority as number,
      maxWaitMs,
    };
  }
  if (totalReserved > maxConcurrent) {
    fail(
      `Reservations (${totalReserved}) exceed the limiter's maxConcurrent (${maxConcurrent}).`,
    );
  }

  const rawDefault: unknown = limits.defaultWorkload;
  let defaultWorkload: string | undefined;
  if (rawDefault !== undefined) {
    if (
      typeof rawDefault !== 'string' ||
      !Object.hasOwn(workloads, rawDefault)
    ) {
      fail(
        `"defaultWorkload" ${describe(rawDefault)} is not a configured workload.`,
      );
    }
    defaultWorkload = rawDefault;
  } else if (Object.hasOwn(workloads, DEFAULT_WORKLOAD)) {
    defaultWorkload = DEFAULT_WORKLOAD;
  } else if (entries.length === 1) {
    defaultWorkload = entries[0]?.[0];
  }

  // Validated above: the keys are exactly the configured workload names.
  return {
    maxConcurrent,
    maxQueued,
    ...(queueOrder === 'arrival' ? {} : { queueOrder }),
    defaultWorkload: defaultWorkload as W | undefined,
    workloads: workloads as Record<W, ResolvedWorkload>,
  };
}

/**
 * Resolve a request's workload. Throws `ConcurrencyConfigError` for an
 * unknown workload, or when none is selected and there is no default.
 */
export function resolveWorkload(
  limits: ResolvedConcurrencyLimits,
  workload: string | undefined,
): { name: string; settings: ResolvedWorkload } {
  const name = workload ?? limits.defaultWorkload;
  if (name === undefined) {
    fail(
      `This limiter has no default workload; select one of ${Object.keys(
        limits.workloads,
      )
        .map(w => `"${w}"`)
        .join(', ')}.`,
    );
  }
  const settings = Object.hasOwn(limits.workloads, name)
    ? limits.workloads[name]
    : undefined;
  if (!settings) {
    fail(`Unknown workload "${name}".`, name);
  }
  return { name, settings };
}

/**
 * Canonical JSON of resolved limits. Workers sharing a distributed limiter
 * must produce the same fingerprint; backends compare it to detect
 * conflicting settings. `queueOrder` is not part of it: it never changes how
 * many slots there are, so workers may differ while a new order rolls out.
 */
export function concurrencyLimitsFingerprint(
  limits: ResolvedConcurrencyLimits,
): string {
  const workloads = Object.keys(limits.workloads)
    .sort()
    .map(name => {
      const w = resolveWorkload(limits, name).settings;
      return [
        name,
        w.maxConcurrent,
        w.reserved,
        w.priority,
        w.maxWaitMs ?? null,
      ];
    });
  return JSON.stringify({
    v: 1,
    maxConcurrent: limits.maxConcurrent,
    maxQueued: limits.maxQueued ?? null,
    defaultWorkload: limits.defaultWorkload ?? null,
    workloads,
  });
}

/** A waiting request, as seen by the allocator. */
export interface ConcurrencyWaiter {
  id: string;
  workload: string;
  /** Enqueue order; lower is older. */
  seq: number;
  /**
   * With the order `'started-first'`: whether the run has started
   * (`rootRunStarted` of the request). Omit it for arrival order.
   */
  isStarted?: boolean;
}

/** After how many slots in a row for started runs a new run gets one. */
const MAX_STARTED_IN_A_ROW = 9;

/**
 * The waiting requests in the order in which they get slots: by priority, then
 * by age. With started requests, a new run of a workload goes after as many
 * started requests of its priority as are left of the nine in a row, and the
 * next new run after nine more.
 */
function inGrantOrder(
  limits: ResolvedConcurrencyLimits,
  waiters: readonly ConcurrencyWaiter[],
  startedInARow: ReadonlyMap<string, number>,
): ConcurrencyWaiter[] {
  const startedOf = new Map<number, number>();
  const newOf = new Map<string, number>();
  const placed: {
    waiter: ConcurrencyWaiter;
    priority: number;
    isStarted: boolean;
    /** How many started requests of the same priority go first. */
    place: number;
  }[] = [];
  for (const waiter of [...waiters].sort((a, b) => a.seq - b.seq)) {
    const { workload, isStarted = false } = waiter;
    if (!Object.hasOwn(limits.workloads, workload)) continue;
    const { priority } = resolveWorkload(limits, workload).settings;
    let place: number;
    if (isStarted) {
      place = (startedOf.get(priority) ?? 0) + 1;
      startedOf.set(priority, place);
    } else {
      const before = newOf.get(workload) ?? 0;
      const left = MAX_STARTED_IN_A_ROW - (startedInARow.get(workload) ?? 0);
      place = Math.max(0, left) + before * MAX_STARTED_IN_A_ROW;
      newOf.set(workload, before + 1);
    }
    placed.push({ waiter, priority, isStarted, place });
  }
  for (const entry of placed) {
    // After the last started request, new runs keep the order of their age.
    entry.place = Math.min(entry.place, startedOf.get(entry.priority) ?? 0);
  }
  return placed
    .sort(
      (a, b) =>
        b.priority - a.priority ||
        a.place - b.place ||
        Number(b.isStarted) - Number(a.isStarted) ||
        a.waiter.seq - b.waiter.seq,
    )
    .map(({ waiter }) => waiter);
}

/**
 * Choose which waiting requests to grant now. Deterministic: callers run it
 * inside their atomic section with the valid active slot counts (expired
 * leases already removed) and live waiters.
 *
 * `startedInARow` holds, by workload, how many slots started runs got since
 * the workload last started a new run. A limiter that sets `isStarted` keeps
 * one map with its slots and passes it to each call, which updates it. All
 * workers that share the slots must share it. Then started runs cannot hold
 * back new ones forever.
 *
 * - Total active never exceeds `maxConcurrent`; a workload's active never
 *   exceeds its `maxConcurrent`.
 * - Strict reservations: a grant to workload W is allowed only if every
 *   other workload's unmet reservation still fits in the remaining
 *   capacity. Reserved slots stay idle rather than being lent.
 * - Higher priority first among workloads with room; ties go to the oldest
 *   head of queue; FIFO within a workload.
 * - Waiters with `isStarted` go before the others of the same priority, except
 *   that a new run gets a slot after at most nine in a row for started runs.
 * - A workload blocked by its own ceiling or by reservations never blocks
 *   another workload.
 */
export function selectConcurrencyGrants(
  limits: ResolvedConcurrencyLimits,
  activeByWorkload: ReadonlyMap<string, number>,
  waiters: readonly ConcurrencyWaiter[],
  startedInARow = new Map<string, number>(),
): string[] {
  const active = new Map<string, number>();
  let total = 0;
  for (const [workload, count] of activeByWorkload) {
    active.set(workload, count);
    total += count;
  }

  const unmetReservations = (except: string): number => {
    let sum = 0;
    for (const [name, settings] of Object.entries(limits.workloads)) {
      if (name !== except) {
        sum += Math.max(0, settings.reserved - (active.get(name) ?? 0));
      }
    }
    return sum;
  };

  const grants: string[] = [];
  // A grant never makes room for a workload that had none, so one pass is
  // enough, and a blocked workload stays blocked.
  const blocked = new Set<string>();
  for (const { id, workload, isStarted } of inGrantOrder(
    limits,
    waiters,
    startedInARow,
  )) {
    if (total >= limits.maxConcurrent) break;
    if (blocked.has(workload)) continue;
    const { maxConcurrent } = resolveWorkload(limits, workload).settings;
    if (
      (active.get(workload) ?? 0) >= maxConcurrent ||
      total + 1 + unmetReservations(workload) > limits.maxConcurrent
    ) {
      blocked.add(workload);
      continue;
    }
    active.set(workload, (active.get(workload) ?? 0) + 1);
    total += 1;
    grants.push(id);
    if (isStarted) {
      for (const name of Object.keys(limits.workloads)) {
        const count = (startedInARow.get(name) ?? 0) + 1;
        startedInARow.set(name, Math.min(count, MAX_STARTED_IN_A_ROW));
      }
    } else {
      startedInARow.set(workload, 0);
    }
  }
  return grants;
}
