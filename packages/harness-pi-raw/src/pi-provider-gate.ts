import { randomUUID } from 'node:crypto';
import { FifoQueue } from './fifo-queue';
import { emitObservation } from './pi-telemetry';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

type PiStreamSimple = ModelRuntime['streamSimple'];
type PiModel = Parameters<PiStreamSimple>[0];
type PiRequestOptions = NonNullable<Parameters<PiStreamSimple>[2]>;
type PiEventStream = ReturnType<PiStreamSimple>;
type PiStreamEvent = PiEventStream extends AsyncIterable<infer E> ? E : never;
type PiAssistantMessage = Awaited<ReturnType<PiEventStream['result']>>;
type PiUsage = PiAssistantMessage['usage'];

/*
 * `classify` and `generateImages` resolve with a result that carries the
 * outcome; Pi turns thrown errors into error results instead of rejecting.
 */
type PiResultMethod = 'classify' | 'generateImages';
type PiRequestResult = Awaited<ReturnType<ModelRuntime[PiResultMethod]>>;
type PiRequestModel = Pick<PiModel, 'api' | 'provider' | 'id'>;
type PiResultRequestOptions = {
  signal?: AbortSignal;
  onResponse?: (
    response: PiProviderResponse,
    model: PiRequestModel,
  ) => void | Promise<void>;
};
type PiResultRequest = (
  model: PiRequestModel,
  context: unknown,
  options?: PiResultRequestOptions,
) => Promise<PiRequestResult>;

/** How a gated provider request ended. */
export type PiProviderRequestOutcome = 'completed' | 'failed' | 'cancelled';

/** One model-runtime call; provider-internal HTTP retries are not separate calls. */
export interface PiProviderRequestEvent {
  requestId: string;
  model: { provider: string; id: string };
  outcome: PiProviderRequestOutcome;
  /** Provider time only, excluding admission wait. */
  durationMs: number;
  /** Absent if no provider message was received; includes partial error usage. */
  usage?: PiAssistantMessage['usage'];
}

/** A permit for one provider request, returned by a {@link PiProviderRequestGate}. */
export interface PiProviderRequestPermit {
  /**
   * Aborted when the permit is revoked (for example, its lease was lost).
   * The adapter aborts the in-flight provider request when it fires.
   */
  readonly signal: AbortSignal;
  /**
   * Return the permit. Idempotent; the first outcome wins. The adapter awaits
   * it before handing the response's terminal event to Pi, so the permit is
   * released before Pi executes any tool.
   */
  release(outcome: PiProviderRequestOutcome): Promise<void>;
}

/**
 * Admission hook for every provider request of a session's model runtime:
 * agent turns, turns after tool results, auto-retries, compaction, branch
 * summaries, and runtime calls from extensions. `admit` resolves with a
 * permit once the request may proceed, or rejects to deny it; a denied
 * request is never sent.
 */
export interface PiProviderRequestGate {
  admit(request: {
    model: { provider: string; id: string };
    signal: AbortSignal | undefined;
  }): Promise<PiProviderRequestPermit>;
}

/** Status and headers of one provider HTTP response. */
export type PiProviderResponse = Parameters<
  NonNullable<PiRequestOptions['onResponse']>
>[0];

/** Options filled in on every provider request of a session's runtime. */
export interface PiProviderRequestDefaults {
  transport?: PiRequestOptions['transport'];
  /** Idle timeout of requests that bring no `timeoutMs` of their own. */
  timeoutMs?: number;
  /** Called for every provider response, before its body is read. */
  onResponse?: (response: PiProviderResponse) => void;
}

/**
 * Message Pi records when a gate denies a request. Fixed and deliberately
 * free of words Pi's auto-retry treats as transient, so a denial never
 * triggers a retry loop; the gate owner keeps the typed reason.
 */
export const PI_PROVIDER_REQUEST_DENIED_MESSAGE =
  'Provider request was not admitted.';

/*
 * Pi's `api` id for virtual models (`VIRTUAL_MODEL_API` in pi-coding-agent,
 * not exported). A virtual-model call routes and then calls `streamSimple`
 * again with the physical model; only that inner call reaches a provider.
 * Gating both would take two slots for one request and deadlock a limiter
 * with one slot. Review on every Pi upgrade (docs: Pi upgrade review).
 */
const PI_VIRTUAL_MODEL_API = 'pi-virtual';

