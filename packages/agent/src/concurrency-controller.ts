import { randomUUID } from 'node:crypto';
import type {
  PiProviderRequestGate,
  PiProviderRequestPermit,
} from '@local/harness-pi-raw';
import type {
  ConcurrencyEvent,
  ConcurrencyLease,
  ConcurrencyReleaseOutcome,
} from './concurrency.js';
import {
  ConcurrencyConfigError,
  ConcurrencyError,
  ConcurrencyLeaseLostError,
  ConcurrencyLimiterError,
  ConcurrencyQueueFullError,
  ConcurrencyTimeoutError,
} from './errors.js';
import {
  clearLongTimeout,
  setLongTimeout,
  type LongTimeout,
} from './long-timeout.js';
import {
  isRunBudgetReason,
  type RunConcurrencyContext,
  type RunContext,
} from './run-context.js';

/** Renewal retry cadence after a transient failure, in milliseconds. */
const RENEW_RETRY_MAX_MS = 1_000;
/**
 * How long RunCell waits for `release` before moving on. A release that
 * fails or times out emits `release-failed`; lease expiry recovers the slot.
 */
const RELEASE_TIMEOUT_MS = 5_000;

// Distributive over the union so each event keeps its own fields.
type EventInput = ConcurrencyEvent extends infer E
  ? E extends ConcurrencyEvent
    ? Omit<E, keyof ConcurrencyEventIds | 'timestamp'>
    : never
  : never;

interface ConcurrencyEventIds {
  limiter: string;
  workload: string | undefined;
  runId: string;
  rootRunId: string;
  parentRunId: string | undefined;
  requestId: string;
}

export interface RunConcurrency {
  /** Gate handed to the Pi adapter; consulted before every provider request. */
  gate: PiProviderRequestGate;
  /**
   * The run's first concurrency failure (timeout, queue full, limiter,
   * config, lease lost). Once set, every later request is denied with it.
   */
  failure(): ConcurrencyError | undefined;
  /** Release every held slot. Idempotent. */
  dispose(): Promise<void>;
}

/**
 * RunCell-owned slot lifecycle for one run: deadline-bounded,
 * cancellation-safe acquisition; renewal until the request ends; lease-loss
 * abort; idempotent, bounded release; and structured events.
 */
