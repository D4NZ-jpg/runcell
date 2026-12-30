import { describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { countArrayMoves } from './array-moves.fixture';
import {
  installProviderRequestCheck,
  installProviderRequestDefaults,
  installProviderRequestGate,
  PI_PROVIDER_REQUEST_DENIED_MESSAGE,
  type PiProviderRequestDefaults,
  type PiProviderRequestGate,
  type PiProviderRequestEvent,
  type PiProviderRequestOutcome,
} from './pi-provider-gate';

const model = { id: 'm', provider: 'p', api: 'test-api' };

function assistantMessage(stopReason: 'stop' | 'error' | 'aborted' = 'stop') {
  return {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text: 'hi' }],
    api: 'test-api',
    provider: 'p',
    model: 'm',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function recordingGate() {
  const log: string[] = [];
  const outcomes: PiProviderRequestOutcome[] = [];
  const revoke = new AbortController();
  let releases = 0;
  const gate: PiProviderRequestGate = {
    admit: vi.fn(() => {
      log.push('admit');
      return Promise.resolve({
        signal: revoke.signal,
        release(outcome) {
          if (releases++ === 0) {
            outcomes.push(outcome);
            log.push(`release:${outcome}`);
          }
          return Promise.resolve();
        },
      });
    }),
  };
  return { gate, log, outcomes, revoke };
}

type Stream = AsyncIterable<{ type: string }> & {
  result(): Promise<{ stopReason: string; errorMessage?: string }>;
};
type StreamFn = (
  model: { id: string; provider: string; api: string },
  context: unknown,
  options?: { signal?: AbortSignal },
) => unknown;

type ResultFn = (
  model: { id: string; provider: string; api: string },
  context: unknown,
  options?: { signal?: AbortSignal; temperature?: number },
) => Promise<unknown>;

const unused: ResultFn = () => Promise.reject(new Error('unused'));

/** A fake runtime with Pi's method shapes: `complete*` call `stream*`. */
function gatedRuntime(
  streamSimple: StreamFn,
  gate: PiProviderRequestGate | undefined,
  observer?: (event: PiProviderRequestEvent) => void,
) {
  const runtime = {
    streamSimple,
    stream: streamSimple,
    completeSimple(m: unknown, c: unknown, o?: unknown) {
      return (this.streamSimple as (...a: unknown[]) => Stream)(
        m,
        c,
        o,
      ).result();
    },
    classify: unused,
    generateImages: unused,
  };
  installProviderRequestGate(
    runtime as unknown as ModelRuntime,
    () => gate,
    () => observer,
  );
  return runtime as unknown as {
    streamSimple: (...args: Parameters<StreamFn>) => Stream;
    stream: (...args: Parameters<StreamFn>) => Stream;
    completeSimple: (...args: Parameters<StreamFn>) => Promise<unknown>;
  };
}

/** A fake runtime whose `classify`/`generateImages` is `inner`. */
function resultRuntime(
  method: 'classify' | 'generateImages',
  inner: ResultFn,
  gate: PiProviderRequestGate | undefined,
  observer?: (event: PiProviderRequestEvent) => void,
) {
  const runtime = {
    streamSimple: replying(),
    stream: replying(),
    classify: unused,
    generateImages: unused,
    [method]: inner,
  };
  installProviderRequestGate(
    runtime as unknown as ModelRuntime,
    () => gate,
    () => observer,
  );
  return runtime as unknown as Record<typeof method, ResultFn>;
}

function replying(
  log?: string[],
  stopReason: 'stop' | 'error' = 'stop',
): StreamFn {
  return () => {
    log?.push('request');
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: assistantMessage() } as never);
      stream.push(
        (stopReason === 'stop'
          ? { type: 'done', reason: 'stop', message: assistantMessage() }
          : {
              type: 'error',
              reason: 'error',
              error: assistantMessage('error'),
            }) as never,
      );
    });
    return stream;
  };
}