function boundMethod<Fn extends (...args: never[]) => unknown>(
  runtime: ModelRuntime,
  method: keyof ModelRuntime,
): Fn {
  const inner = (runtime[method] as Fn | undefined)?.bind(runtime);
  if (typeof inner !== 'function') {
    throw new Error(
      `Pi model runtime has no ${method} method; the provider request wrapper cannot be installed.`,
    );
  }
  return inner as Fn;
}

function installMethod(
  runtime: ModelRuntime,
  method: keyof ModelRuntime,
  value: unknown,
): void {
  Object.defineProperty(runtime, method, {
    value,
    configurable: true,
    writable: true,
  });
}

/**
 * Pi hands its transport setting and its response callback only to the
 * agent's own turns; compaction and branch-summary requests call the runtime
 * without them, and `classify` and `generateImages`, which extensions reach
 * through `ctx.modelRegistry`, have no transport. Fill the transport in on
 * every `streamSimple` and `stream` call of the session's runtime (and with
 * them `completeSimple` and `complete`), and the response callback on those
 * and on `classify` and `generateImages`, so every request of the session
 * uses the transport and reports its response once. Requests of extensions
 * also miss Pi's idle timeout setting, so it is filled in here too. A per-request
 * `onResponse` still runs, after the session's. `getDefaults` is read per
 * request, so a parked session can be handed a new run's observer. Virtual
 * models pass through like in the gate: their routed physical call gets the
 * defaults.
 */
export function installProviderRequestDefaults(
  runtime: ModelRuntime,
  getDefaults: () => PiProviderRequestDefaults,
): void {
  for (const method of ['streamSimple', 'stream'] as const) {
    const inner = boundMethod<PiStreamSimple>(runtime, method);
    const withDefaults: PiStreamSimple = (model, context, options) =>
      inner(
        model,
        context,
        model.api === PI_VIRTUAL_MODEL_API
          ? options
          : requestOptionsWithDefaults(options, getDefaults()),
      );
    installMethod(runtime, method, withDefaults);
  }
  for (const method of ['classify', 'generateImages'] as const) {
    const inner = boundMethod<PiResultRequest>(runtime, method);
    const withDefaults: PiResultRequest = (model, context, options) =>
      inner(model, context, withSharedDefaults(options, getDefaults()));
    installMethod(runtime, method, withDefaults);
  }
}

function requestOptionsWithDefaults(
  options: PiRequestOptions | undefined,
  defaults: PiProviderRequestDefaults,
): PiRequestOptions | undefined {
  const shared = withSharedDefaults(options, defaults);
  return defaults.transport
    ? { ...shared, transport: defaults.transport }
    : shared;
}

/**
 * Report each response to the session before any per-request callback, and
 * bound requests that bring no timeout. The model argument's type differs by
 * method, so it is passed through as is.
 */
function withSharedDefaults<
  Options extends {
    timeoutMs?: number;
    onResponse?: (
      response: PiProviderResponse,
      model: never,
    ) => void | Promise<void>;
  },
>(
  options: Options | undefined,
  { timeoutMs, onResponse }: PiProviderRequestDefaults,
): Options | undefined {
  const bounded =
    timeoutMs !== undefined && options?.timeoutMs === undefined
      ? ({ ...options, timeoutMs } as Options)
      : options;
  if (!onResponse) {
    return bounded;
  }
  return {
    ...bounded,
    onResponse: (response: PiProviderResponse, model: never) => {
      emitObservation(onResponse, response);
      return options?.onResponse?.(response, model);
    },
  } as Options;
}

/**
 * Call `check` before every `streamSimple` and `stream` request of the
 * session's runtime, including compaction. An error from it fails the request
 * before anything is sent. It runs twice: at the start, because an extension's
 * own `streamSimple` may never call `onPayload`, and right before Pi's
 * `before_provider_request` handlers, because authentication in between takes
 * time.
 */
export function installProviderRequestCheck(
  runtime: ModelRuntime,
  check: (model: PiModel) => void,
): void {
  for (const method of ['streamSimple', 'stream'] as const) {
    const inner = boundMethod<PiStreamSimple>(runtime, method);
    const withCheck: PiStreamSimple = (model, context, options) => {
      check(model);
      return inner(model, context, {
        ...options,
        onPayload: (payload, requestModel) => {
          check(model);
          return options?.onPayload?.(payload, requestModel);
        },
      });
    };
    installMethod(runtime, method, withCheck);
  }
}

