/**
 * End-to-end concurrency-limit tests through the real Pi agent loop. A Pi
 * extension registers a scripted in-process provider, so every provider
 * request goes through the same stream-function path production uses.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import type { ConcurrencyEvent, ConcurrencyLimiter } from './concurrency.js';
import { createConcurrencyLimiter } from './concurrency-limiter.js';
import { trackedLimiter } from './concurrency.fixture.js';
import { createAgent } from './create-agent.js';
import type {
  CredentialLeaseRequest,
  CredentialPool,
  CredentialStore,
} from './credentials.js';
import type { CredentialSelectedEvent } from './types.js';
import {
  ConcurrencyLeaseLostError,
  ConcurrencyLimiterError,
  ConcurrencyTimeoutError,
  TurnError,
} from './errors.js';

type Reply =
  | { text: string }
  | { toolCall: { name: string; arguments: Record<string, unknown> } }
  | { error: string };

interface ProviderContext {
  /** Number of tool results already in the transcript. */
  toolResults: number;
  /** Zero-based index of this provider request for the agent. */
  index: number;
}

interface ProviderProbe {
  calls: number;
  /** Called synchronously when a request starts; may throw to fail the test. */
  onRequest?: () => void;
  /** Awaited after the text delta, before `done`, for text replies. */
  beforeDone?: () => Promise<void>;
}

function message(
  content: unknown[],
  stopReason: string,
  errorMessage?: string,
) {
  return {
    role: 'assistant',
    content,
    api: 'fake-api',
    provider: 'fake',
    model: 'model',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

/** Register `fake/model`, answering each request with `script`. */
function fakeProvider(
  script: (ctx: ProviderContext) => Reply,
  probe: ProviderProbe = { calls: 0 },
  delayMs = 15,
): ExtensionFactory {
  return pi => {
    pi.registerProvider('fake', {
      baseUrl: 'http://fake.invalid',
      apiKey: 'fake-key',
      api: 'fake-api',
      models: [
        {
          id: 'model',
          name: 'Fake',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 1_000,
        },
      ],
      streamSimple: (_model, context, options) => {
        const index = probe.calls++;
        probe.onRequest?.();
        const toolResults = (context.messages as { role: string }[]).filter(
          m => m.role === 'toolResult',
        ).length;
        const reply = script({ toolResults, index });
        const stream = createAssistantMessageEventStream();
        const timer = setTimeout(() => {
          if ('error' in reply) {
            stream.push({
              type: 'error',
              reason: 'error',
              error: message([], 'error', reply.error),
            } as never);
            return;
          }
          if ('text' in reply) {
            const partial = message([{ type: 'text', text: '' }], 'stop');
            stream.push({ type: 'start', partial } as never);
            stream.push({
              type: 'text_delta',
              contentIndex: 0,
              delta: reply.text,
              partial,
            } as never);
            const done = () => {
              stream.push({
                type: 'done',
                reason: 'stop',
                message: message([{ type: 'text', text: reply.text }], 'stop'),
              } as never);
            };
            if (probe.beforeDone) {
              void probe.beforeDone().then(done);
            } else {
              done();
            }
            return;
          }
          stream.push({
            type: 'done',
            reason: 'toolUse',
            message: message(
              [
                {
                  type: 'toolCall',
                  id: `call-${index}`,
                  name: reply.toolCall.name,
                  arguments: reply.toolCall.arguments,
                },
              ],
              'toolUse',
            ),
          } as never);
        }, delayMs);
        options?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          stream.push({
            type: 'error',
            reason: 'aborted',
            error: message([], 'aborted', 'Request was aborted'),
          } as never);
        });
        return stream;
      },
    });
  };
}

const requirePermit = (state: { active: number }) => () => {
  if (state.active < 1) {
    throw new Error('provider called without a permit');
  }
};