describe('installProviderRequestGate', () => {
  it('observes every runtime entry point once without changing content, usage, or options', async () => {
    const observer = vi.fn();
    const message = assistantMessage();
    message.usage = {
      input: 10,
      output: 20,
      cacheRead: 30,
      cacheWrite: 40,
      totalTokens: 100,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
    };
    const inner = vi.fn(() => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() =>
        stream.push({ type: 'done', reason: 'stop', message } as never),
      );
      return stream;
    });
    const runtime = gatedRuntime(inner, undefined, observer);
    const context = { messages: [{ role: 'user', content: 'all input' }] };
    const options = { reasoning: 'high', sessionId: 'stable-key' };
    for (const method of [
      'streamSimple',
      'stream',
      'completeSimple',
    ] as const) {
      const response = runtime[method](model, context, options);
      expect(
        await (method === 'completeSimple'
          ? response
          : (response as Stream).result()),
      ).toBe(message);
    }
    expect(inner).toHaveBeenCalledTimes(3);
    expect(inner).toHaveBeenLastCalledWith(model, context, {
      ...options,
      signal: undefined,
    });
    expect(observer).toHaveBeenCalledTimes(3);
    expect(observer.mock.calls[0]?.[0]).toMatchObject({
      model: { provider: 'p', id: 'm' },
      outcome: 'completed',
      usage: message.usage,
    });
    const ids = observer.mock.calls.map(([event]) => event.requestId);
    expect(new Set(ids).size).toBe(3);
    expect(observer.mock.calls[0]?.[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(observer.mock.calls[0]?.[0].usage).not.toBe(message.usage);
    expect(JSON.stringify(observer.mock.calls)).not.toContain('all input');
  });

  it.each(['error', 'aborted'] as const)(
    'observes partial %s usage',
    async stopReason => {
      const observer = vi.fn();
      const message = assistantMessage(stopReason);
      message.usage.output = 17;
      const runtime = gatedRuntime(
        () => {
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() =>
            stream.push({
              type: 'error',
              reason: stopReason,
              error: message,
            } as never),
          );
          return stream;
        },
        undefined,
        observer,
      );
      await runtime.streamSimple(model, {}).result();
      expect(observer).toHaveBeenCalledOnce();
      expect(observer).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: stopReason === 'aborted' ? 'cancelled' : 'failed',
          usage: expect.objectContaining({ output: 17 }),
        }),
      );
    },
  );

  it('reports unknown usage on a thrown request and ignores throwing observers', async () => {
    const observer = vi.fn(() => {
      throw new Error('observer');
    });
    const result = await gatedRuntime(
      () => {
        throw new Error('provider');
      },
      undefined,
      observer,
    )
      .streamSimple(model, {})
      .result();
    expect(result).toMatchObject({ errorMessage: 'provider' });
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed' }),
    );
    expect(observer.mock.calls[0]?.[0]).not.toHaveProperty('usage');
    const rejectedObserver = vi.fn(async () => {
      throw new Error('observer');
    });
    await gatedRuntime(replying(), undefined, rejectedObserver)
      .streamSimple(model, {})
      .result();
  });

  it('returns a stream at once, admits first, and releases before the terminal event', async () => {
    const { gate, log, outcomes } = recordingGate();
    const runtime = gatedRuntime(replying(log), gate);
    const stream = runtime.streamSimple(model, { messages: [] });
    expect(typeof stream.result).toBe('function');
    const seen: string[] = [];
    for await (const event of stream) {
      seen.push(event.type);
      log.push(`event:${event.type}`);
    }
    expect(seen).toEqual(['start', 'done']);
    expect(log.slice(0, 2)).toEqual(['admit', 'request']);
    expect(log.indexOf('release:completed')).toBeLessThan(
      log.indexOf('event:done'),
    );
    expect(outcomes).toEqual(['completed']);
    await expect(stream.result()).resolves.toMatchObject({
      stopReason: 'stop',
    });
  });

  describe('when the caller reads more slowly than the provider sends', () => {
    /** A gated stream whose provider has already sent `count` deltas and ended. */
    async function backloggedStream(
      count: number,
      stopReason: 'stop' | 'error' = 'stop',
    ) {
      const { gate, outcomes } = recordingGate();
      const source = createAssistantMessageEventStream();
      const stream = gatedRuntime(() => source, gate).streamSimple(model, {});
      for (let index = 0; index < count; index++) {
        source.push({ type: 'text_delta', delta: String(index) } as never);
      }
      source.push(
        (stopReason === 'stop'
          ? { type: 'done', reason: 'stop', message: assistantMessage() }
          : {
              type: 'error',
              reason: 'error',
              error: assistantMessage('error'),
            }) as never,
      );
      await stream.result();
      return { stream, outcomes };
    }

    async function readAll(stream: Stream): Promise<string[]> {
      const seen: string[] = [];
      for await (const event of stream) {
        seen.push((event as { delta?: string }).delta ?? event.type);
      }
      return seen;
    }

    it.each(['stop', 'error'] as const)(
      'delivers every waiting event in order, then the %s event',
      async stopReason => {
        const { stream, outcomes } = await backloggedStream(5, stopReason);
        await expect(readAll(stream)).resolves.toEqual([
          ...['0', '1', '2', '3', '4'],
          stopReason === 'stop' ? 'done' : 'error',
        ]);
        expect(outcomes).toEqual([
          stopReason === 'stop' ? 'completed' : 'failed',
        ]);
      },
    );

    it('keeps the unread events when a reader returns early', async () => {
      const { stream } = await backloggedStream(4);
      for await (const event of stream) {
        if ((event as { delta?: string }).delta === '1') break;
      }
      await expect(readAll(stream)).resolves.toEqual(['2', '3', 'done']);
    });

    it('moves each waiting event a constant number of times', async () => {
      const { stream } = await backloggedStream(2000);
      let seen: string[] = [];
      const moves = await countArrayMoves(async () => {
        seen = await readAll(stream);
      });
      expect(seen).toHaveLength(2001);
      expect(moves).toBeLessThan(10 * 2000);
    });
  });

  it('gates completeSimple and stream too', async () => {
    const simple = recordingGate();
    await gatedRuntime(replying(), simple.gate).completeSimple(model, {});
    expect(simple.outcomes).toEqual(['completed']);

    const plain = recordingGate();
    await gatedRuntime(replying(), plain.gate).stream(model, {}).result();
    expect(plain.outcomes).toEqual(['completed']);
  });

  it('never calls the provider when admission is denied', async () => {
    const inner = vi.fn();
    const gate: PiProviderRequestGate = {
      admit: () => Promise.reject(new Error('no capacity')),
    };
    const observer = vi.fn();
    const result = await gatedRuntime(inner, gate, observer)
      .streamSimple(model, {})
      .result();
    expect(result).toMatchObject({
      stopReason: 'error',
      errorMessage: PI_PROVIDER_REQUEST_DENIED_MESSAGE,
    });
    expect(inner).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
  });

  it('passes virtual-model calls through and gates the routed request once', async () => {
    const { gate } = recordingGate();
    const admit = vi.mocked(gate.admit);
    const physical = replying();
    const observer = vi.fn();
    // Pi routes a virtual model and then calls streamSimple again.
    const runtime = gatedRuntime(
      function (this: unknown, m, c, o) {
        if (m.api === 'pi-virtual') {
          return (runtime.streamSimple as StreamFn)(
            { ...model, id: 'routed' },
            c,
            o,
          );
        }
        return physical(m, c, o);
      },
      gate,
      observer,
    );
    await runtime
      .streamSimple({ id: 'auto', provider: 'p', api: 'pi-virtual' }, {})
      .result();
    expect(admit).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledOnce();
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({ model: { provider: 'p', id: 'routed' } }),
    );
    expect(admit.mock.calls[0]?.[0]).toMatchObject({ model: { id: 'routed' } });
  });

  it('releases as failed when the provider throws or reports an error', async () => {
    const thrower = recordingGate();
    const result = await gatedRuntime(() => {
      throw new Error('boom');
    }, thrower.gate)
      .streamSimple(model, {})
      .result();
    expect(result).toMatchObject({ stopReason: 'error', errorMessage: 'boom' });
    expect(thrower.outcomes).toEqual(['failed']);

    const reporter = recordingGate();
    await gatedRuntime(replying(undefined, 'error'), reporter.gate)
      .streamSimple(model, {})
      .result();
    expect(reporter.outcomes).toEqual(['failed']);
  });

  it('aborts the provider request when the permit is revoked', async () => {
    const { gate, revoke, outcomes } = recordingGate();
    let providerSignal: AbortSignal | undefined;
    const stream = gatedRuntime((_m, _c, options) => {
      providerSignal = options?.signal;
      const s = createAssistantMessageEventStream();
      options?.signal?.addEventListener('abort', () => {
        s.push({
          type: 'error',
          reason: 'aborted',
          error: assistantMessage('aborted'),
        } as never);
      });
      return s;
    }, gate).streamSimple(model, {});
    await vi.waitFor(() => {
      expect(providerSignal).toBeDefined();
    });
    revoke.abort(new Error('lease lost'));
    expect(providerSignal?.aborted).toBe(true);
    await stream.result();
    expect(outcomes).toEqual(['cancelled']);
  });

  it('releases on caller cancellation even if the provider never settles', async () => {
    const { gate, outcomes } = recordingGate();
    const caller = new AbortController();
    let started = false;
    gatedRuntime(() => {
      started = true;
      return createAssistantMessageEventStream();
    }, gate).streamSimple(model, {}, { signal: caller.signal });
    await vi.waitFor(() => {
      expect(started).toBe(true);
    });
    caller.abort();
    await vi.waitFor(() => {
      expect(outcomes).toEqual(['cancelled']);
    });
  });

  describe.each(['classify', 'generateImages'] as const)('%s', method => {
    const resultOf = (stopReason: 'stop' | 'error' | 'aborted') => ({
      api: 'test-api',
      provider: 'p',
      model: 'm',
      ...(method === 'classify' ? { answers: {} } : { output: [] }),
      usage: assistantMessage().usage,
      stopReason,
      timestamp: Date.now(),
    });

    it('admits before the call, observes it, and releases before returning', async () => {
      const { gate, log, outcomes, revoke } = recordingGate();
      const observer = vi.fn();
      const result = resultOf('stop');
      const inner = vi.fn(async () => {
        log.push('request');
        return result;
      });
      const runtime = resultRuntime(method, inner, gate, observer);
      const context = { input: 'secret' };
      const options = { temperature: 0 };
      await expect(runtime[method](model, context, options)).resolves.toBe(
        result,
      );
      expect(log).toEqual(['admit', 'request', 'release:completed']);
      expect(outcomes).toEqual(['completed']);
      expect(inner).toHaveBeenCalledWith(model, context, {
        ...options,
        signal: revoke.signal,
      });
      expect(observer).toHaveBeenCalledOnce();
      expect(observer).toHaveBeenCalledWith(
        expect.objectContaining({
          model: { provider: 'p', id: 'm' },
          outcome: 'completed',
          usage: result.usage,
        }),
      );
      expect(JSON.stringify(observer.mock.calls)).not.toContain('secret');
    });

    it('serializes calls through a one-slot gate', async () => {
      let active = 0;
      let peak = 0;
      let release!: () => void;
      const blocked = new Promise<void>(resolve => {
        release = resolve;
      });
      const gate: PiProviderRequestGate = {
        admit: async () => {
          if (active > 0) await blocked;
          active += 1;
          return {
            signal: new AbortController().signal,
            release: async () => {
              active -= 1;
            },
          };
        },
      };
      let inFlight = 0;
      const runtime = resultRuntime(
        method,
        async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise(resolve => setTimeout(resolve, 5));
          inFlight -= 1;
          return resultOf('stop');
        },
        gate,
      );
      const first = runtime[method](model, {});
      const second = runtime[method](model, {});
      await first;
      release();
      await second;
      expect(peak).toBe(1);
    });

    it('returns an error result instead of rejecting when admission is denied', async () => {
      const inner = vi.fn();
      const gate: PiProviderRequestGate = {
        admit: () => Promise.reject(new Error('no capacity')),
      };
      const observer = vi.fn();
      const result = await resultRuntime(method, inner, gate, observer)[method](
        model,
        {},
      );
      expect(result).toMatchObject({
        stopReason: 'error',
        errorMessage: PI_PROVIDER_REQUEST_DENIED_MESSAGE,
        ...(method === 'classify' ? { answers: {} } : { output: [] }),
      });
      expect(inner).not.toHaveBeenCalled();
      expect(observer).not.toHaveBeenCalled();
    });

    it('releases as failed or cancelled from the returned stop reason', async () => {
      const failed = recordingGate();
      await resultRuntime(method, async () => resultOf('error'), failed.gate)[
        method
      ](model, {});
      expect(failed.outcomes).toEqual(['failed']);

      const cancelled = recordingGate();
      await resultRuntime(
        method,
        async () => resultOf('aborted'),
        cancelled.gate,
      )[method](model, {});
      expect(cancelled.outcomes).toEqual(['cancelled']);
    });

    it('turns a thrown call into an error result and releases', async () => {
      const { gate, outcomes } = recordingGate();
      const result = await resultRuntime(
        method,
        async () => {
          throw new Error('boom');
        },
        gate,
      )[method](model, {});
      expect(result).toMatchObject({
        stopReason: 'error',
        errorMessage: 'boom',
      });
      expect(outcomes).toEqual(['failed']);
    });

    it('aborts the call when the permit is revoked', async () => {
      const { gate, revoke, outcomes } = recordingGate();
      let providerSignal: AbortSignal | undefined;
      const pending = resultRuntime(
        method,
        (_m, _c, options) => {
          providerSignal = options?.signal;
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () =>
              reject(new Error('aborted')),
            );
          });
        },
        gate,
      )[method](model, {});
      await vi.waitFor(() => {
        expect(providerSignal).toBeDefined();
      });
      revoke.abort(new Error('lease lost'));
      expect(providerSignal?.aborted).toBe(true);
      await expect(pending).resolves.toMatchObject({ stopReason: 'aborted' });
      expect(outcomes).toEqual(['cancelled']);
    });

    it('releases on caller cancellation even if the provider never settles', async () => {
      const { gate, outcomes } = recordingGate();
      const caller = new AbortController();
      let started = false;
      void resultRuntime(
        method,
        () => {
          started = true;
          return new Promise(() => undefined);
        },
        gate,
      )[method](model, {}, { signal: caller.signal });
      await vi.waitFor(() => {
        expect(started).toBe(true);
      });
      caller.abort();
      await vi.waitFor(() => {
        expect(outcomes).toEqual(['cancelled']);
      });
    });

    it('passes through untouched when no gate is configured', async () => {
      const result = resultOf('stop');
      const runtime = resultRuntime(method, async () => result, undefined);
      await expect(runtime[method](model, {})).resolves.toBe(result);
    });
  });

  it('passes through untouched when no gate is configured', () => {
    const original = createAssistantMessageEventStream();
    expect(
      gatedRuntime(() => original, undefined).streamSimple(model, {}),
    ).toBe(original);
  });

  it('rejects a runtime without the stream methods', () => {
    expect(() => {
      installProviderRequestGate({} as ModelRuntime, () => undefined);
    }).toThrow(/cannot be installed/);
  });
});