/**
 * Gate every provider request of a session's `ModelRuntime`. Wraps the
 * runtime's `streamSimple` and `stream` (and with them `completeSimple` and
 * `complete`, which call them), so the agent's own stream function keeps its
 * identity: Pi decides how compaction and summary requests authenticate by
 * that identity (pi #11520). `classify` and `generateImages`, which
 * extensions reach through `ctx.modelRegistry`, are wrapped the same way.
 * `getGate` is read per request, so a parked session can be handed a new
 * run's gate.
 *
 * The runtime must belong to one session; a shared runtime would gate other
 * sessions with this session's gate.
 */
export function installProviderRequestGate(
  runtime: ModelRuntime,
  getGate: () => PiProviderRequestGate | undefined,
  getObserver: () =>
    ((event: PiProviderRequestEvent) => void) | undefined = () => undefined,
): void {
  const passThrough = (model: PiRequestModel) =>
    (!getGate() && !getObserver()) || model.api === PI_VIRTUAL_MODEL_API;

  for (const method of ['streamSimple', 'stream'] as const) {
    const inner = boundMethod<PiStreamSimple>(runtime, method);
    const gated: PiStreamSimple = (model, context, options) =>
      passThrough(model)
        ? inner(model, context, options)
        : gatedRequest(
            getGate(),
            inner,
            model,
            context,
            options,
            getObserver(),
          );
    installMethod(runtime, method, gated);
  }
  for (const method of ['classify', 'generateImages'] as const) {
    const inner = boundMethod<PiResultRequest>(runtime, method);
    const gated: PiResultRequest = (model, context, options) =>
      passThrough(model)
        ? inner(model, context, options)
        : gatedResultRequest(
            getGate(),
            inner,
            method,
            model,
            context,
            options,
            getObserver(),
          );
    installMethod(runtime, method, gated);
  }
}

interface AdmittedRequest {
  /** Caller signal joined with permit revocation. */
  signal: AbortSignal | undefined;
  /** Release the permit, then observe. Awaited before the result is handed on. */
  settle(outcome: PiProviderRequestOutcome, usage?: PiUsage): Promise<void>;
  close(): void;
}

/**
 * Admit one request. Rejects with the gate's error when admission is
 * denied; the caller decides how to report that in its own result shape.
 */