export function createRunConcurrency(
  context: RunContext & { concurrency: RunConcurrencyContext },
  onEvent: (event: ConcurrencyEvent) => void,
): RunConcurrency {
  const { limiter, workload, metadata } = context.concurrency;
  const limiterName = limiter.name;
  let failure: ConcurrencyError | undefined;
  const permits = new Set<{
    release(o: ConcurrencyReleaseOutcome): Promise<void>;
  }>();

  const ids = (requestId: string): ConcurrencyEventIds => ({
    limiter: limiterName,
    workload,
    runId: context.runId,
    rootRunId: context.rootRunId,
    parentRunId: context.parentRunId,
    requestId,
  });
  const emit = (requestId: string, event: EventInput) => {
    try {
      onEvent({
        ...ids(requestId),
        ...event,
        timestamp: Date.now(),
      });
    } catch {
      // Observers never affect slot handling.
    }
  };
  const fail = (error: ConcurrencyError): ConcurrencyError => {
    failure ??= error;
    return error;
  };

  const releaseQuietly = async (lease: ConcurrencyLease, requestId: string) => {
    try {
      await withTimeout(limiter.release(lease), RELEASE_TIMEOUT_MS);
    } catch (error) {
      emit(requestId, { type: 'release-failed', leaseId: lease.id, error });
    }
  };

  const admit: PiProviderRequestGate['admit'] = async ({ signal }) => {
    if (failure) {
      throw failure;
    }
    const cancelSignals = [context.signal, signal].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    const cancelled = cancelSignals.find(s => s.aborted);
    if (cancelled) {
      throw cancelled.reason;
    }

    const requestId = randomUUID();
    const startedAt = Date.now();
    const deadline = context.deadline;
    emit(requestId, { type: 'wait-started', deadline });

    // Timers may fire a millisecond early against Date.now(); a run-budget
    // abort at the deadline is the same event.
    const deadlineReached = () =>
      deadline !== undefined &&
      (Date.now() >= deadline - 5 ||
        cancelSignals.some(s => s.aborted && isRunBudgetReason(s.reason)));
    const timeoutError = (cause?: unknown) =>
      new ConcurrencyTimeoutError(
        `No "${limiterName}" concurrency slot was free within the run's time budget (waited ${Date.now() - startedAt} ms).`,
        { ...ids(requestId), ...(cause !== undefined ? { cause } : {}) },
      );

    const deadlineController = new AbortController();
    const acquireSignal = AbortSignal.any([
      ...cancelSignals,
      deadlineController.signal,
    ]);
    // Against the clock now, not `startedAt`: the observer may have been slow.
    const budgetSpent = () => deadline !== undefined && Date.now() >= deadline;
    let timer: LongTimeout | undefined;
    if (deadline !== undefined) {
      timer = setLongTimeout(() => {
        deadlineController.abort(timeoutError());
      }, deadline - Date.now());
    }

    // Classify a failed or abandoned acquisition. Deadline wins over a
    // cancellation signal that fired at the same instant (the run budget).
    const classify = (error: unknown): unknown => {
      const waitMs = Date.now() - startedAt;
      if (
        deadlineController.signal.aborted ||
        deadlineReached() ||
        isInstance(error, ConcurrencyTimeoutError)
      ) {
        emit(requestId, { type: 'timed-out', waitMs });
        return fail(
          isInstance(error, ConcurrencyTimeoutError)
            ? new ConcurrencyTimeoutError(messageOf(error), {
                ...ids(requestId),
                cause: error,
              })
            : timeoutError(error),
        );
      }
      const cancel = cancelSignals.find(s => s.aborted);
      if (cancel) {
        emit(requestId, { type: 'wait-cancelled', waitMs });
        return cancel.reason;
      }
      if (isInstance(error, ConcurrencyQueueFullError)) {
        emit(requestId, { type: 'queue-full', waitMs });
        return fail(
          new ConcurrencyQueueFullError(messageOf(error), {
            ...ids(requestId),
            cause: error,
          }),
        );
      }
      if (isInstance(error, ConcurrencyConfigError)) {
        emit(requestId, { type: 'config-error', error });
        return fail(
          new ConcurrencyConfigError(messageOf(error), {
            ...ids(requestId),
            cause: error,
          }),
        );
      }
      emit(requestId, { type: 'limiter-error', waitMs, error });
      return fail(
        new ConcurrencyLimiterError(
          `Concurrency limiter "${limiterName}" failed; the provider request was not sent.`,
          { ...ids(requestId), cause: error },
        ),
      );
    };

    let lease: ConcurrencyLease;
    try {
      lease = await abandonOnAbort(
        Promise.resolve().then(() => {
          if (budgetSpent()) {
            throw timeoutError();
          }
          return limiter.acquire({
            workload,
            runId: context.runId,
            requestId,
            rootRunId: context.rootRunId,
            parentRunId: context.parentRunId,
            metadata,
            timeoutMs:
              deadline !== undefined ? deadline - Date.now() : undefined,
            signal: acquireSignal,
          });
        }),
        acquireSignal,
        // A grant that lands after we stopped waiting is returned at once.
        late => void releaseQuietly(late, requestId),
      );
    } catch (error) {
      throw classify(error);
    } finally {
      clearLongTimeout(timer);
    }

    // Granted concurrently with cancellation or the deadline: give it back.
    if (acquireSignal.aborted || budgetSpent()) {
      await releaseQuietly(lease, requestId);
      throw classify(
        acquireSignal.aborted ? acquireSignal.reason : timeoutError(),
      );
    }
    if (!isValidLease(lease)) {
      const candidate: unknown = lease;
      if (
        candidate != null &&
        typeof (candidate as { id?: unknown }).id === 'string'
      ) {
        await releaseQuietly(candidate as ConcurrencyLease, requestId);
      }
      throw classify(
        new TypeError('Concurrency limiter returned an invalid lease.'),
      );
    }

    return createPermit(lease, requestId, Date.now() - startedAt);
  };

  const createPermit = (
    granted: ConcurrencyLease,
    requestId: string,
    waitMs: number,
  ): PiProviderRequestPermit => {
    const revoke = new AbortController();
    const acquiredAt = performance.now();
    let current = granted;
    let localExpiry = acquiredAt + granted.ttlMs;
    let renewTimer: LongTimeout | undefined;
    let renewing: AbortController | undefined;
    const state: { releasing: Promise<void> | undefined } = {
      releasing: undefined,
    };
    // A call, not a property read, so narrowing survives no await.
    const released = () => state.releasing !== undefined;

    // Never later than halfway to the local expiry, whatever the backend
    // suggests, so a slow renewal still completes before the estimate.
    const scheduleRenew = (delay: number) => {
      const left = localExpiry - performance.now();
      renewTimer = setLongTimeout(
        () => void renew(),
        Math.min(delay, left / 2),
      );
    };

    const lose = (): ConcurrencyLeaseLostError => {
      const error = new ConcurrencyLeaseLostError(
        `Concurrency slot on "${limiterName}" was lost; the provider request was aborted.`,
        ids(requestId),
      );
      if (released()) return error;
      fail(error);
      emit(requestId, {
        type: 'lease-lost',
        leaseId: current.id,
        holdMs: Math.round(performance.now() - acquiredAt),
      });
      revoke.abort(error);
      void release('lease-lost');
      return error;
    };

    const renew = async () => {
      if (released()) return;
      const sentAt = performance.now();
      const remaining = localExpiry - sentAt;
      if (remaining <= 0) {
        lose();
        return;
      }
      const control = new AbortController();
      renewing = control;
      const timeout = setLongTimeout(() => {
        control.abort(
          new Error('Renewal did not complete before lease expiry.'),
        );
      }, remaining);
      try {
        const next = await abandonOnAbort(
          Promise.resolve().then(() =>
            limiter.renew(current, { signal: control.signal }),
          ),
          control.signal,
          () => undefined,
        );
        if (released()) return;
        if (next === undefined) {
          lose();
          return;
        }
        if (!isValidLease(next) || next.id !== current.id) {
          throw new TypeError(
            'Concurrency limiter returned an invalid renewal.',
          );
        }
        current = next;
        // Conservative: measured from when the renewal was sent.
        localExpiry = sentAt + next.ttlMs;
        scheduleRenew(next.renewAfterMs ?? next.ttlMs / 2);
      } catch (error) {
        if (released()) return;
        emit(requestId, { type: 'renewal-failed', leaseId: current.id, error });
        const left = localExpiry - performance.now();
        if (left <= 0) {
          lose();
          return;
        }
        scheduleRenew(RENEW_RETRY_MAX_MS);
      } finally {
        clearLongTimeout(timeout);
        renewing = undefined;
      }
    };

    const release = (outcome: ConcurrencyReleaseOutcome): Promise<void> => {
      if (state.releasing) return state.releasing;
      clearLongTimeout(renewTimer);
      renewing?.abort(new Error('The permit was released.'));
      permits.delete(handle);
      state.releasing = (async () => {
        await releaseQuietly(current, requestId);
        emit(requestId, {
          type: 'released',
          leaseId: current.id,
          holdMs: Math.round(performance.now() - acquiredAt),
          outcome,
        });
      })();
      return state.releasing;
    };

    const handle = { release };
    permits.add(handle);
    scheduleRenew(granted.renewAfterMs ?? granted.ttlMs / 2);
    emit(requestId, { type: 'acquired', leaseId: granted.id, waitMs });
    // A blocking observer may have outlived the lease; another holder can
    // already have the slot, and no timer could run to notice.
    if (performance.now() >= localExpiry) {
      throw lose();
    }
    return {
      signal: revoke.signal,
      release: outcome => release(outcome),
    };
  };

  return {
    gate: { admit },
    failure: () => failure,
    async dispose() {
      await Promise.all([...permits].map(p => p.release('cancelled')));
    },
  };
}