describe('installProviderRequestCheck', () => {
  type RequestOptions = {
    onPayload?: (payload: unknown, model: unknown) => unknown;
  };

  it.each(['streamSimple', 'stream'] as const)(
    'checks %s at the start and again before the payload handlers',
    method => {
      const inner = vi.fn(
        (_m: unknown, _c: unknown, options?: RequestOptions) =>
          options?.onPayload?.('payload', model),
      );
      const runtime = { streamSimple: inner, stream: inner };
      const check = vi.fn();
      installProviderRequestCheck(runtime as unknown as ModelRuntime, check);
      const onPayload = vi.fn(() => 'changed');

      expect(runtime[method](model, {}, { onPayload })).toBe('changed');
      expect(check.mock.calls).toEqual([[model], [model]]);
      expect(runtime[method](model, {})).toBeUndefined();

      const refusal = new Error('refused');
      check.mockImplementationOnce(() => undefined);
      check.mockImplementationOnce(() => {
        throw refusal;
      });
      expect(() => runtime[method](model, {}, { onPayload })).toThrow(refusal);
      expect(onPayload).toHaveBeenCalledOnce();

      inner.mockClear();
      check.mockImplementationOnce(() => {
        throw refusal;
      });
      expect(() => runtime[method](model, {})).toThrow(refusal);
      expect(inner).not.toHaveBeenCalled();
    },
  );
});