describe('concurrency limits (end to end)', { timeout: 30_000 }, () => {
  it('limits nested runs that share one login of a pool', async () => {
    const agentLimit = trackedLimiter(1);
    const loginLimit = trackedLimiter(1);
    const pool: CredentialPool = {
      acquire: () =>
        Promise.resolve({
          key: 'login',
          store: {
            withLock: async (_key, fn) => (await fn(undefined)).result,
          },
          concurrency: { limiter: loginLimit.limiter },
          release: () => Promise.resolve(undefined),
        }),
    };
    const onRequest = () => {
      requirePermit(agentLimit.state)();
      requirePermit(loginLimit.state)();
    };
    const probe: ProviderProbe = { calls: 0, onRequest };
    const child = createAgent({
      model: 'fake/model',
      credentials: { type: 'pool', pool },
      pi: { extensions: [fakeProvider(() => ({ text: 'child' }), probe)] },
    });
    const parent = createAgent({
      model: 'fake/model',
      credentials: { type: 'pool', pool },
      concurrency: { limiter: agentLimit.limiter },
      tools: {
        spawnChild: {
          description: 'Run a child agent.',
          schema: z.object({}),
          execute: async () => (await child.run({ prompt: 'child' })).text,
        },
      },
      pi: {
        extensions: [
          fakeProvider(
            ({ toolResults }) =>
              toolResults === 0
                ? { toolCall: { name: 'spawnChild', arguments: {} } }
                : { text: 'done' },
            probe,
          ),
        ],
      },
    });

    const results = await Promise.all(
      [1, 2, 3].map(() => parent.run({ prompt: 'go' })),
    );

    expect(results.map(({ text }) => text)).toEqual(['done', 'done', 'done']);
    expect(probe.calls).toBe(9);
    expect(loginLimit.state).toEqual({ active: 0, peak: 1, grants: 9 });
    expect(agentLimit.state).toEqual({ active: 0, peak: 1, grants: 9 });
  });

  it('runs a capacity-one parent/child without deadlock; tools hold no permit', async () => {
    const { limiter, state } = trackedLimiter(1);
    const events: ConcurrencyEvent[] = [];
    const childProbe: ProviderProbe = {
      calls: 0,
      onRequest: requirePermit(state),
    };
    const parentProbe: ProviderProbe = {
      calls: 0,
      onRequest: requirePermit(state),
    };
    const permitsDuringTool: number[] = [];

    const child = createAgent({
      model: 'fake/model',
      pi: {
        extensions: [fakeProvider(() => ({ text: 'child done' }), childProbe)],
      },
      // No concurrency config: the child inherits the parent's limiter.
    });
    const parent = createAgent({
      model: 'fake/model',
      concurrency: { limiter, metadata: { tenant: 't1' } },
      events: { onConcurrency: event => events.push(event) },
      tools: {
        spawnChild: {
          description: 'Run a child agent.',
          schema: z.object({}),
          async execute() {
            permitsDuringTool.push(state.active);
            const result = await child.run({
              prompt: 'child task',
              concurrency: { metadata: { step: 'child' } },
              events: { onConcurrency: event => events.push(event) },
            });
            return result.text;
          },
        },
      },
      pi: {
        extensions: [
          fakeProvider(
            ({ toolResults }) =>
              toolResults === 0
                ? { toolCall: { name: 'spawnChild', arguments: {} } }
                : { text: 'parent done' },
            parentProbe,
          ),
        ],
      },
    });

    const result = await parent.run({ prompt: 'parent task' });

    expect(result.text).toBe('parent done');
    expect(parentProbe.calls).toBe(2);
    expect(childProbe.calls).toBe(1);
    expect(permitsDuringTool).toEqual([0]);
    expect(state.peak).toBe(1);
    expect(state.active).toBe(0);

    const acquired = events.filter(e => e.type === 'acquired');
    expect(acquired).toHaveLength(3);
    const [parentRun, childRun, resumed] = acquired;
    if (!parentRun || !childRun || !resumed) throw new Error('missing events');
    expect(parentRun.parentRunId).toBeUndefined();
    expect(parentRun.rootRunId).toBe(parentRun.runId);
    expect(childRun.parentRunId).toBe(parentRun.runId);
    expect(childRun.rootRunId).toBe(parentRun.runId);
    expect(childRun.limiter).toBe('default');
    expect(resumed.runId).toBe(parentRun.runId);
    expect(
      events.flatMap(e => (e.type === 'released' ? [e.outcome] : [])),
    ).toEqual(['completed', 'completed', 'completed']);
    expect(JSON.stringify(events)).not.toContain('task');
  });

  it('keeps nested work progressing under contention', async () => {
    const { limiter, state } = trackedLimiter(2);
    const child = createAgent({
      model: 'fake/model',
      pi: { extensions: [fakeProvider(() => ({ text: 'leaf' }))] },
    });
    const makeParent = () =>
      createAgent({
        model: 'fake/model',
        concurrency: { limiter },
        tools: {
          spawnChild: {
            description: 'Run a child agent.',
            schema: z.object({}),
            execute: async () => (await child.run({ prompt: 'x' })).text,
          },
        },
        pi: {
          extensions: [
            fakeProvider(({ toolResults }) =>
              toolResults === 0
                ? { toolCall: { name: 'spawnChild', arguments: {} } }
                : { text: 'ok' },
            ),
          ],
        },
      });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => makeParent().run({ prompt: 'p' })),
    );
    expect(results.map(r => r.text)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(state.peak).toBeLessThanOrEqual(2);
    expect(state.active).toBe(0);
  });

  /** How many of ten runs, each with children, begin before one ends. */
  const begunAtFirstEnd = async (queueOrder: 'arrival' | 'started-first') => {
    const limiter = createConcurrencyLimiter({ maxConcurrent: 1, queueOrder });
    const slots: string[] = [];
    const child = createAgent({
      model: 'fake/model',
      pi: { extensions: [fakeProvider(() => ({ text: 'leaf' }))] },
    });
    const parent = createAgent({
      model: 'fake/model',
      concurrency: { limiter },
      tools: {
        spawnChild: {
          description: 'Run a child agent.',
          schema: z.object({}),
          execute: async () => (await child.run({ prompt: 'x' })).text,
        },
      },
      events: {
        onConcurrency: event => {
          if (event.type === 'acquired') slots.push(event.rootRunId);
        },
      },
      pi: {
        extensions: [
          fakeProvider(
            ({ toolResults }) =>
              toolResults < 2
                ? { toolCall: { name: 'spawnChild', arguments: {} } }
                : { text: 'ok' },
            undefined,
            60,
          ),
        ],
      },
    });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => parent.run({ prompt: 'p' })),
    );
    expect(results.every(r => r.text === 'ok')).toBe(true);
    // A run ends after its last slot.
    const begun = slots.map(
      id => new Set(slots.slice(0, slots.lastIndexOf(id))).size,
    );
    return Math.min(...begun);
  };

  it('starts every run before one finishes, in arrival order', async () => {
    expect(await begunAtFirstEnd('arrival')).toBe(10);
  });

  it('finishes a run and its children before it starts all others, with started-first', async () => {
    expect(await begunAtFirstEnd('started-first')).toBeLessThan(10);
  });

  it('marks a child as started when its parent has no limiter', async () => {
    const seen: unknown[] = [];
    const inner = createConcurrencyLimiter({ maxConcurrent: 1 });
    const limiter: ConcurrencyLimiter = {
      name: 'spy',
      acquire: request => {
        seen.push(request.rootRunStarted);
        return inner.acquire({ ...request, workload: undefined });
      },
      renew: (lease, options) => inner.renew(lease as never, options),
      release: lease => inner.release(lease as never),
    };
    const child = createAgent({
      model: 'fake/model',
      concurrency: { limiter },
      pi: { extensions: [fakeProvider(() => ({ text: 'leaf' }))] },
    });
    const parent = createAgent({
      model: 'fake/model',
      tools: {
        spawnChild: {
          description: 'Run a child agent.',
          schema: z.object({}),
          execute: async () => (await child.run({ prompt: 'x' })).text,
        },
      },
      pi: {
        extensions: [
          fakeProvider(({ toolResults }) =>
            toolResults < 1
              ? { toolCall: { name: 'spawnChild', arguments: {} } }
              : { text: 'ok' },
          ),
        ],
      },
    });
    expect((await parent.run({ prompt: 'p' })).text).toBe('ok');
    expect((await child.run({ prompt: 'alone' })).text).toBe('leaf');
    expect(seen).toEqual([true, false]);
  });

  it('streams text under a limiter and returns its slot', async () => {
    const { limiter, state } = trackedLimiter(1);
    const agent = createAgent({
      model: 'fake/model',
      concurrency: { limiter },
      pi: {
        extensions: [fakeProvider(() => ({ text: 'streamed' }), undefined, 30)],
      },
    });
    const run = agent.stream({ prompt: 'go' });
    let streamed = '';
    for await (const delta of run.textStream) streamed += delta;
    const result = await run.result;
    expect(result.text).toBe('streamed');
    expect(streamed).toBe(result.text);
    expect(state).toEqual({ active: 0, peak: 1, grants: 1 });
  });

  it('keeps the permit while the provider stream is paused before done', async () => {
    const { limiter, state } = trackedLimiter(1);
    const events: ConcurrencyEvent[] = [];
    let reachedPause!: () => void;
    const paused = new Promise<void>(resolve => (reachedPause = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => (resume = resolve));
    const probe: ProviderProbe = {
      calls: 0,
      onRequest: requirePermit(state),
      beforeDone: () => {
        reachedPause();
        return resumed;
      },
    };
    const agent = createAgent({
      model: 'fake/model',
      concurrency: { limiter },
      events: { onConcurrency: e => events.push(e) },
      pi: { extensions: [fakeProvider(() => ({ text: 'streamed' }), probe)] },
    });
    const first = agent.stream({ prompt: 'first' });
    const firstDeltas: string[] = [];
    for await (const delta of first.textStream) {
      firstDeltas.push(delta);
      if (firstDeltas.length === 1) break;
    }
    // A run that ends instead of pausing fails here rather than hanging.
    await Promise.race([paused, first.result]);
    // Text has been delivered, the response is still open: the slot is held.
    expect(firstDeltas).toEqual(['streamed']);
    expect(state.active).toBe(1);
    const second = agent.run({ prompt: 'second' });
    await vi.waitFor(() => {
      expect(events.filter(e => e.type === 'wait-started')).toHaveLength(2);
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(probe.calls).toBe(1);
    expect(state.active).toBe(1);

    resume();
    expect((await first.result).text).toBe('streamed');
    expect((await second).text).toBe('streamed');
    expect(probe.calls).toBe(2);
    // The second request got the slot only after the first released it.
    expect(state.peak).toBe(1);
    expect(state.active).toBe(0);
  });

  it('admits repair requests separately', async () => {
    const { limiter } = trackedLimiter(1);
    const acquired: ConcurrencyEvent[] = [];
    const agent = createAgent({
      model: 'fake/model',
      concurrency: { limiter },
      events: { onConcurrency: e => e.type === 'acquired' && acquired.push(e) },
      pi: {
        extensions: [
          fakeProvider(({ index }) =>
            index === 0
              ? { text: 'forgot to submit' }
              : { toolCall: { name: 'submitResult', arguments: { ok: true } } },
          ),
        ],
      },
    });
    const result = await agent.run({
      prompt: 'go',
      schema: z.object({ ok: z.boolean() }),
    });
    expect(result.data).toEqual({ ok: true });
    expect(acquired).toHaveLength(2);
  });

  it('releases the permit and preserves the provider error on failure', async () => {
    const { limiter, state } = trackedLimiter(1);
    const agent = createAgent({
      model: 'fake/model',
      concurrency: { limiter },
      pi: {
        extensions: [
          fakeProvider(() => ({ error: 'bad request: invalid model input' })),
        ],
      },
    });
    const error = await agent.run({ prompt: 'go' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TurnError);
    expect((error as Error).message).toContain('invalid model input');
    expect(state.active).toBe(0);
  });

  it('fails with a concurrency timeout within the run budget and never calls the provider', async () => {
    const { limiter, inner } = trackedLimiter(1);
    const blocker = new AbortController();
    const held = await inner.acquire({
      workload: undefined,
      runId: 'other',
      rootRunId: 'other',
      parentRunId: undefined,
      requestId: 'r',
      metadata: {},
      timeoutMs: undefined,
      signal: blocker.signal,
    });
    const probe: ProviderProbe = { calls: 0 };
    const agent = createAgent({
      model: 'fake/model',
      concurrency: { limiter },
      pi: { extensions: [fakeProvider(() => ({ text: 'never' }), probe)] },
    });
    const startedAt = Date.now();
    const error = await agent
      .run({ prompt: 'go', timeoutMs: 1_500 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConcurrencyTimeoutError);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(probe.calls).toBe(0);
    await inner.release(held);
    expect((await inner.stats()).queued).toBe(0);
  });

  it('fails closed when the backend is unavailable', async () => {
    const probe: ProviderProbe = { calls: 0 };
    const broken: ConcurrencyLimiter = {
      name: 'broken',
      acquire: () => Promise.reject(new Error('ECONNREFUSED')),
      renew: () => Promise.resolve(undefined),
      release: () => Promise.resolve(),
    };
    const agent = createAgent({
      model: 'fake/model',
      concurrency: { limiter: broken },
      pi: { extensions: [fakeProvider(() => ({ text: 'never' }), probe)] },
    });
    const error = await agent.run({ prompt: 'go' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConcurrencyLimiterError);
    expect((error as Error).cause).toMatchObject({ message: 'ECONNREFUSED' });
    expect(probe.calls).toBe(0);
  });

  it('aborts the request and fails the run when the lease is lost', async () => {
    let aborted = false;
    let leases = 0;
    const losing: ConcurrencyLimiter = {
      name: 'losing',
      acquire: () =>
        Promise.resolve({
          id: `lease-${++leases}`,
          workload: undefined,
          ttlMs: 60,
        }),
      // The coordinator no longer knows the lease.
      renew: () => Promise.resolve(undefined),
      release: () => Promise.resolve(),
    };
    const probe: ProviderProbe = { calls: 0 };
    const agent = createAgent({
      model: 'fake/model',
      concurrency: { limiter: losing },
      events: {
        onConcurrency: e => {
          if (e.type === 'lease-lost') aborted = true;
        },
      },
      pi: {
        extensions: [fakeProvider(() => ({ text: 'too slow' }), probe, 2_000)],
      },
    });
    const startedAt = Date.now();
    const error = await agent.run({ prompt: 'go' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConcurrencyLeaseLostError);
    expect(aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_900);
    // No retry or further request continued under the lost lease.
    expect(probe.calls).toBe(1);
  });

  it("keeps a child on its parent's workload unless the run selects one", async () => {
    const limiter = createConcurrencyLimiter({
      maxConcurrent: 2,
      workloads: { interactive: {}, background: {} },
    });
    const seen: string[] = [];
    const record = (e: ConcurrencyEvent) => {
      if (e.type === 'acquired')
        seen.push(`${e.parentRunId ? 'child' : 'parent'}:${e.workload ?? ''}`);
    };
    const child = createAgent({
      model: 'fake/model',
      // The child's own default does not move inherited work.
      concurrency: { limiter, workload: 'interactive' },
      events: { onConcurrency: record },
      pi: { extensions: [fakeProvider(() => ({ text: 'leaf' }))] },
    });
    const parent = createAgent({
      model: 'fake/model',
      concurrency: { limiter, workload: 'background' },
      events: { onConcurrency: record },
      tools: {
        inherit: {
          description: 'Child on the inherited workload.',
          schema: z.object({}),
          execute: async () => (await child.run({ prompt: 'x' })).text,
        },
        select: {
          description: 'Child on an explicit workload.',
          schema: z.object({}),
          execute: async () =>
            (
              await child.run({
                prompt: 'x',
                concurrency: { workload: 'interactive' },
              })
            ).text,
        },
      },
      pi: {
        extensions: [
          fakeProvider(({ toolResults }) =>
            toolResults === 0
              ? { toolCall: { name: 'inherit', arguments: {} } }
              : toolResults === 1
                ? { toolCall: { name: 'select', arguments: {} } }
                : { text: 'done' },
          ),
        ],
      },
    });
    await parent.run({ prompt: 'go' });
    expect(seen).toEqual([
      'parent:background',
      'child:background',
      'parent:background',
      'child:interactive',
      'parent:background',
    ]);
  });

  it('runs unchanged without a limiter', async () => {
    const agent = createAgent({
      model: 'fake/model',
      pi: { extensions: [fakeProvider(() => ({ text: 'plain' }))] },
    });
    expect((await agent.run({ prompt: 'go' })).text).toBe('plain');
  });
});

/**
 * A pool of one-slot logins that keeps a child on its parent's login. Each
 * login has its own one-slot limiter, so a child that waited for its
 * parent's slot would deadlock.
 */
function loginPool(
  keys: string[],
  options: { beforeRetry?: () => Promise<void> } = {},
) {
  const requests: CredentialLeaseRequest[] = [];
  const releases: {
    key: string;
    answered: boolean | undefined;
    failed: boolean;
  }[] = [];
  const limits = new Map(keys.map(key => [key, trackedLimiter(1)]));
  const pool: CredentialPool = {
    acquire: request => {
      requests.push(request);
      const key = [request.parent?.key, ...keys].find(
        candidate =>
          candidate !== undefined && !request.triedKeys.includes(candidate),
      );
      const limit = key === undefined ? undefined : limits.get(key);
      if (key === undefined || !limit) {
        return Promise.reject(new Error('no login left'));
      }
      return Promise.resolve({
        key,
        store: { withLock: async (_key, fn) => (await fn(undefined)).result },
        account: { id: `${key}-id`, name: key },
        concurrency: { limiter: limit.limiter, workload: 'default' },
        release: async ({ error, answered }) => {
          releases.push({ key, answered, failed: error !== undefined });
          if (error === undefined) return undefined;
          await options.beforeRetry?.();
          return { retry: true };
        },
      });
    },
  };
  const peaks = () =>
    Object.fromEntries(
      [...limits].map(([key, limit]) => [key, limit.state.peak]),
    );
  return { pool, requests, releases, peaks };
}

describe('credential pool (end to end)', { timeout: 30_000 }, () => {
  interface SelectionEvents {
    onCredentialSelected: (e: CredentialSelectedEvent) => void;
  }
  const leaf = (pool: CredentialPool, events?: SelectionEvents) =>
    createAgent({
      model: 'fake/model',
      credentials: { type: 'pool', pool },
      ...(events ? { events } : {}),
      pi: { extensions: [fakeProvider(() => ({ text: 'leaf' }))] },
    });
  /** An agent whose first request calls `spawn`, then answers. */
  const spawner = (
    pool: CredentialPool,
    spawn: () => Promise<string>,
    events?: SelectionEvents,
  ) =>
    createAgent({
      model: 'fake/model',
      credentials: { type: 'pool', pool },
      ...(events ? { events } : {}),
      tools: {
        spawn: {
          description: 'Start a run.',
          schema: z.object({}),
          execute: spawn,
        },
      },
      pi: {
        extensions: [
          fakeProvider(({ toolResults }) =>
            toolResults === 0
              ? { toolCall: { name: 'spawn', arguments: {} } }
              : { text: 'done' },
          ),
        ],
      },
    });

  it("keeps a child on its parent's one-slot login without deadlock", async () => {
    const { pool, requests, releases, peaks } = loginPool(['a', 'b']);
    const selected: CredentialSelectedEvent[] = [];
    const events = {
      onCredentialSelected: (e: CredentialSelectedEvent) => selected.push(e),
    };
    const child = leaf(pool, events);
    const parent = spawner(
      pool,
      async () => (await child.run({ prompt: 'child' })).text,
      events,
    );

    const result = await parent.run({ prompt: 'go' });

    expect(result.text).toBe('done');
    expect(result.account).toEqual({ id: 'a-id', name: 'a' });
    expect(requests.map(r => [r.attempt, r.parentRunId, r.parent])).toEqual([
      [1, undefined, undefined],
      [1, requests[0]?.runId, { key: 'a', workload: 'default' }],
    ]);
    expect(peaks()).toEqual({ a: 1, b: 0 });
    expect(releases).toEqual([
      { key: 'a', answered: true, failed: false },
      { key: 'a', answered: true, failed: false },
    ]);
    const [parentRun, childRun] = selected;
    expect(selected).toHaveLength(2);
    expect(parentRun).toEqual({
      runId: requests[0]?.runId,
      parentRunId: undefined,
      provider: 'fake',
      attempt: 1,
      account: { id: 'a-id', name: 'a' },
    });
    expect(childRun).toEqual({
      runId: requests[1]?.runId,
      parentRunId: requests[0]?.runId,
      provider: 'fake',
      attempt: 1,
      account: { id: 'a-id', name: 'a' },
    });
  });

  it('keeps parallel children and their children on the login', async () => {
    const { pool, requests, peaks } = loginPool(['a', 'b']);
    const selected: CredentialSelectedEvent[] = [];
    const events = {
      onCredentialSelected: (e: CredentialSelectedEvent) => selected.push(e),
    };
    const grandchild = leaf(pool, events);
    const child = spawner(
      pool,
      async () => (await grandchild.run({ prompt: 'leaf' })).text,
      events,
    );
    const parent = spawner(
      pool,
      async () => {
        const results = await Promise.all(
          [1, 2].map(() => child.run({ prompt: 'child' })),
        );
        return results.map(r => r.text).join(',');
      },
      events,
    );

    const result = await parent.run({ prompt: 'go' });

    expect(result.text).toBe('done');
    expect(requests).toHaveLength(5);
    expect(requests.slice(1).map(r => r.parent)).toEqual(
      Array.from({ length: 4 }, () => ({ key: 'a', workload: 'default' })),
    );
    const [root, ...rest] = selected;
    expect(root?.parentRunId).toBeUndefined();
    const children = rest.filter(e => e.parentRunId === root?.runId);
    expect(children).toHaveLength(2);
    const childIds = new Set(children.map(e => e.runId));
    expect(rest.filter(e => childIds.has(e.parentRunId ?? ''))).toHaveLength(2);
    expect(peaks()).toEqual({ a: 1, b: 0 });
  });

  it('stops naming the parent once the parent released its login', async () => {
    let parentDone: () => void = () => undefined;
    const parentFinished = new Promise<void>(resolve => {
      parentDone = resolve;
    });
    const { pool, requests, releases } = loginPool(['a', 'b'], {
      beforeRetry: () => parentFinished,
    });
    const childProbe: ProviderProbe = { calls: 0 };
    const child = createAgent({
      model: 'fake/model',
      credentials: { type: 'pool', pool },
      pi: {
        extensions: [
          fakeProvider(
            ({ index }) =>
              index === 0 ? { error: 'usage limit' } : { text: 'late' },
            childProbe,
          ),
        ],
      },
    });
    let childRun: Promise<{ text: string }> | undefined;
    const parent = spawner(pool, () => {
      // The tool returns at once; the child outlives the parent's turn.
      childRun = child.run({ prompt: 'child' });
      return Promise.resolve('started');
    });

    const result = await parent.run({ prompt: 'go' });
    parentDone();
    if (!childRun) throw new Error('child did not start');
    const late = await childRun;

    expect(result.text).toBe('done');
    expect(late.text).toBe('late');
    expect(requests.map(r => [r.attempt, r.parent])).toEqual([
      [1, undefined],
      [1, { key: 'a', workload: 'default' }],
      [2, undefined],
    ]);
    // The parent's answer and the child's failure finish in either order.
    expect(releases.slice(0, 2)).toEqual(
      expect.arrayContaining([
        { key: 'a', answered: true, failed: false },
        { key: 'a', answered: false, failed: true },
      ]),
    );
    expect(releases[2]).toEqual({ key: 'b', answered: true, failed: false });
    expect(childProbe.calls).toBe(2);
  });
});

describe('login reads (end to end)', { timeout: 30_000 }, () => {
  /** A store that counts how each login is read. */
  function countingStore() {
    const reads: { key: string; isShared: boolean }[] = [];
    const store: CredentialStore = {
      readShared(key) {
        reads.push({ key, isShared: true });
        return Promise.resolve({ fake: { type: 'api_key', key } });
      },
      async withLock(key, fn) {
        reads.push({ key, isShared: false });
        return (await fn({ fake: { type: 'api_key', key } })).result;
      },
    };
    return { reads, store };
  }

  it.each([
    { reads: 'past', wrapper: {}, key: 'login', isShared: true },
    {
      reads: 'through',
      wrapper: { readShared: undefined },
      key: 'tenant:login',
      isShared: false,
    },
  ])(
    'a run reads $reads the `withLock` of a wrapper with $wrapper',
    async ({ wrapper, key, isShared }) => {
      const { reads, store } = countingStore();
      const agent = createAgent({
        model: 'fake/model',
        credentials: {
          type: 'shared',
          key: 'login',
          store: {
            ...store,
            withLock: (name, fn) => store.withLock(`tenant:${name}`, fn),
            ...wrapper,
          },
        },
        pi: { extensions: [fakeProvider(() => ({ text: 'done' }))] },
      });
      await expect(agent.run({ prompt: 'go' })).resolves.toMatchObject({
        text: 'done',
      });
      expect(reads.length).toBeGreaterThan(0);
      expect(reads).toEqual(reads.map(() => ({ key, isShared })));
    },
  );

  it.each([
    { source: 'pool', agentLimit: false, accountLimit: false },
    { source: 'pool', agentLimit: true, accountLimit: false },
    { source: 'pool', agentLimit: false, accountLimit: true },
    { source: 'pool', agentLimit: true, accountLimit: true },
    { source: 'chain', agentLimit: false, accountLimit: false },
    { source: 'chain', agentLimit: true, accountLimit: false },
  ])(
    'every read of a $source takes the lock only with a limiter (agent: $agentLimit, account: $accountLimit)',
    async ({ source, agentLimit, accountLimit }) => {
      const { reads, store } = countingStore();
      let readsBeforeChild = 0;
      const pool: CredentialPool = {
        acquire: ({ parent, triedKeys }) =>
          Promise.resolve({
            key: parent?.key ?? (triedKeys.length === 0 ? 'first' : 'second'),
            store,
            ...(accountLimit
              ? { concurrency: { limiter: trackedLimiter(5).limiter } }
              : {}),
            release: ({ error }) =>
              Promise.resolve(
                error === undefined ? undefined : { retry: true },
              ),
          }),
      };
      const child = createAgent({
        model: 'fake/model',
        credentials:
          source === 'pool'
            ? { type: 'pool', pool }
            : { type: 'shared', key: 'child', store },
        pi: { extensions: [fakeProvider(() => ({ text: 'child' }))] },
      });
      const agent = createAgent({
        model: 'fake/model',
        credentials:
          source === 'pool'
            ? { type: 'pool', pool }
            : [
                { type: 'shared', key: 'first', store },
                { type: 'shared', key: 'second', store },
              ],
        ...(agentLimit
          ? { concurrency: { limiter: trackedLimiter(5).limiter } }
          : {}),
        tools: {
          spawn: {
            description: 'Start a run.',
            schema: z.object({}),
            execute: async () => {
              readsBeforeChild = reads.length;
              return (await child.run({ prompt: 'child' })).text;
            },
          },
        },
        pi: {
          extensions: [
            fakeProvider(({ index, toolResults }) => {
              // The first login is refused; then one request is repeated.
              if (index === 0) return { error: '401 Unauthorized' };
              if (index === 1) return { error: 'overloaded_error' };
              return toolResults === 0
                ? { toolCall: { name: 'spawn', arguments: {} } }
                : { text: 'done' };
            }),
          ],
        },
      });

      expect((await agent.run({ prompt: 'go' })).text).toBe('done');

      const keys = reads.map(({ key }) => key);
      expect(new Set(keys.slice(0, readsBeforeChild))).toEqual(
        new Set(['first', 'second']),
      );
      expect(keys[readsBeforeChild]).toBe(
        source === 'pool' ? 'second' : 'child',
      );
      expect(keys.at(-1)).toBe('second');
      expect(new Set(reads.map(({ isShared }) => isShared))).toEqual(
        new Set([!agentLimit && !accountLimit]),
      );
    },
  );
});