async function admitRequest(
  gate: PiProviderRequestGate | undefined,
  model: PiRequestModel,
  callerSignal: AbortSignal | undefined,
  observer: ((event: PiProviderRequestEvent) => void) | undefined,
): Promise<AdmittedRequest> {
  const permit = await gate?.admit({
    model: { provider: model.provider, id: model.id },
    signal: callerSignal,
  });
  const signal = permit
    ? callerSignal
      ? AbortSignal.any([callerSignal, permit.signal])
      : permit.signal
    : callerSignal;
  const startedAt = performance.now();
  const requestId = randomUUID();
  // Cancellation must free capacity even if the provider never settles.
  const onCallerAbort = () => {
    void permit?.release('cancelled');
  };
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  return {
    signal,
    async settle(outcome, usage) {
      await permit?.release(outcome);
      emitObservation(observer, {
        requestId,
        model: { provider: model.provider, id: model.id },
        outcome,
        durationMs: Math.max(0, performance.now() - startedAt),
        ...(usage ? { usage: { ...usage, cost: { ...usage.cost } } } : {}),
      });
    },
    close() {
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

/**
 * A denied request is never sent. The fixed message keeps Pi's auto-retry
 * from treating the denial as transient; a caller abort stays an abort.
 */
function denialError(error: unknown, callerSignal: AbortSignal | undefined) {
  const aborted = callerSignal?.aborted === true;
  return {
    error: aborted ? error : PI_PROVIDER_REQUEST_DENIED_MESSAGE,
    aborted,
  };
}

/**
 * Return a stream at once, as `ModelRuntime` callers expect, and forward
 * the provider stream into it once the gate admits the request.
 */
function gatedRequest(
  gate: PiProviderRequestGate | undefined,
  inner: PiStreamSimple,
  model: PiModel,
  context: Parameters<PiStreamSimple>[1],
  options: Parameters<PiStreamSimple>[2],
  observer: ((event: PiProviderRequestEvent) => void) | undefined,
): PiEventStream {
  const forward = new ForwardingStream<PiStreamEvent, PiAssistantMessage>();
  const callerSignal = options?.signal;
  const fail = (error: unknown, aborted: boolean) => {
    const message = failureMessage(model, error, aborted);
    forward.finish(
      {
        type: 'error',
        reason: aborted ? 'aborted' : 'error',
        error: message,
      } as PiStreamEvent,
      message,
    );
  };

  void (async () => {
    let request: AdmittedRequest;
    try {
      request = await admitRequest(gate, model, callerSignal, observer);
    } catch (error) {
      const denial = denialError(error, callerSignal);
      fail(denial.error, denial.aborted);
      return;
    }

    const { signal } = request;
    try {
      const source = inner(model, context, { ...options, signal });
      for await (const event of source) {
        if (event.type === 'done' || event.type === 'error') {
          const outcome =
            event.type === 'done'
              ? 'completed'
              : event.reason === 'aborted'
                ? 'cancelled'
                : 'failed';
          const message = event.type === 'done' ? event.message : event.error;
          await request.settle(outcome, message.usage);
          forward.finish(event, message);
          return;
        }
        forward.push(event);
      }
      // Ended without a terminal event: settle from the source's result.
      const message = await source.result();
      const outcome =
        signal?.aborted || message.stopReason === 'aborted'
          ? 'cancelled'
          : message.stopReason === 'error'
            ? 'failed'
            : 'completed';
      await request.settle(outcome, message.usage);
      forward.finish(undefined, message);
    } catch (error) {
      const aborted = signal?.aborted === true;
      await request.settle(aborted ? 'cancelled' : 'failed');
      fail(error, aborted);
    } finally {
      request.close();
    }
  })();
  return forward as unknown as PiEventStream;
}

/**
 * Gate a `classify`/`generateImages` call. Keeps Pi's non-rejecting
 * contract: a denied or thrown call resolves with an error result.
 */
async function gatedResultRequest(
  gate: PiProviderRequestGate | undefined,
  inner: PiResultRequest,
  method: PiResultMethod,
  model: PiRequestModel,
  context: unknown,
  options: { signal?: AbortSignal } | undefined,
  observer: ((event: PiProviderRequestEvent) => void) | undefined,
): Promise<PiRequestResult> {
  const callerSignal = options?.signal;
  let request: AdmittedRequest;
  try {
    request = await admitRequest(gate, model, callerSignal, observer);
  } catch (error) {
    const denial = denialError(error, callerSignal);
    return failureResult(method, model, denial.error, denial.aborted);
  }

  const { signal } = request;
  try {
    const result = await inner(model, context, { ...options, signal });
    const outcome =
      result.stopReason === 'aborted'
        ? 'cancelled'
        : result.stopReason === 'error'
          ? 'failed'
          : 'completed';
    await request.settle(outcome, result.usage);
    return result;
  } catch (error) {
    const aborted = signal?.aborted === true;
    await request.settle(aborted ? 'cancelled' : 'failed');
    return failureResult(method, model, error, aborted);
  } finally {
    request.close();
  }
}

/** Pi's `classifierErrorResult`/`imageErrorResult` shape. */
function failureResult(
  method: PiResultMethod,
  model: PiRequestModel,
  error: unknown,
  aborted: boolean,
): PiRequestResult {
  return {
    api: model.api,
    provider: model.provider,
    model: model.id,
    ...(method === 'classify' ? { answers: {} } : { output: [] }),
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  } as PiRequestResult;
}

function failureMessage(
  model: PiModel,
  error: unknown,
  aborted: boolean,
): PiAssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  } as PiAssistantMessage;
}

/**
 * Minimal re-implementation of Pi's event stream surface (`for await` and
 * `result()`). The gate drains the provider stream eagerly so the permit is
 * released when the response ends, even for consumers that only await
 * `result()` (compaction).
 */
class ForwardingStream<E, R> implements AsyncIterable<E> {
  private readonly queue = new FifoQueue<E>();
  private readonly waiters: ((result: IteratorResult<E>) => void)[] = [];
  private done = false;
  private resolveResult!: (result: R) => void;
  private readonly resultPromise = new Promise<R>(resolve => {
    this.resolveResult = resolve;
  });

  push(event: E): void {
    if (this.done) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.queue.enqueue(event);
    }
  }

  finish(event: E | undefined, result: R): void {
    if (this.done) return;
    if (event !== undefined) {
      this.push(event);
    }
    this.done = true;
    this.resolveResult(result);
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  result(): Promise<R> {
    return this.resultPromise;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<E> {
    while (true) {
      const next = this.queue.dequeue();
      if (next !== undefined) {
        yield next;
      } else if (this.done) {
        return;
      } else {
        const result = await new Promise<IteratorResult<E>>(resolve =>
          this.waiters.push(resolve),
        );
        if (result.done) return;
        yield result.value;
      }
    }
  }
}