describe('installProviderRequestDefaults', () => {
  type RequestOptions = {
    signal?: AbortSignal;
    transport?: string;
    timeoutMs?: number;
    onResponse?: (
      response: { status: number; headers: Record<string, string> },
      model: unknown,
    ) => void;
  };

  /** A fake runtime like Pi's: `completeSimple` calls `streamSimple`. */
  function runtimeWithDefaults(
    inner: (
      model: unknown,
      context: unknown,
      options?: RequestOptions,
    ) => Stream,
    defaults: PiProviderRequestDefaults,
  ) {
    const runtime = {
      streamSimple: inner,
      stream: inner,
      completeSimple(m: unknown, c: unknown, o?: RequestOptions) {
        return this.streamSimple(m, c, o).result();
      },
      classify: unused,
      generateImages: unused,
    };
    installProviderRequestDefaults(
      runtime as unknown as ModelRuntime,
      () => defaults,
    );
    return runtime as unknown as {
      streamSimple: (m: unknown, c: unknown, o?: RequestOptions) => Stream;
      stream: (m: unknown, c: unknown, o?: RequestOptions) => Stream;
      completeSimple: (
        m: unknown,
        c: unknown,
        o?: RequestOptions,
      ) => Promise<unknown>;
    };
  }

  const response = { status: 429, headers: { 'retry-after': '7' } };

  it('sets the transport and reports the response once on every entry point', async () => {
    const onResponse = vi.fn();
    const received: RequestOptions[] = [];
    const inner = vi.fn(
      (_m: unknown, _c: unknown, options?: RequestOptions) => {
        received.push(options ?? {});
        options?.onResponse?.(response, model);
        return replying()(model, {}) as Stream;
      },
    );
    const runtime = runtimeWithDefaults(inner, {
      transport: 'sse',
      onResponse,
    });

    await runtime.streamSimple(model, {}).result();
    await runtime.stream(model, {}, { transport: 'websocket' }).result();
    await runtime.completeSimple(model, {});

    expect(received.map(options => options.transport)).toEqual([
      'sse',
      'sse',
      'sse',
    ]);
    expect(onResponse).toHaveBeenCalledTimes(3);
    expect(onResponse).toHaveBeenCalledWith(response);
  });

  it('fills in the idle timeout unless the request brings its own', async () => {
    const received: (number | undefined)[] = [];
    const runtime = runtimeWithDefaults(
      (_m, _c, options) => {
        received.push(options?.timeoutMs);
        return replying()(model, {}) as Stream;
      },
      { timeoutMs: 1_000 },
    );

    await runtime.streamSimple(model, {}).result();
    await runtime.stream(model, {}, { timeoutMs: 50 }).result();

    expect(received).toEqual([1_000, 50]);
  });

  it('keeps a per-request onResponse and runs it after the session one', async () => {
    const order: string[] = [];
    const runtime = runtimeWithDefaults(
      (_m, _c, options) => {
        options?.onResponse?.(response, model);
        return replying()(model, {}) as Stream;
      },
      {
        onResponse: () => {
          order.push('session');
        },
      },
    );

    await runtime
      .streamSimple(
        model,
        {},
        {
          onResponse: () => {
            order.push('request');
          },
        },
      )
      .result();

    expect(order).toEqual(['session', 'request']);
  });

  it('passes virtual models and requests without defaults through unchanged', async () => {
    const inner = vi.fn(() => replying()(model, {}) as Stream);
    const runtime = runtimeWithDefaults(inner, {});
    const options = { transport: 'auto' };

    await runtime.streamSimple(model, {}, options).result();
    const virtual = { ...model, api: 'pi-virtual' };
    const observed = runtimeWithDefaults(inner, {
      transport: 'sse',
      onResponse: vi.fn(),
    });
    await observed.streamSimple(virtual, {}, options).result();

    expect(inner).toHaveBeenCalledTimes(2);
    expect(inner.mock.calls[0]?.[2]).toBe(options);
    expect(inner.mock.calls[1]?.[2]).toBe(options);
  });

  it('keeps a throwing session onResponse away from the request', async () => {
    const requestOnResponse = vi.fn();
    const runtime = runtimeWithDefaults(
      (_m, _c, options) => {
        options?.onResponse?.(response, model);
        return replying()(model, {}) as Stream;
      },
      {
        onResponse: () => {
          throw new Error('observer failed');
        },
      },
    );

    const result = await runtime
      .streamSimple(model, {}, { onResponse: requestOnResponse })
      .result();

    expect(result.stopReason).toBe('stop');
    expect(requestOnResponse).toHaveBeenCalledOnce();
  });

  describe.each(['classify', 'generateImages'] as const)('%s', method => {
    type ResultOptions = {
      signal?: AbortSignal;
      temperature?: number;
      transport?: string;
      timeoutMs?: number;
      onResponse?: (
        response: { status: number; headers: Record<string, string> },
        model: unknown,
      ) => void;
    };
    const throttled = { status: 429, headers: { 'retry-after': '30' } };
    const result = {
      model: { id: 'm', provider: 'p', api: 'test-api' },
      ...(method === 'classify' ? { answers: {} } : { output: [] }),
    };

    function resultRuntimeWithDefaults(
      inner: (
        model: unknown,
        context: unknown,
        options?: ResultOptions,
      ) => Promise<unknown>,
      defaults: PiProviderRequestDefaults,
      gate?: PiProviderRequestGate,
    ) {
      const runtime = {
        streamSimple: replying(),
        stream: replying(),
        classify: unused,
        generateImages: unused,
        [method]: inner,
      };
      installProviderRequestDefaults(
        runtime as unknown as ModelRuntime,
        () => defaults,
      );
      if (gate) {
        installProviderRequestGate(
          runtime as unknown as ModelRuntime,
          () => gate,
        );
      }
      return runtime as unknown as Record<
        typeof method,
        (
          model: unknown,
          context: unknown,
          options?: ResultOptions,
        ) => Promise<unknown>
      >;
    }

    it('reports a throttled response once, after the per-request callback runs, and keeps the result', async () => {
      const order: string[] = [];
      const received: ResultOptions[] = [];
      const runtime = resultRuntimeWithDefaults(
        async (_m, _c, options) => {
          received.push(options ?? {});
          await options?.onResponse?.(throttled, model);
          return result;
        },
        {
          transport: 'sse',
          onResponse: response => {
            order.push(`session:${response.status}`);
          },
        },
      );

      const options: ResultOptions = {
        temperature: 0.5,
        onResponse: () => {
          order.push('request');
        },
      };
      await expect(runtime[method](model, {}, options)).resolves.toBe(result);

      expect(order).toEqual(['session:429', 'request']);
      expect(received[0]).toMatchObject({ temperature: 0.5 });
      expect(received[0]).not.toHaveProperty('transport');
    });

    it('fills in the idle timeout unless the request brings its own', async () => {
      const received: (number | undefined)[] = [];
      const runtime = resultRuntimeWithDefaults(
        async (_m, _c, options) => {
          received.push(options?.timeoutMs);
          return result;
        },
        { timeoutMs: 1_000 },
      );

      await runtime[method](model, {});
      await runtime[method](model, {}, { timeoutMs: 50 });

      expect(received).toEqual([1_000, 50]);
    });

    it('observes the response under the concurrency gate and keeps the error result', async () => {
      const { gate, log } = recordingGate();
      const onResponse = vi.fn();
      const failure = {
        ...result,
        stopReason: 'error',
        errorMessage: 'rate limited',
      };
      const runtime = resultRuntimeWithDefaults(
        async (_m, _c, options) => {
          await options?.onResponse?.(throttled, model);
          return failure;
        },
        { onResponse },
        gate,
      );

      await expect(runtime[method](model, {})).resolves.toBe(failure);

      expect(onResponse).toHaveBeenCalledExactlyOnceWith(throttled);
      expect(log).toEqual(['admit', 'release:failed']);
    });
  });
});