/**
 * Require a slot from every part for each request, taken in order. All runs
 * use the same order (the agent's limit, then the login's), so two runs never
 * hold a slot that the other one waits for.
 */
export function combineRunConcurrency(
  parts: readonly RunConcurrency[],
): RunConcurrency | undefined {
  if (parts.length < 2) return parts[0];
  return {
    gate: {
      async admit(request) {
        const permits: PiProviderRequestPermit[] = [];
        const release: PiProviderRequestPermit['release'] = async outcome => {
          await Promise.all(permits.map(permit => permit.release(outcome)));
        };
        try {
          for (const part of parts) {
            // A slot that is already held can be lost during the next wait.
            const signals = [request.signal, ...permits.map(p => p.signal)];
            permits.push(
              await part.gate.admit({
                ...request,
                signal: AbortSignal.any(
                  signals.filter(signal => signal !== undefined),
                ),
              }),
            );
          }
        } catch (error) {
          await release('cancelled');
          throw error;
        }
        return {
          signal: AbortSignal.any(permits.map(permit => permit.signal)),
          release,
        };
      },
    },
    failure: () =>
      parts.map(part => part.failure()).find(error => error !== undefined),
    async dispose() {
      await Promise.all(parts.map(part => part.dispose()));
    },
  };
}

function isValidLease(value: unknown): value is ConcurrencyLease {
  if (value == null || typeof value !== 'object') return false;
  const lease = value as Partial<ConcurrencyLease>;
  return (
    typeof lease.id === 'string' &&
    lease.id.length > 0 &&
    typeof lease.ttlMs === 'number' &&
    Number.isFinite(lease.ttlMs) &&
    lease.ttlMs > 0
  );
}

/** `instanceof` that treats a throwing check (an exotic proxy) as `false`. */
export function isInstance(
  value: unknown,
  ctor: abstract new (...args: never[]) => object,
): boolean {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

function messageOf(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'Concurrency limiter failed.';
  }
}

/**
 * Settle with `promise` unless `signal` aborts first, in which case reject
 * with the abort reason at once and hand any later fulfillment to `onLate`.
 */
function abandonOnAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onLate: (value: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let abandoned = false;
    const onAbort = () => {
      abandoned = true;
      reject(signal.reason as Error);
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        if (abandoned) {
          if (value !== undefined) onLate(value);
        } else {
          resolve(value);
        }
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (!abandoned) reject(error as Error); // eslint-disable-line @typescript-eslint/no-unnecessary-type-assertion
      },
    );
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve().then(() => promise),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Release did not complete within ${ms} ms.`));
      }, ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}
