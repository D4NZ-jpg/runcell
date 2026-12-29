import type {
  AgentSessionEvent,
  ModelRuntime,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { PiProviderResponse } from './pi-provider-gate';

type PiStreamSimple = ModelRuntime['streamSimple'];
type PiRetrySettings = ReturnType<SettingsManager['getRetrySettings']>;

/** Waits between the attempts of a request. Pi's own defaults. */
const WAITS_MS = [2_000, 4_000, 8_000];
/** The extra first attempt after a failure that has nothing to do with load. */
const EARLY_WAIT_MS = 500;
/** Longest time that the waits for one request may add up to, without jitter. */
const MAX_TOTAL_WAIT_MS = 60_000;

/** Server errors that say nothing about load, unlike `429`, `503` and `529`. */
const EARLY_RETRY_STATUSES = [500, 502, 504, 520, 524, 525];
const CONNECTION_LOST =
  /terminated|other side closed|socket|ECONNRESET|EPIPE|fetch failed|network.?error|connection.?(?:error|lost|closed|reset)|ended (?:before|without)/i;

/**
 * Picks how long Pi waits before it repeats a failed request of the agent.
 * Pi itself always waits 2, 4 and 8 seconds and ignores `Retry-After`.
 *
 * - A `Retry-After` is kept. Later waits for the same request are at least
 *   Pi's own, because the first promise did not hold.
 * - A lost connection or a plain server error gets one extra attempt after
 *   half a second. An overloaded provider does not.
 * - A wait that is too long for the run fails the request at once.
 *
 * Jitter only adds to a wait, so an outage is ridden out as long as before.
 */
export interface PiRetryWaits {
  /** Remember the response of each failed request that the agent sends. */
  observeRequests(runtime: ModelRuntime): void;
  /** Pick the waits of `settingsManager`'s session. */
  control(settingsManager: SettingsManager): void;
  onSessionEvent(event: AgentSessionEvent): void;
  /** Forget the failures of an earlier turn. */
  reset(): void;
}

export function createPiRetryWaits(options: {
  /** Epoch-ms time at which the run ends. Read at each failure. */
  getDeadline: () => number | undefined;
}): PiRetryWaits {
  const responses = new WeakMap<object, PiProviderResponse>();
  /** The waits for the current request that Pi began. */
  let waits: { waitMs: number; isEarly: boolean }[] = [];
  /** The next wait. Pi reads its settings after it reported the failure. */
  let next:
    { waitMs: number; isEarly: boolean; settings: PiRetrySettings } | undefined;

  const reset = () => {
    waits = [];
    next = undefined;
  };

  const decide = (message: {
    errorMessage?: string | undefined;
  }): NonNullable<typeof next> => {
    const response = responses.get(message);
    const askedMs = response && retryAfterMs(response);
    const isFirst = waits.length === 0;
    const isEarly =
      isFirst &&
      (askedMs === undefined
        ? isUnrelatedToLoad(response?.status, message.errorMessage)
        : askedMs < WAITS_MS[0]!);
    const hadEarlyAttempt = waits.some(wait => wait.isEarly);
    const waitMs = isEarly
      ? (askedMs ?? EARLY_WAIT_MS)
      : Math.max(
          askedMs ?? 0,
          WAITS_MS[waits.length - (hadEarlyAttempt ? 1 : 0)] ?? Infinity,
        );
    const leftMs = (options.getDeadline() ?? Infinity) - Date.now();
    const waitedMs = waits.reduce((sum, wait) => sum + wait.waitMs, 0);
    const maxRetries = WAITS_MS.length + (hadEarlyAttempt || isEarly ? 1 : 0);
    const enabled =
      waitedMs + waitMs <= MAX_TOTAL_WAIT_MS && waitMs < leftMs;
    // Pi doubles the base delay for each attempt, up to the maximum.
    const delayMs = enabled
      ? Math.ceil(Math.min(withJitter(waitMs), leftMs))
      : 0;
    return {
      waitMs,
      isEarly,
      settings: {
        enabled,
        maxRetries,
        baseDelayMs: delayMs,
        maxAgentDelayMs: delayMs,
      },
    };
  };

  return {
    observeRequests(runtime) {
      const inner = runtime.streamSimple.bind(runtime);
      const observed: PiStreamSimple = (model, context, requestOptions) => {
        // Pi passes its own callback only with the requests of the agent.
        const onResponse = requestOptions?.onResponse;
        if (!onResponse) return inner(model, context, requestOptions);
        let last: PiProviderResponse | undefined;
        const stream = inner(model, context, {
          ...requestOptions,
          onResponse: (response, responseModel) => {
            last = response;
            return onResponse(response, responseModel);
          },
        });
        void stream.result().then(
          message => {
            if (message.stopReason === 'error' && last) {
              responses.set(message, last);
            }
          },
          () => undefined,
        );
        return stream;
      };
      Object.defineProperty(runtime, 'streamSimple', {
        value: observed,
        configurable: true,
        writable: true,
      });
    },
    control(settingsManager) {
      const getDefaults = settingsManager.getRetrySettings.bind(settingsManager);
      settingsManager.getRetrySettings = () =>
        next?.settings ?? getDefaults();
    },
    onSessionEvent(event) {
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        if (event.message.stopReason === 'error') {
          next = decide(event.message);
        } else {
          reset();
        }
      } else if (event.type === 'auto_retry_start') {
        if (next) waits.push(next);
        next = undefined;
      } else if (event.type === 'compaction_start') {
        // Compaction reads the same settings for its own requests.
        next = undefined;
      }
    },
    reset,
  };
}

function isUnrelatedToLoad(
  status: number | undefined,
  errorMessage: string | undefined,
): boolean {
  // A connection can also be lost while a successful response streams.
  return status === undefined || status < 400
    ? CONNECTION_LOST.test(errorMessage ?? '')
    : EARLY_RETRY_STATUSES.includes(status);
}

/** Up to a quarter more, so that runs that failed together spread out. */
function withJitter(waitMs: number): number {
  const spreadMs = Math.min(2_000, Math.max(250, waitMs / 4));
  return waitMs + Math.random() * spreadMs;
}

/** The wait that a failed response asks for. */
function retryAfterMs({
  status,
  headers,
}: PiProviderResponse): number | undefined {
  if (status < 400) return undefined;
  const header = (name: string) =>
    Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  const exact = header('retry-after-ms')?.trim();
  if (exact && Number(exact) >= 0) return Number(exact);
  const value = header('retry-after')?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (seconds >= 0) return seconds * 1000;
  const until = Date.parse(value);
  return Number.isNaN(seconds) && !Number.isNaN(until)
    ? Math.max(0, until - Date.now())
    : undefined;
}
