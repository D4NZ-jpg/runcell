import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from '@standard-schema/spec';
import { asSchema, type FlexibleSchema } from '@ai-sdk/provider-utils';
import { z } from 'zod';
import type { ResolvedAgentConfig } from './create-agent.js';
import type {
  AuthBlob,
  ConcreteCredentialPlan,
  CredentialLeaseRequest,
  CredentialPool,
  CredentialStore,
} from './credentials.js';
import type { RuncellRuntime, RuntimeRunInput } from './runtime.js';
import type {
  AgentEvents,
  AgentOptions,
  AgentSchema,
  ChangedFile,
  CredentialSelectedEvent,
  FinishEvent,
  ModelRequestEvent,
  RepairEvent,
  RunOptions,
  ToolCallEvent,
  ToolDefinition,
  ToolExecuteContext,
  ToolResultEvent,
} from './types.js';

describe('defaultRuntime', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates the harness, seeds files and returns submitted data', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'done' }];
      },
    ]);
    const runtime = await loadRuntime();
    const schema = z.object({ ok: z.boolean() });
    const bytes = new Uint8Array([1, 2, 3]);

    const result = await runtime.run(
      createRuntimeInput(schema, {
        agentOptions: { systemPrompt: 'Use concise answers.' },
        runOptions: {
          files: [
            { path: 'src/input.txt', text: 'hello' },
            { path: 'assets/blob.bin', bytes },
          ],
        },
      }),
    );

    expect(result).toEqual({
      data: { ok: true },
      text: 'done',
      files: [],
      finishReason: 'stop',
      sessionId: 'test-session',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        costMeasured: true,
      },
    });
    // The virtual sandbox gets the indexed filesystem (modules are reset per
    // test, so compare by name rather than class identity).
    expect(
      state.sandboxSettings.map(settings => ({
        ...settings,
        fs: settings?.fs?.constructor.name,
      })),
    ).toEqual([{ fs: 'IndexedInMemoryFs' }]);
    // runcell owns the sandbox it created and disposes it after the run.
    expect(state.sandboxSession.destroyCount).toBe(1);
    expect(state.piSettings[0]).toMatchObject({
      model: 'anthropic/test',
      auth: { apiKeys: { anthropic: 'test-key' } },
    });
    expect(state.instances[0]?.settings.instructions).toBe(
      'When the task is complete, call submitResult with the structured result.',
    );
    const appendSystemPrompt = (
      state.piSettings[0] as {
        appendSystemPromptOverride?: (sections: string[]) => string[];
      }
    ).appendSystemPromptOverride;
    expect(appendSystemPrompt?.(['base'])).toEqual([
      'base',
      'Use concise answers.',
    ]);
    expect(state.sandboxSession.runs.map(run => run.command)).toEqual([
      "mkdir -p '/work/src' '/work/assets'",
    ]);
    expect(state.sandboxSession.textWrites).toEqual([
      { path: '/work/src/input.txt', content: 'hello' },
    ]);
    expect(state.sandboxSession.binaryWrites).toEqual([
      { path: '/work/assets/blob.bin', content: bytes },
    ]);
    expect(state.instances[0]?.session?.destroyCount).toBe(1);
  });

  it('creates seeded directories once per batch of 200 instead of once per file', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();
    // 450 files in 401 distinct directories: two files share `dir0`.
    const files = Array.from({ length: 450 }, (_, index) => ({
      path: `dir${index % 401}/file${index}.txt`,
      text: `${index}`,
    }));

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        runOptions: { files },
      }),
    );

    const commands = state.sandboxSession.runs.map(run => run.command);
    expect(commands).toHaveLength(3);
    expect(commands.map(command => command.split(' ').length - 2)).toEqual([
      200, 200, 1,
    ]);
    expect(commands[0]).toMatch(/^mkdir -p '\/work\/dir0' '\/work\/dir1' /);
    expect(commands[2]).toBe("mkdir -p '/work/dir400'");
    expect(state.sandboxSession.textWrites).toHaveLength(450);
  });

  it('shell-quotes seeded directories with spaces, quotes and unicode', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        runOptions: {
          files: [
            { path: 'my docs/it\'s "here"/a.txt', text: 'a' },
            { path: 'données/日本語 $HOME `x`/b.txt', text: 'b' },
          ],
        },
      }),
    );

    expect(state.sandboxSession.runs.map(run => run.command)).toEqual([
      `mkdir -p '/work/my docs/it'"'"'s "here"' '/work/données/日本語 $HOME \`x\`'`,
    ]);
  });

  it('stops seeding files once the run signal aborts', async () => {
    const state = installRuntimeMocks();
    const runtime = await loadRuntime();
    const callerAbort = new AbortController();
    state.sandboxSession.onRun = () => {
      callerAbort.abort(new Error('connection dropped'));
    };
    const files = Array.from({ length: 450 }, (_, index) => ({
      path: `dir${index}/file.txt`,
      text: `${index}`,
    }));

    await expect(
      runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          runOptions: { files, signal: callerAbort.signal },
        }),
      ),
    ).rejects.toThrow('connection dropped');

    // The first mkdir batch aborted the signal, so the second one is not
    // started and no file is written.
    expect(state.sandboxSession.runs).toHaveLength(1);
    expect(state.sandboxSession.textWrites).toEqual([]);
    expect(state.instances[0]?.streamCalls).toEqual([]);
  });

  it('generates a session id when the run does not pin one', async () => {
    installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'done' }];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        runOptions: { sessionId: undefined },
      }),
    );

    expect(result.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('disposes the owned sandbox when session initialization fails', async () => {
    const state = installRuntimeMocks();
    state.createSessionError = new Error('init failed');
    const runtime = await loadRuntime();

    await expect(
      runtime.run(createRuntimeInput(z.object({ ok: z.boolean() }))),
    ).rejects.toThrow('init failed');
    expect(state.sandboxSession.destroyCount).toBe(1);
  });

  it('terminates the active turn immediately after a valid submission', async () => {
    let turnSignal: AbortSignal | undefined;
    const finishes: FinishEvent[] = [];
    const state = installRuntimeMocks([
      (agent, input) => ({
        async *[Symbol.asyncIterator]() {
          turnSignal = input.abortSignal;
          yield { type: 'text-delta', text: 'before' };
          agent.submit({ ok: true });
          if (!input.abortSignal?.aborted) {
            await new Promise<void>(resolve => {
              input.abortSignal?.addEventListener(
                'abort',
                () => {
                  resolve();
                },
                { once: true },
              );
            });
          }
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await Promise.race([
      runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: {
            events: { onFinish: event => finishes.push(event) },
          },
        }),
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error('run did not terminate'));
        }, 250);
      }),
    ]);

    expect(result.data).toEqual({ ok: true });
    expect(result.text).toBe('before');
    expect(turnSignal?.aborted).toBe(true);
    expect(turnSignal?.reason).toBe(Symbol.for('runcell.pi.silent-turn-abort'));
    expect(finishes).toEqual([
      { sessionId: 'test-session', finishReason: 'stop' },
    ]);
    expect(state.instances[0]?.session?.destroyCount).toBe(1);
  });

  it('does not duplicate onFinish when a finish part follows submission', async () => {
    const finishes: FinishEvent[] = [];
    const errors: unknown[] = [];
    installRuntimeMocks([
      agent => ({
        async *[Symbol.asyncIterator]() {
          await agent.submitAsync({ ok: true });
          yield { type: 'finish', finishReason: 'tool-calls' };
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: {
          events: {
            onFinish: event => finishes.push(event),
            onError: error => errors.push(error),
          },
        },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect(result.finishReason).toBe('tool-calls');
    expect(finishes).toEqual([
      { sessionId: 'test-session', finishReason: 'tool-calls' },
    ]);
    expect(errors).toEqual([]);
  });

  it('keeps an invalid Zod submission in the same turn, then accepts a valid one', async () => {
    let signal: AbortSignal | undefined;
    const state = installRuntimeMocks([
      (agent, input) => ({
        async *[Symbol.asyncIterator]() {
          signal = input.abortSignal;
          await agent.submitAsync({ ok: 'invalid' });
          expect(signal?.aborted).toBe(false);
          yield { type: 'text-delta', text: 'correcting' };
          await agent.submitAsync({ ok: true });
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { maxRepairs: 0 },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect(result.text).toBe('correcting');
    expect(state.instances[0]?.streamCalls).toHaveLength(1);
  });

  it('validates an async Standard JSON Schema submission inside execute', async () => {
    const schema = createStandardSchema({ withJsonSchema: true, async: true });
    let signal: AbortSignal | undefined;
    const state = installRuntimeMocks([
      (agent, input) => ({
        async *[Symbol.asyncIterator]() {
          signal = input.abortSignal;
          yield { type: 'text-delta', text: '' };
          await agent.submitAsync({ count: 'invalid' });
          expect(signal?.aborted).toBe(false);
          await agent.submitAsync({ count: 3 });
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(schema, { config: { maxRepairs: 0 } }),
    );

    expect(result.data).toEqual({ doubled: 6 });
    expect(state.instances[0]?.streamCalls).toHaveLength(1);
  });

  it('accepts a cross-realm Promise returned by Standard Schema validation', async () => {
    interface Output {
      source: string;
    }
    let crossRealmPromise: Promise<StandardSchemaV1.Result<Output>> | undefined;
    const schema: AgentSchema<Output> = {
      '~standard': {
        version: 1,
        vendor: 'cross-realm-test',
        validate() {
          crossRealmPromise = runInNewContext(
            `Promise.resolve({ value: { source: 'cross-realm' } })`,
          ) as Promise<StandardSchemaV1.Result<Output>>;
          return crossRealmPromise;
        },
      },
    };
    installRuntimeMocks([
      agent => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta', text: '' };
          await agent.submitAsync({ source: 'input' });
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(schema, { config: { maxRepairs: 0 } }),
    );

    expect(crossRealmPromise).toBeDefined();
    expect(crossRealmPromise).not.toBeInstanceOf(Promise);
    expect(result.data).toEqual({ source: 'cross-realm' });
  });

  it('keeps model schema projection unvalidated and invokes the user validator once', async () => {
    interface Output {
      transformed: number;
    }
    let validationCount = 0;
    const schema: AgentSchema<Output> & StandardJSONSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'single-validation-test',
        jsonSchema: {
          input: () => ({
            type: 'object',
            properties: { count: { type: 'number' } },
            required: ['count'],
          }),
          output: () => ({ type: 'object' }),
        },
        validate(value) {
          validationCount += 1;
          return {
            value: {
              transformed: (value as { count: number }).count * 3,
            },
          };
        },
      },
    };
    installRuntimeMocks([
      agent => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta', text: '' };
          const submitResult = agent.settings.tools['submitResult'];
          expect(submitResult).toBeDefined();
          const parseSchema = asSchema(submitResult?.inputSchema);
          expect(parseSchema.validate).toBeUndefined();
          await expect(
            Promise.resolve(parseSchema.jsonSchema),
          ).resolves.toMatchObject({
            type: 'object',
            properties: { count: { type: 'number' } },
            required: ['count'],
          });
          expect(validationCount).toBe(0);

          await agent.submitAsync({ count: 7 });
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(schema, { config: { maxRepairs: 0 } }),
    );

    expect(validationCount).toBe(1);
    expect(result.data).toEqual({ transformed: 21 });
  });

  it('validates and transforms a stateful async submission exactly once', async () => {
    interface Output {
      transformed: number;
    }
    let validationCount = 0;
    const schema: AgentSchema<Output> = {
      '~standard': {
        version: 1,
        vendor: 'stateful-test',
        async validate(value) {
          validationCount += 1;
          await Promise.resolve();
          return {
            value: {
              transformed: (value as { count: number }).count * 3,
            },
          };
        },
      },
    };
    installRuntimeMocks([
      agent => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta', text: '' };
          await agent.submitAsync({ count: 7 });
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(schema, { config: { maxRepairs: 0 } }),
    );

    expect(validationCount).toBe(1);
    expect(result.data).toEqual({ transformed: 21 });
  });

  it('validates a wrapped Standard Schema submission inside execute', async () => {
    const schema = createStandardSchema({
      withJsonSchema: false,
      async: false,
    });
    let signal: AbortSignal | undefined;
    const state = installRuntimeMocks([
      (agent, input) => ({
        async *[Symbol.asyncIterator]() {
          signal = input.abortSignal;
          yield { type: 'text-delta', text: '' };
          await agent.submitAsync({ count: null });
          expect(signal?.aborted).toBe(false);
          await agent.submitAsync({ count: 4 });
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(schema, { config: { maxRepairs: 0 } }),
    );

    expect(result.data).toEqual({ doubled: 8 });
    expect(state.instances[0]?.streamCalls).toHaveLength(1);
  });

  it('wraps an object caller reason with reconciled usage and exact cause', async () => {
    const callerAbort = new AbortController();
    const callerError = { code: 'caller-cancelled' };
    const schema = createStandardSchema({ withJsonSchema: true, async: true });
    const errors: unknown[] = [];
    let turnSignal: AbortSignal | undefined;
    const state = installRuntimeMocks([
      (agent, input) => ({
        async *[Symbol.asyncIterator]() {
          turnSignal = input.abortSignal;
          yield { type: 'text-delta', text: '' };
          const submission = agent.submitAsync({ count: 2 });
          state.sessionUsageTotals.set(getTestSession(agent), {
            inputTokens: 12,
            outputTokens: 3,
            cacheReadTokens: 4,
            cacheWriteTokens: 1,
            costUsd: 0.02,
          });
          callerAbort.abort(callerError);
          await submission;
          throw new Error('harness abort failed');
        },
      }),
    ]);
    const runtime = await loadRuntime();

    await expect(
      runtime.run(
        createRuntimeInput(schema, {
          agentOptions: { events: { onError: error => errors.push(error) } },
          config: { maxRepairs: 0 },
          runOptions: { signal: callerAbort.signal },
        }),
      ),
    ).rejects.toSatisfy((failure: unknown) => {
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).name).toBe('TurnError');
      expect((failure as Error).cause).toBe(callerError);
      expect((failure as Error & { usage: unknown }).usage).toEqual({
        inputTokens: 12,
        outputTokens: 3,
        cacheReadTokens: 4,
        cacheWriteTokens: 1,
        totalTokens: 20,
        costUsd: 0.02,
        costMeasured: true,
      });
      expect(errors).toEqual([failure]);
      return true;
    });
    expect(turnSignal?.reason).toBe(callerError);
    // The caller-owned reason object is never mutated.
    expect('usage' in callerError).toBe(false);
  });

  it('wraps a primitive caller reason with reconciled usage and exact cause', async () => {
    const callerAbort = new AbortController();
    const errors: unknown[] = [];
    const state = installRuntimeMocks([
      agent => ({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { type: 'text-delta', text: 'partial' };
          state.sessionUsageTotals.set(getTestSession(agent), {
            inputTokens: 7,
            outputTokens: 2,
            cacheReadTokens: 1,
            cacheWriteTokens: 0,
            costUsd: 0.01,
          });
          callerAbort.abort('caller stopped');
          throw new Error('harness abort failed');
        },
      }),
    ]);
    const runtime = await loadRuntime();
    const { TurnError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
          config: { maxRepairs: 0 },
          runOptions: { signal: callerAbort.signal },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TurnError);
    expect((failure as Error).cause).toBe('caller stopped');
    expect((failure as InstanceType<typeof TurnError>).usage).toEqual({
      inputTokens: 7,
      outputTokens: 2,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
      totalTokens: 10,
      costUsd: 0.01,
      costMeasured: true,
    });
    expect(errors).toEqual([failure]);
  });

  it.each([
    { name: 'a TurnError with stale usage', withUsage: true },
    { name: 'an IncompleteResultError without usage', withUsage: false },
  ])(
    'wraps a caller abort reason that is $name instead of adopting it',
    async ({ withUsage }) => {
      const { IncompleteResultError, TurnError } = await import('./errors.js');
      const staleUsage = {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 2,
        costUsd: 0.5,
        costMeasured: true,
      };
      const callerReason = withUsage
        ? new TurnError('previous run failed', { usage: staleUsage })
        : new IncompleteResultError('previous run failed');
      const callerAbort = new AbortController();
      const errors: unknown[] = [];
      const state = installRuntimeMocks([
        agent => ({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield { type: 'text-delta', text: 'partial' };
            state.sessionUsageTotals.set(getTestSession(agent), {
              inputTokens: 7,
              outputTokens: 2,
              cacheReadTokens: 1,
              cacheWriteTokens: 0,
              costUsd: 0.01,
            });
            callerAbort.abort(callerReason);
            throw new Error('harness abort failed');
          },
        }),
      ]);
      const runtime = await loadRuntime();

      const failure = await runtime
        .run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: { events: { onError: error => errors.push(error) } },
            config: { maxRepairs: 0 },
            runOptions: { signal: callerAbort.signal },
          }),
        )
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(TurnError);
      expect(failure).not.toBe(callerReason);
      expect((failure as Error).cause).toBe(callerReason);
      expect((failure as InstanceType<typeof TurnError>).usage).toEqual({
        inputTokens: 7,
        outputTokens: 2,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        totalTokens: 10,
        costUsd: 0.01,
        costMeasured: true,
      });
      expect(errors).toEqual([failure]);
      // The caller's own error is never mutated.
      expect(callerReason.usage).toBe(withUsage ? staleUsage : undefined);
      expect(Object.hasOwn(callerReason, 'usage')).toBe(withUsage);
    },
  );

  it('returns the submission when caller cancellation happens afterward', async () => {
    const callerAbort = new AbortController();
    const callerError = new Error('late caller cancellation');
    let turnSignal: AbortSignal | undefined;
    installRuntimeMocks([
      (agent, input) => ({
        async *[Symbol.asyncIterator]() {
          turnSignal = input.abortSignal;
          yield { type: 'text-delta', text: '' };
          await agent.submitAsync({ ok: true });
          callerAbort.abort(callerError);
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { maxRepairs: 0 },
        runOptions: { signal: callerAbort.signal },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    // Both the submission's silent abort and the late caller abort reach
    // the composite turn signal. Which reason it reports is a Node
    // implementation detail (it differs between 22 and 24); the contract is
    // that the turn was aborted and the submission still won.
    expect(turnSignal?.aborted).toBe(true);
  });

  it('returns the first valid submission despite a trailing stream error', async () => {
    const errors: unknown[] = [];
    installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        agent.submit({ ok: false });
        return [{ type: 'error', error: new Error('model stream timeout') }];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { events: { onError: error => errors.push(error) } },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect(errors).toEqual([]);
  });

  it('returns a valid submission despite a trailing iterator failure', async () => {
    const errors: unknown[] = [];
    installRuntimeMocks([
      agent => ({
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<StreamPart>> {
              agent.submit({ ok: true });
              return Promise.reject(new Error('model stream timeout'));
            },
          };
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { events: { onError: error => errors.push(error) } },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect(errors).toEqual([]);
  });

  it('keeps cache identities stable without reusing sandbox session ids', async () => {
    const state = installRuntimeMocks(
      Array.from({ length: 3 }, () => agent => {
        agent.submit({ ok: true });
        return [];
      }),
    );
    const runtime = await loadRuntime();
    const sessionIds: string[] = [];
    for (const conversationId of [
      'tenant:chat',
      'tenant:chat',
      'another:chat',
    ]) {
      const result = await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          runOptions: { conversationId, sessionId: undefined },
        }),
      );
      sessionIds.push(result.sessionId);
    }
    expect(new Set(sessionIds).size).toBe(3);
    const keys = state.piSettings.map(
      settings => (settings as { providerSessionId: string }).providerSessionId,
    );
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('merges request and engine observers without adding their usage to run totals', async () => {
    const onModelRequest = vi.fn((_event: ModelRequestEvent) => undefined);
    const onEngineEvent = vi.fn();
    const runRequest = vi.fn(() => {
      throw new Error('observer');
    });
    const runEngine = vi.fn(() => {
      throw new Error('observer');
    });
    const state = installRuntimeMocks([
      agent => {
        const settings = state.piSettings[0] as {
          onProviderRequest(event: unknown): void;
          onEngineEvent(event: unknown): void;
        };
        settings.onProviderRequest({
          requestId: 'request-1',
          model: { provider: 'p', id: 'm' },
          outcome: 'completed',
          durationMs: 12,
          usage: {
            input: 10,
            output: 20,
            cacheRead: 30,
            cacheWrite: 40,
            totalTokens: 100,
            cost: { total: 0.5 },
          },
        });
        settings.onProviderRequest({
          requestId: 'request-2',
          model: { provider: 'p', id: 'm' },
          outcome: 'failed',
          durationMs: 1,
        });
        settings.onProviderRequest({
          requestId: 'request-3',
          model: { provider: 'p', id: 'm' },
          outcome: 'completed',
          durationMs: 1,
          usage: {
            input: 1,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1,
            cost: { total: 0 },
          },
        });
        settings.onEngineEvent({
          type: 'compaction',
          phase: 'start',
          reason: 'threshold',
        });
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();
    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { events: { onModelRequest, onEngineEvent } },
        runOptions: {
          events: { onModelRequest: runRequest, onEngineEvent: runEngine },
        },
      }),
    );
    expect(onModelRequest).toHaveBeenCalledTimes(3);
    expect(runRequest).toHaveBeenCalledTimes(3);
    expect(onModelRequest.mock.calls[0]?.[0].usage).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 40,
      totalTokens: 100,
      costUsd: 0.5,
      costMeasured: true,
    });
    expect(onModelRequest.mock.calls[1]?.[0]).not.toHaveProperty('usage');
    expect(onModelRequest.mock.calls[2]?.[0].usage?.costMeasured).toBe(false);
    expect(onEngineEvent).toHaveBeenCalledOnce();
    expect(runEngine).toHaveBeenCalledOnce();
    expect(result.usage.totalTokens).toBe(0);
  });

  it('wires pi extensions into the harness settings', async () => {
    const extension = () => undefined;
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { pi: { extensions: [extension] } },
      }),
    );

    expect(state.piSettings[0]).toMatchObject({
      extensionFactories: [extension],
      activateAllExtensionTools: true,
    });
  });

  it('wires the agent-level thinking level into the harness settings', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { pi: { thinkingLevel: 'high' } },
      }),
    );

    expect(state.piSettings[0]).toMatchObject({ thinkingLevel: 'high' });
  });

  it.each([
    { agentLevel: 'low', runLevel: 'xhigh' },
    { agentLevel: 'high', runLevel: 'off' },
  ] as const)(
    'lets per-run thinking level $runLevel override agent level $agentLevel',
    async ({ agentLevel, runLevel }) => {
      const state = installRuntimeMocks([
        agent => {
          agent.submit({ ok: true });
          return [];
        },
      ]);
      const runtime = await loadRuntime();

      await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { pi: { thinkingLevel: agentLevel } },
          runOptions: { pi: { thinkingLevel: runLevel } },
        }),
      );

      expect(state.piSettings[0]).toMatchObject({ thinkingLevel: runLevel });
    },
  );

  it('omits thinkingLevel from the settings when no level is set', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(createRuntimeInput(z.object({ ok: z.boolean() })));

    const settings = state.piSettings[0] as Record<string, unknown>;
    expect('thinkingLevel' in settings).toBe(false);
  });

  it('wires the transport and HTTP idle timeout into the harness settings', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { pi: { transport: 'auto', httpIdleTimeoutMs: 120_000 } },
      }),
    );

    expect(state.piSettings[0]).toMatchObject({
      transport: 'auto',
      httpIdleTimeoutMs: 120_000,
    });
  });

  it('omits the transport and HTTP idle timeout when unset', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(createRuntimeInput(z.object({ ok: z.boolean() })));

    const settings = state.piSettings[0] as Record<string, unknown>;
    expect('transport' in settings).toBe(false);
    expect('httpIdleTimeoutMs' in settings).toBe(false);
  });

  it('asks the harness to remove old tool results only for an explicit false', async () => {
    const values = [undefined, true, false];
    const state = installRuntimeMocks(
      values.map(() => agent => {
        agent.submit({ ok: true });
        return [];
      }),
    );
    const runtime = await loadRuntime();

    for (const keepCompactedToolResults of values) {
      await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          config: { keepCompactedToolResults },
        }),
      );
    }

    expect(
      state.piSettings.map(
        settings =>
          (settings as { keepCompactedToolResults?: boolean })
            .keepCompactedToolResults,
      ),
    ).toEqual([undefined, undefined, false]);
  });

  it('omits extension settings when no pi option is given', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(createRuntimeInput(z.object({ ok: z.boolean() })));

    const settings = state.piSettings[0] as Record<string, unknown>;
    expect('extensionFactories' in settings).toBe(false);
    expect('activateAllExtensionTools' in settings).toBe(false);
  });

  it('maps harness extension failures to ExtensionError with reconciled usage', async () => {
    const errors: unknown[] = [];
    const state = installRuntimeMocks([
      agent => {
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 5,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.01,
        });
        throw Object.assign(new Error('keychain unavailable'), {
          name: 'PiExtensionError',
        });
      },
    ]);
    const runtime = await loadRuntime();
    const { ExtensionError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ExtensionError);
    expect((failure as InstanceType<typeof ExtensionError>).usage).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 7,
      costUsd: 0.01,
      costMeasured: true,
    });
    expect(errors).toEqual([failure]);
  });

  it('does not add usage to session-initialization failures', async () => {
    const errors: unknown[] = [];
    const initializationError = new Error('sandbox initialization failed');
    const state = installRuntimeMocks();
    state.createSessionError = initializationError;
    const runtime = await loadRuntime();

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBe(initializationError);
    expect(failure).not.toHaveProperty('usage');
    expect(errors).toEqual([]);
  });

  it('preserves an uninspectable Proxy rejected during session initialization', async () => {
    const target = new Error('sandbox initialization failed');
    const initializationError = new Proxy(target, {
      getPrototypeOf() {
        throw new Error('getPrototypeOf trap');
      },
    });
    const errors: unknown[] = [];
    const state = installRuntimeMocks();
    state.createSessionError = initializationError;
    const runtime = await loadRuntime();

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBe(initializationError);
    expect(Object.hasOwn(target, 'usage')).toBe(false);
    expect(errors).toEqual([]);
  });

  it('accepts Standard Schema validators that are not Zod schemas', async () => {
    const schema: AgentSchema<{ ok: boolean }> = {
      '~standard': {
        version: 1,
        vendor: 'test-schema',
        validate(value) {
          if (
            value != null &&
            typeof value === 'object' &&
            (value as { ok?: unknown }).ok === true
          ) {
            return { value: { ok: true } };
          }
          return { issues: [{ message: 'ok must be true' }] };
        },
      },
    };
    installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(createRuntimeInput(schema));

    expect(result.data).toEqual({ ok: true });
  });

  it.each([{ async: false }, { async: true }])(
    'rejects a Standard Schema result that has issues even when it also has a value (async: $async)',
    async ({ async: isAsync }) => {
      const schema: AgentSchema<{ ok: boolean }> = {
        '~standard': {
          version: 1,
          vendor: 'issues-with-value-test',
          validate(value) {
            const ok = (value as { ok?: unknown }).ok === true;
            const result = ok
              ? { value: { ok: true } }
              : {
                  value: { ok: false },
                  issues: [{ message: 'ok must be true' }],
                };
            return isAsync ? Promise.resolve(result) : result;
          },
        },
      };
      let signal: AbortSignal | undefined;
      installRuntimeMocks([
        (agent, input) => ({
          async *[Symbol.asyncIterator]() {
            signal = input.abortSignal;
            await agent.submitAsync({ ok: false });
            expect(signal?.aborted).toBe(false);
            yield { type: 'text-delta', text: 'correcting' };
            await agent.submitAsync({ ok: true });
          },
        }),
      ]);
      const runtime = await loadRuntime();

      const result = await runtime.run(
        createRuntimeInput(schema, { config: { maxRepairs: 0 } }),
      );

      expect(result.data).toEqual({ ok: true });
    },
  );

  it('maps environment credentials to Pi auth settings', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-anthropic');
    vi.stubEnv('OPENAI_BASE_URL', 'https://openai.example.test/v1');
    vi.stubEnv('VERCEL_OIDC_TOKEN', 'env-oidc');
    vi.stubEnv('IGNORED_TOKEN', 'ignored');
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { credentials: { mode: 'env' } },
      }),
    );

    expect(state.piSettings[0]).toMatchObject({
      auth: {
        customEnv: {
          ANTHROPIC_API_KEY: 'env-anthropic',
          OPENAI_BASE_URL: 'https://openai.example.test/v1',
          VERCEL_OIDC_TOKEN: 'env-oidc',
        },
      },
    });
    expect(state.piSettings[0]).not.toMatchObject({
      auth: { customEnv: { IGNORED_TOKEN: 'ignored' } },
    });
  });

  it('passes API key credentials to Pi auth by provider id', async () => {
    vi.stubEnv('GROQ_API_KEY', 'env-groq');
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: {
          credentials: {
            mode: 'apiKeys',
            keys: {
              anthropic: 'anthropic-key',
              google: 'google-key',
              groq: 'groq-key',
              'vercel-ai-gateway': 'gateway-key',
            },
          },
        },
      }),
    );

    expect(state.piSettings[0]).toMatchObject({
      auth: {
        apiKeys: {
          anthropic: 'anthropic-key',
          google: 'google-key',
          groq: 'groq-key',
          'vercel-ai-gateway': 'gateway-key',
        },
      },
    });
    expect(state.piSettings[0]).not.toHaveProperty('auth.customEnv');
  });

  it('maps local and agentDir credentials to Pi agent dirs', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();
    const schema = z.object({ ok: z.boolean() });

    // The dirs do not exist; an env key satisfies the credential preflight.
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-key');
    await runtime.run(
      createRuntimeInput(schema, {
        config: { credentials: { mode: 'local' } },
      }),
    );
    await runtime.run(
      createRuntimeInput(schema, {
        config: { credentials: { mode: 'agentDir', path: '/custom-agent' } },
      }),
    );

    expect(state.piSettings).toMatchObject([
      { agentDir: '/agent-dir' },
      { agentDir: '/custom-agent' },
    ]);
  });

  it('loads the engine packages on the first run, not at import', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-key');

    await import('./index.js');
    expect(state.loads).toEqual([]);

    const runtime = await loadRuntime();
    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { credentials: { mode: 'local' } },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect([...state.loads].sort()).toEqual([
      '@ai-sdk/harness/agent',
      '@ai-sdk/sandbox-just-bash',
      '@earendil-works/pi-coding-agent',
    ]);
  });

  it('fails fast with guidance when file credentials are absent', async () => {
    // Clear every provider variable the env passthrough would accept.
    clearProviderEnv();
    const emptyDir = await mkdtemp(join(tmpdir(), 'runcell-noauth-'));

    installRuntimeMocks([]);
    const runtime = await loadRuntime();
    const { CredentialError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          config: {
            credentials: { mode: 'agentDir', path: emptyDir },
          },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CredentialError);
    const message = (failure as Error).message;
    expect(message).toContain('auth.json');
    expect(message).toContain('npx pi');
    expect(message).toContain('ANTHROPIC_API_KEY');
    expect(message).toContain('runcell.run/credentials');
  });

  it('runs when auth.json exists even without env keys', async () => {
    clearProviderEnv();
    const dir = await mkdtemp(join(tmpdir(), 'runcell-auth-'));
    await writeFile(join(dir, 'auth.json'), '{}');

    installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'finish', finishReason: 'stop' }];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { credentials: { mode: 'agentDir', path: dir } },
      }),
    );
    expect(result.data).toEqual({ ok: true });
  });

  describe('credentials chain', () => {
    const deadStore: CredentialStore = {
      withLock: async (_key, fn) => (await fn(undefined)).result,
    };
    const chain = {
      mode: 'chain' as const,
      sources: [
        { mode: 'shared' as const, key: 'prod', store: deadStore },
        { mode: 'apiKeys' as const, keys: { anthropic: 'fallback-key' } },
      ],
    };

    it('falls back to the next source on a credential error and reports it', async () => {
      const fallbacks: unknown[] = [];
      const errors: unknown[] = [];
      const state = installRuntimeMocks([
        // Attempt 1 (shared): the provider rejects the credentials.
        () => [
          {
            type: 'error',
            error: new Error('OAuth refresh failed for anthropic'),
          },
        ],
        // Attempt 2 (apiKeys): succeeds.
        agent => {
          agent.submit({ ok: true });
          return [{ type: 'finish', finishReason: 'stop' }];
        },
      ]);
      const runtime = await loadRuntime();

      const result = await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: {
            events: {
              onCredentialFallback: info => fallbacks.push(info),
              onError: error => errors.push(error),
            },
          },
          config: { credentials: chain },
        }),
      );

      expect(result.data).toEqual({ ok: true });
      // One agent per attempt, each wired to its own source.
      expect(state.piSettings).toHaveLength(2);
      expect(state.piSettings[0]).toHaveProperty('piCredentials');
      expect(state.piSettings[1]).toMatchObject({
        auth: { apiKeys: { anthropic: 'fallback-key' } },
      });
      expect(fallbacks).toEqual([
        expect.objectContaining({ from: 'shared', to: 'apiKeys' }),
      ]);
      expect((fallbacks[0] as { cause: Error }).cause.message).toContain(
        'OAuth refresh failed',
      );
      // The retried failure is not also surfaced as a run error.
      expect(errors).toEqual([]);
    });

    it('does not fall back on non-credential errors', async () => {
      const fallbacks: unknown[] = [];
      const state = installRuntimeMocks([
        () => [{ type: 'error', error: new Error('model overloaded (529)') }],
        agent => {
          agent.submit({ ok: true });
          return [];
        },
      ]);
      const runtime = await loadRuntime();

      await expect(
        runtime.run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: { onCredentialFallback: info => fallbacks.push(info) },
            },
            config: { credentials: chain },
          }),
        ),
      ).rejects.toThrow('model overloaded');
      expect(state.piSettings).toHaveLength(1);
      expect(fallbacks).toEqual([]);
    });

    it('does not fall back once a tool has executed', async () => {
      const fallbacks: unknown[] = [];
      const errors: unknown[] = [];
      const state = installRuntimeMocks([
        () => [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'bash',
            input: { command: 'rm -rf build' },
          },
          {
            type: 'error',
            error: new Error('No API key for provider: anthropic'),
          },
        ],
        agent => {
          agent.submit({ ok: true });
          return [];
        },
      ]);
      const runtime = await loadRuntime();

      await expect(
        runtime.run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: {
                onCredentialFallback: info => fallbacks.push(info),
                onError: error => errors.push(error),
              },
            },
            config: { credentials: chain },
          }),
        ),
      ).rejects.toThrow('No API key');
      // Retrying would re-run the tool's side effects: surface instead.
      expect(state.piSettings).toHaveLength(1);
      expect(fallbacks).toEqual([]);
      expect(errors).toHaveLength(1);
    });

    it('carries retried usage on a preflight failure of the last source', async () => {
      clearProviderEnv();
      const emptyDir = await mkdtemp(join(tmpdir(), 'runcell-noauth-'));
      const fallbacks: { cause: unknown }[] = [];
      const state = installRuntimeMocks([
        agent => {
          state.sessionUsageTotals.set(getTestSession(agent), {
            inputTokens: 5,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.25,
          });
          return [
            {
              type: 'error',
              error: new Error('OAuth refresh failed for anthropic'),
            },
          ];
        },
      ]);
      const runtime = await loadRuntime();
      const { CredentialError } = await import('./errors.js');

      const failure = await runtime
        .run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: { onCredentialFallback: info => fallbacks.push(info) },
            },
            config: {
              credentials: {
                mode: 'chain',
                sources: [
                  { mode: 'apiKeys', keys: { anthropic: 'first' } },
                  { mode: 'agentDir', path: emptyDir },
                ],
              },
            },
          }),
        )
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CredentialError);
      expect((failure as Error).message).toContain('auth.json');
      expect((failure as InstanceType<typeof CredentialError>).usage).toEqual({
        inputTokens: 5,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 7,
        costUsd: 0.25,
        costMeasured: true,
      });
      expect(fallbacks).toHaveLength(1);
    });

    it('keeps retried usage apart from the fallback causes a listener can change', async () => {
      clearProviderEnv();
      const emptyDir = await mkdtemp(join(tmpdir(), 'runcell-noauth-'));
      const state = installRuntimeMocks([
        agent => {
          state.sessionUsageTotals.set(getTestSession(agent), {
            inputTokens: 5,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.25,
          });
          return [
            {
              type: 'error',
              error: new Error('OAuth refresh failed for anthropic'),
            },
          ];
        },
        agent => {
          state.sessionUsageTotals.set(getTestSession(agent), {
            inputTokens: 3,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.1,
          });
          agent.submit({ ok: true });
          return [];
        },
      ]);
      const runtime = await loadRuntime();
      const { getRunUsage } = await import('./errors.js');
      const seen: (number | undefined)[] = [];

      const result = await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: {
            events: {
              onCredentialFallback: ({ cause }) => {
                const usage = getRunUsage(cause);
                seen.push(usage?.costUsd);
                if (usage) {
                  usage.inputTokens = 0;
                  usage.outputTokens = 0;
                  usage.totalTokens = 0;
                  usage.costUsd = 0;
                }
                throw new Error('listener failed');
              },
            },
          },
          config: {
            credentials: {
              mode: 'chain',
              sources: [
                { mode: 'apiKeys', keys: { anthropic: 'first' } },
                { mode: 'agentDir', path: emptyDir },
                { mode: 'apiKeys', keys: { anthropic: 'second' } },
              ],
            },
          },
        }),
      );

      // The charged attempt's failure and the preflight failure both
      // carried the usage so far; changing it did not change the run's.
      expect(seen).toEqual([0.25, 0.25]);
      expect(result.usage).toEqual({
        inputTokens: 8,
        outputTokens: 3,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 11,
        costUsd: 0.35,
        costMeasured: true,
      });
    });

    it('keeps a session-setup failure of the last source unchanged after a charged attempt', async () => {
      const initializationError = new Error('sandbox initialization failed');
      const fallbacks: { cause: unknown }[] = [];
      const errors: unknown[] = [];
      const state = installRuntimeMocks([
        agent => {
          state.sessionUsageTotals.set(getTestSession(agent), {
            inputTokens: 5,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.25,
          });
          // The next source's session will not start.
          state.createSessionError = initializationError;
          return [
            {
              type: 'error',
              error: new Error('OAuth refresh failed for anthropic'),
            },
          ];
        },
      ]);
      const runtime = await loadRuntime();
      const { getRunUsage } = await import('./errors.js');

      const failure = await runtime
        .run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: {
                onCredentialFallback: info => fallbacks.push(info),
                onError: error => errors.push(error),
              },
            },
            config: { credentials: chain },
          }),
        )
        .catch((error: unknown) => error);

      // A foreign error is neither wrapped nor given usage; the retried
      // attempt's usage stays on the fallback cause.
      expect(failure).toBe(initializationError);
      expect(Object.hasOwn(initializationError, 'usage')).toBe(false);
      expect(errors).toEqual([]);
      expect(getRunUsage(fallbacks[0]?.cause)?.costUsd).toBe(0.25);
    });

    it('surfaces the last error with the usage of every attempt when all sources fail', async () => {
      const fallbacks: unknown[] = [];
      const errors: unknown[] = [];
      const state = installRuntimeMocks([
        agent => {
          state.sessionUsageTotals.set(getTestSession(agent), {
            inputTokens: 5,
            outputTokens: 2,
            cacheReadTokens: 1,
            cacheWriteTokens: 0,
            costUsd: 0.25,
          });
          return [
            {
              type: 'error',
              error: new Error('OAuth refresh failed for anthropic'),
            },
          ];
        },
        agent => {
          state.sessionUsageTotals.set(getTestSession(agent), {
            inputTokens: 3,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.1,
          });
          return [
            {
              type: 'error',
              error: new Error('No API key for provider: anthropic'),
            },
          ];
        },
      ]);
      const runtime = await loadRuntime();
      const { TurnError } = await import('./errors.js');

      const failure = await runtime
        .run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: {
                onCredentialFallback: info => fallbacks.push(info),
                onError: error => errors.push(error),
              },
            },
            config: { credentials: chain },
          }),
        )
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(TurnError);
      expect((failure as Error).message).toContain('No API key');
      expect((failure as InstanceType<typeof TurnError>).usage).toEqual({
        inputTokens: 8,
        outputTokens: 3,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        totalTokens: 12,
        costUsd: 0.35,
        costMeasured: true,
      });
      expect(fallbacks).toHaveLength(1);
      // Only the terminal failure reaches onError.
      expect(errors).toEqual([failure]);
    });
  });

  describe('credential pool', () => {
    const answer = (agent: { submit: (data: unknown) => void }) => {
      agent.submit({ ok: true });
      return [];
    };
    const failWith = (message: string) => () => [
      { type: 'error', error: new Error(message) },
    ];

    function createPool(keys: string[], retry = true) {
      const requests: CredentialLeaseRequest[] = [];
      const released: { key: string; error: string | undefined }[] = [];
      const pool: CredentialPool = {
        acquire: async request => {
          requests.push(request);
          const key = keys[requests.length - 1];
          if (key === undefined) {
            // Modules are reset per test, so use the runtime's own class.
            const { CredentialError } = await import('./errors.js');
            throw new CredentialError('no login available');
          }
          return {
            key,
            store: { withLock: vi.fn() },
            release: ({ error }) => {
              released.push({
                key,
                error: (error as Error | undefined)?.message,
              });
              return Promise.resolve({ retry });
            },
          };
        },
      };
      return { pool, requests, released };
    }

    async function runWithPool(
      pool: CredentialPool,
      after: ConcreteCredentialPlan[] = [],
    ) {
      const fallbacks: { from: string; to: string }[] = [];
      const errors: unknown[] = [];
      const runtime = await loadRuntime();
      const outcome = await runtime
        .run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: {
                onCredentialFallback: ({ from, to }) =>
                  fallbacks.push({ from, to }),
                onError: error => errors.push(error),
              },
            },
            config: {
              credentials: {
                mode: 'chain',
                sources: [{ mode: 'pool', pool }, ...after],
              },
            },
          }),
        )
        .then(
          result => ({ data: result.data }),
          (error: unknown) => ({ error: (error as Error).message }),
        );
      return { outcome, fallbacks, errors };
    }

    it('lends one login to the run and releases it', async () => {
      const state = installRuntimeMocks([answer]);
      const { pool, requests, released } = createPool(['a']);

      const { outcome } = await runWithPool(pool);

      expect(outcome).toEqual({ data: { ok: true } });
      expect(state.piSettings[0]).toHaveProperty('piCredentials');
      expect(requests).toEqual([
        expect.objectContaining({ provider: 'anthropic', triedKeys: [] }),
      ]);
      expect(released).toEqual([{ key: 'a', error: undefined }]);
    });

    it('moves the run to another login when the pool asks for it', async () => {
      installRuntimeMocks([failWith('usage limit'), answer]);
      const { pool, requests, released } = createPool(['a', 'b']);

      const { outcome, fallbacks, errors } = await runWithPool(pool);

      expect(outcome).toEqual({ data: { ok: true } });
      expect(requests[1]?.triedKeys).toEqual(['a']);
      expect(requests[1]?.runId).toBe(requests[0]?.runId);
      expect(released).toEqual([
        { key: 'a', error: 'usage limit' },
        { key: 'b', error: undefined },
      ]);
      expect(fallbacks).toEqual([{ from: 'pool', to: 'pool' }]);
      expect(errors).toEqual([]);
    });

    it('fails when the pool does not ask for a retry', async () => {
      installRuntimeMocks([failWith('overloaded')]);
      const { pool, released } = createPool(['a', 'b'], false);

      const { outcome, errors } = await runWithPool(pool);

      expect(outcome).toEqual({ error: 'overloaded' });
      expect(released).toHaveLength(1);
      expect(errors).toHaveLength(1);
    });

    it.each([
      { type: 'text-delta', id: 't', text: 'partial', delta: 'partial' },
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'bash',
        input: { command: 'rm -rf build' },
      },
    ])('does not retry after $type', async part => {
      installRuntimeMocks([
        () => [part, { type: 'error', error: new Error('usage limit') }],
      ]);
      const { pool, requests } = createPool(['a', 'b']);

      const { outcome, errors } = await runWithPool(pool);

      expect(outcome).toEqual({ error: 'usage limit' });
      expect(requests).toHaveLength(1);
      expect(errors).toHaveLength(1);
    });

    it('falls back to the next source when no login is left', async () => {
      installRuntimeMocks([failWith('usage limit'), answer]);
      const { pool } = createPool(['a']);

      const { outcome, fallbacks, errors } = await runWithPool(pool, [
        { mode: 'apiKeys', keys: { anthropic: 'key' } },
      ]);

      expect(outcome).toEqual({ data: { ok: true } });
      expect(fallbacks).toEqual([
        { from: 'pool', to: 'pool' },
        { from: 'pool', to: 'apiKeys' },
      ]);
      expect(errors).toEqual([]);
    });

    /** Price each attempt's session with the next of `totals` before `script` runs. */
    const priced = (
      totals: { inputTokens: number; outputTokens: number; costUsd: number }[],
      script: StreamScript,
      getState: () => TestState,
    ): StreamScript => {
      return (agent, input) => {
        const usage = totals.shift();
        if (!usage) throw new Error('unexpected attempt');
        getState().sessionUsageTotals.set(getTestSession(agent), {
          ...usage,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        });
        return script(agent, input);
      };
    };

    it('adds the usage of retried logins to the final result', async () => {
      const totals = [
        { inputTokens: 5, outputTokens: 2, costUsd: 0.25 },
        { inputTokens: 4, outputTokens: 1, costUsd: 0.2 },
        { inputTokens: 3, outputTokens: 1, costUsd: 0.1 },
      ];
      const state = installRuntimeMocks([
        priced(totals, failWith('usage limit'), () => state),
        priced(totals, failWith('usage limit'), () => state),
        priced(totals, answer, () => state),
      ]);
      const { pool } = createPool(['a', 'b']);
      const runtime = await loadRuntime();

      const result = await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          config: {
            credentials: {
              mode: 'chain',
              sources: [
                { mode: 'pool', pool },
                { mode: 'apiKeys', keys: { anthropic: 'key' } },
              ],
            },
          },
        }),
      );

      expect(result.data).toEqual({ ok: true });
      expect(result.usage).toEqual({
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 16,
        costUsd: 0.55,
        costMeasured: true,
      });
    });

    it('keeps retried usage apart from the failure the pool and listeners receive', async () => {
      const totals = [
        { inputTokens: 5, outputTokens: 2, costUsd: 0.25 },
        { inputTokens: 3, outputTokens: 1, costUsd: 0.1 },
      ];
      const state = installRuntimeMocks([
        priced(totals, failWith('401 Unauthorized'), () => state),
        priced(totals, answer, () => state),
      ]);
      const { getRunUsage } = await import('./errors.js');
      const zeroUsage = (value: unknown) => {
        const usage = getRunUsage(value);
        if (usage) {
          usage.inputTokens = 0;
          usage.outputTokens = 0;
          usage.totalTokens = 0;
          usage.costUsd = 0;
        }
      };
      let acquired = 0;
      const pool: CredentialPool = {
        acquire: async () => {
          if (acquired++ > 0) {
            const { CredentialError } = await import('./errors.js');
            throw new CredentialError('no login available');
          }
          return {
            key: 'a',
            store: { withLock: vi.fn() },
            release: ({ error }) => {
              zeroUsage(error);
              return Promise.resolve({ retry: true });
            },
          };
        },
      };
      const runtime = await loadRuntime();

      const result = await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: {
            events: {
              onCredentialFallback: ({ cause }) => {
                zeroUsage(cause);
                throw new Error('listener failed');
              },
            },
          },
          config: {
            credentials: {
              mode: 'chain',
              sources: [
                { mode: 'pool', pool },
                { mode: 'apiKeys', keys: { anthropic: 'key' } },
              ],
            },
          },
        }),
      );

      expect(result.usage).toEqual({
        inputTokens: 8,
        outputTokens: 3,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 11,
        costUsd: 0.35,
        costMeasured: true,
      });
    });

    it('passes an exhausted pool error through unchanged after charged attempts', async () => {
      const totals = [
        { inputTokens: 5, outputTokens: 2, costUsd: 0.25 },
        { inputTokens: 4, outputTokens: 1, costUsd: 0.2 },
      ];
      const state = installRuntimeMocks([
        priced(totals, failWith('usage limit'), () => state),
        priced(totals, failWith('usage limit'), () => state),
      ]);
      const { pool } = createPool(['a', 'b']);
      const fallbacks: { cause: unknown }[] = [];
      const errors: unknown[] = [];
      const runtime = await loadRuntime();
      const { getRunUsage } = await import('./errors.js');

      const failure = await runtime
        .run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: {
                onCredentialFallback: info => fallbacks.push(info),
                onError: error => errors.push(error),
              },
            },
            config: { credentials: { mode: 'pool', pool } },
          }),
        )
        .catch((error: unknown) => error);

      expect((failure as Error).message).toBe('no login available');
      // The pool's own error keeps its identity and is not given usage; the
      // usage up to each retried attempt is on the fallback causes.
      expect(Object.hasOwn(failure as object, 'usage')).toBe(false);
      expect(getRunUsage(failure)).toBeUndefined();
      expect(errors).toEqual([failure]);
      expect(fallbacks.map(({ cause }) => getRunUsage(cause)?.costUsd)).toEqual(
        [0.25, 0.45],
      );
    });

    it('ignores usage carried by a pool error that is not from this run', async () => {
      const { TurnError } = await import('./errors.js');
      const staleUsage = {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 150,
        costUsd: 9,
        costMeasured: true,
      };
      const acquireError = new TurnError('401 Unauthorized', {
        usage: staleUsage,
      });
      const pool: CredentialPool = {
        acquire: () => Promise.reject(acquireError),
      };
      const totals = [{ inputTokens: 3, outputTokens: 1, costUsd: 0.1 }];
      const state = installRuntimeMocks([priced(totals, answer, () => state)]);
      const runtime = await loadRuntime();

      const result = await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          config: {
            credentials: {
              mode: 'chain',
              sources: [
                { mode: 'pool', pool },
                { mode: 'apiKeys', keys: { anthropic: 'key' } },
              ],
            },
          },
        }),
      );

      expect(result.data).toEqual({ ok: true });
      expect(result.usage).toEqual({
        inputTokens: 3,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 4,
        costUsd: 0.1,
        costMeasured: true,
      });
      expect(acquireError.usage).toBe(staleUsage);
    });

    it('stops when the pool repeats a login', async () => {
      installRuntimeMocks([failWith('usage limit')]);
      const { pool, released } = createPool(['a', 'a']);

      const { outcome, errors } = await runWithPool(pool);

      expect(outcome).toEqual({
        error: 'The credential pool returned "a" again after it failed.',
      });
      expect(released).toHaveLength(2);
      expect(errors).toHaveLength(1);
    });

    describe('transport', () => {
      function observingPool(observe: boolean) {
        const onResponse = vi.fn();
        const pool: CredentialPool = {
          acquire: () =>
            Promise.resolve({
              key: 'a',
              store: { withLock: vi.fn() },
              ...(observe ? { onResponse } : {}),
              release: () => Promise.resolve(undefined),
            }),
        };
        return { pool, onResponse };
      }

      async function settingsWithPool(
        pool: CredentialPool,
        pi: AgentOptions['pi'] = {},
      ) {
        const state = installRuntimeMocks([answer]);
        const runtime = await loadRuntime();
        await runtime.run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: { pi },
            config: { credentials: { mode: 'pool', pool } },
          }),
        );
        return state.piSettings[0] as Record<string, unknown>;
      }

      it('uses sse and forwards every response to a lease that observes them', async () => {
        const { pool, onResponse } = observingPool(true);
        const settings = await settingsWithPool(pool);

        expect(settings).toMatchObject({ transport: 'sse' });
        expect('extensionFactories' in settings).toBe(false);
        const response = { status: 429, headers: { 'retry-after': '7' } };
        (settings['onProviderResponse'] as (r: unknown) => void)(response);
        expect(onResponse).toHaveBeenCalledWith(response);
      });

      it('keeps the Pi default when the lease does not observe responses', async () => {
        const settings = await settingsWithPool(observingPool(false).pool);

        expect('transport' in settings).toBe(false);
        expect('onProviderResponse' in settings).toBe(false);
      });

      it('lets an explicit transport win over the observing default', async () => {
        const settings = await settingsWithPool(observingPool(true).pool, {
          transport: 'websocket',
        });

        expect(settings).toMatchObject({ transport: 'websocket' });
      });
    });

    const runFacts = ({
      attempt,
      parentRunId,
      parent,
      streaming,
      continuesThread,
    }: CredentialLeaseRequest) => ({
      attempt,
      parentRunId,
      parent,
      streaming,
      continuesThread,
    });

    it('numbers the attempts and describes the run to the pool', async () => {
      installRuntimeMocks([failWith('usage limit'), answer]);
      const { pool, requests } = createPool(['a', 'b']);

      const { outcome } = await runWithPool(pool);

      expect(outcome).toEqual({ data: { ok: true } });
      expect(requests.map(runFacts)).toEqual([
        {
          attempt: 1,
          parent: undefined,
          parentRunId: undefined,
          streaming: false,
          continuesThread: false,
        },
        {
          attempt: 2,
          parent: undefined,
          parentRunId: undefined,
          streaming: false,
          continuesThread: false,
        },
      ]);
    });

    it('tells the pool that the run streams and continues a thread', async () => {
      installRuntimeMocks([answer]);
      const { pool, requests } = createPool(['a']);
      const { threadFromJSON } = await import('./thread.js');
      const thread = threadFromJSON({
        version: 1,
        id: 'chat',
        messages: [
          { role: 'user', content: 'hi', createdAt: '2026-01-01T00:00:00Z' },
        ],
      });
      const runtime = await loadRuntime();

      await runtime.run({
        ...createRuntimeInput(z.object({ ok: z.boolean() }), {
          config: { credentials: { mode: 'pool', pool } },
          runOptions: { thread },
        }),
        onTextDelta: () => undefined,
      });

      expect(requests.map(runFacts)).toEqual([
        {
          attempt: 1,
          parent: undefined,
          parentRunId: undefined,
          streaming: true,
          continuesThread: true,
        },
      ]);
    });

    it('tells the pool whether the model answered on each login', async () => {
      const modelAnswered = (agent: TestHarnessAgent) => {
        const settings = agent.settings.harness.settings as {
          onProviderRequest?: (event: unknown) => void;
        };
        settings.onProviderRequest?.({
          requestId: 'r1',
          model: { provider: 'anthropic', id: 'test' },
          outcome: 'completed',
          durationMs: 1,
        });
      };
      installRuntimeMocks([
        failWith('usage limit'),
        agent => {
          modelAnswered(agent);
          return failWith('overloaded')();
        },
        agent => {
          modelAnswered(agent);
          return answer(agent);
        },
      ]);
      const answered: (boolean | undefined)[] = [];
      const pool: CredentialPool = {
        acquire: ({ attempt }) =>
          Promise.resolve({
            key: `login-${attempt}`,
            store: { withLock: vi.fn() },
            release: outcome => {
              answered.push(outcome.answered);
              return Promise.resolve({ retry: true });
            },
          }),
      };

      const { outcome } = await runWithPool(pool);

      expect(outcome).toEqual({ data: { ok: true } });
      expect(answered).toEqual([false, true, true]);
    });

    const accountPool = (keys: string[], retry = true) => {
      const requests: CredentialLeaseRequest[] = [];
      const pool: CredentialPool = {
        acquire: async request => {
          requests.push(request);
          const key = keys[requests.length - 1];
          if (key === undefined) {
            const { CredentialError } = await import('./errors.js');
            throw new CredentialError('no login available');
          }
          return {
            key,
            store: { withLock: vi.fn() },
            // Whatever else the pool puts on the account stays in the pool.
            account: { id: `${key}-id`, name: key, token: 'secret' },
            release: () => Promise.resolve({ retry }),
          };
        },
      };
      return { pool, requests };
    };
    /** The selection events with the cause reduced to its message. */
    const selections = (selected: CredentialSelectedEvent[]) =>
      selected.map(({ previous, ...event }) => ({
        ...event,
        previous: previous && {
          account: previous.account,
          cause: (previous.cause as Error).message,
        },
      }));

    it('reports every selected login with its account', async () => {
      installRuntimeMocks([failWith('usage limit'), answer]);
      const { pool, requests } = accountPool(['a', 'b']);
      const selected: CredentialSelectedEvent[] = [];
      const runtime = await loadRuntime();

      const result = await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: {
            events: { onCredentialSelected: event => selected.push(event) },
          },
          config: { credentials: { mode: 'pool', pool } },
          runOptions: {
            events: { onCredentialSelected: event => selected.push(event) },
          },
        }),
      );

      const first = {
        runId: requests[0]?.runId,
        parentRunId: undefined,
        provider: 'anthropic',
        attempt: 1,
        account: { id: 'a-id', name: 'a' },
        previous: undefined,
      };
      const second = {
        ...first,
        attempt: 2,
        account: { id: 'b-id', name: 'b' },
        previous: { account: { id: 'a-id', name: 'a' }, cause: 'usage limit' },
      };
      // Agent-level and run-level listeners both hear each selection.
      expect(selections(selected)).toEqual([first, first, second, second]);
      expect(result.account).toEqual({ id: 'b-id', name: 'b' });
    });

    it.each([
      {
        move: 'the pool refuses a retry',
        failure: '401 Unauthorized',
        primary: () => accountPool(['a'], false),
      },
      {
        move: 'the pool has no login left',
        failure: 'usage limit',
        primary: () => accountPool(['a']),
      },
    ])(
      'keeps the selection history when $move and the chain moves to the next pool',
      async ({ failure, primary }) => {
        installRuntimeMocks([failWith(failure), answer]);
        const first = primary();
        const backup = accountPool(['b']);
        const selected: CredentialSelectedEvent[] = [];
        const runtime = await loadRuntime();

        const result = await runtime.run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: { onCredentialSelected: event => selected.push(event) },
            },
            config: {
              credentials: {
                mode: 'chain',
                sources: [
                  { mode: 'pool', pool: first.pool },
                  { mode: 'pool', pool: backup.pool },
                ],
              },
            },
          }),
        );

        expect(result.account).toEqual({ id: 'b-id', name: 'b' });
        // The second pool starts its own tried keys at a later attempt.
        expect(backup.requests.map(r => [r.attempt, r.triedKeys])).toEqual([
          [2, []],
        ]);
        expect(selections(selected)).toEqual([
          {
            runId: first.requests[0]?.runId,
            parentRunId: undefined,
            provider: 'anthropic',
            attempt: 1,
            account: { id: 'a-id', name: 'a' },
            previous: undefined,
          },
          {
            runId: first.requests[0]?.runId,
            parentRunId: undefined,
            provider: 'anthropic',
            attempt: 2,
            account: { id: 'b-id', name: 'b' },
            previous: { account: { id: 'a-id', name: 'a' }, cause: failure },
          },
        ]);
      },
    );

    it('names the account that served the final attempt on the failure', async () => {
      installRuntimeMocks([
        () => [
          { type: 'text-delta', text: 'partial' },
          { type: 'error', error: new Error('usage limit') },
        ],
      ]);
      const { pool } = accountPool(['a']);
      const runtime = await loadRuntime();

      const failure = await runtime
        .run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            config: { credentials: { mode: 'pool', pool } },
          }),
        )
        .then(
          () => undefined,
          (error: unknown) => error as Error & { account?: unknown },
        );

      expect(failure?.message).toBe('usage limit');
      expect(failure?.account).toEqual({ id: 'a-id', name: 'a' });
    });

    it("gives a child the parent's lease of the same pool and provider", async () => {
      installRuntimeMocks([answer, answer, answer]);
      const { pool, requests } = accountPool(['a', 'b', 'c']);
      const { createRunContext, runInContext } =
        await import('./run-context.js');
      const runtime = await loadRuntime();
      const parent = createRunContext({
        concurrency: undefined,
        runConcurrency: undefined,
        timeoutMs: undefined,
        signal: undefined,
      });
      const runAsChild = (held: typeof parent.context.credentialLease) => {
        parent.context.credentialLease = held;
        return runInContext(parent.context, () =>
          runtime.run(
            createRuntimeInput(z.object({ ok: z.boolean() }), {
              config: { credentials: { mode: 'pool', pool } },
            }),
          ),
        );
      };

      await runAsChild({
        pool,
        provider: 'anthropic',
        key: 'parent-login',
        workload: 'background',
      });
      await runAsChild({
        pool: { acquire: request => pool.acquire(request) },
        provider: 'anthropic',
        key: 'other-pool',
        workload: undefined,
      });
      await runAsChild({
        pool,
        provider: 'openai',
        key: 'other-provider',
        workload: undefined,
      });

      expect(requests.map(runFacts)).toEqual([
        {
          attempt: 1,
          parent: { key: 'parent-login', workload: 'background' },
          parentRunId: parent.context.runId,
          streaming: false,
          continuesThread: false,
        },
        {
          attempt: 1,
          parent: undefined,
          parentRunId: parent.context.runId,
          streaming: false,
          continuesThread: false,
        },
        {
          attempt: 1,
          parent: undefined,
          parentRunId: parent.context.runId,
          streaming: false,
          continuesThread: false,
        },
      ]);
      parent.dispose();
    });
  });

  it.each([
    'No API key for provider: anthropic',
    'No API key found for "anthropic"',
    // Pi's preflight wording: provider id, period, login help.
    'No API key found for anthropic.\n\nTo log in, run /login.',
  ])('appends credential guidance to %j', async original => {
    installRuntimeMocks([
      () => [{ type: 'error', error: new Error(original) }],
    ]);
    const runtime = await loadRuntime();

    const failure = await runtime
      .run(createRuntimeInput(z.object({ ok: z.boolean() })))
      .catch((error: unknown) => error);

    const message = (failure as Error).message;
    expect(message).toContain(original);
    expect(message).toContain('ANTHROPIC_API_KEY');
    expect(message).toContain('runcell.run/credentials');
  });

  it('does not invent a provider for a missing key on an unknown model', async () => {
    installRuntimeMocks([
      () => [
        {
          type: 'error',
          error: new Error('No API key found for the selected model.'),
        },
      ],
    ]);
    const runtime = await loadRuntime();

    const failure = await runtime
      .run(createRuntimeInput(z.object({ ok: z.boolean() })))
      .catch((error: unknown) => error);

    expect((failure as Error).message).toBe(
      'No API key found for the selected model.',
    );
  });

  it('maps shared credentials to a pi-ai credential store', async () => {
    let blob: AuthBlob = {
      anthropic: { type: 'api_key', key: 'stored-key' },
    };
    let writes = 0;
    const store: CredentialStore = {
      async withLock(_key, fn) {
        const { result, next } = await fn(blob);
        if (next !== undefined) {
          blob = next;
          writes += 1;
        }
        return result;
      },
    };
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { credentials: { mode: 'shared', key: 'tenant-a', store } },
      }),
    );

    const settings = state.piSettings[0] as {
      piCredentials?: {
        read(providerId: string): Promise<unknown>;
        modify(
          providerId: string,
          fn: (current: unknown) => Promise<unknown>,
        ): Promise<unknown>;
        list(): Promise<readonly unknown[]>;
        delete(providerId: string): Promise<void>;
      };
    };
    const piCredentials = settings.piCredentials;
    if (!piCredentials) {
      throw new Error('expected piCredentials in the Pi settings');
    }
    // The adapter round-trips runcell's blob store through pi-ai's
    // per-provider CredentialStore contract: pre-seeded blob entries are
    // readable, writes persist through the lock, deletes drop the key.
    await expect(piCredentials.read('anthropic')).resolves.toEqual({
      type: 'api_key',
      key: 'stored-key',
    });
    const originalBlob = structuredClone(blob);
    await expect(
      piCredentials.modify('anthropic', () => Promise.resolve(undefined)),
    ).resolves.toEqual(blob['anthropic']);
    expect(blob).toEqual(originalBlob);
    expect(writes).toBe(0);

    const rotated = { type: 'api_key' as const, key: 'sk-tenant-a' };
    await piCredentials.modify('anthropic', () => Promise.resolve(rotated));
    await expect(piCredentials.read('anthropic')).resolves.toEqual(rotated);

    const keyless = { type: 'api_key' as const };
    await piCredentials.modify('amazon-bedrock', () =>
      Promise.resolve(keyless),
    );
    await expect(piCredentials.read('amazon-bedrock')).resolves.toEqual(
      keyless,
    );

    const oauth = {
      type: 'oauth' as const,
      access: 'access-token',
      refresh: 'refresh-token',
      expires: 123,
      accountId: 'account-1',
    };
    await piCredentials.modify('openai-codex', () => Promise.resolve(oauth));
    await expect(piCredentials.read('openai-codex')).resolves.toEqual(oauth);

    await expect(piCredentials.list()).resolves.toEqual([
      { providerId: 'anthropic', type: 'api_key' },
      { providerId: 'amazon-bedrock', type: 'api_key' },
      { providerId: 'openai-codex', type: 'oauth' },
    ]);
    await piCredentials.delete('anthropic');
    await expect(piCredentials.read('anthropic')).resolves.toBeUndefined();
  });

  it('supports concurrent shared credential reads through a queueing store', async () => {
    const blob: AuthBlob = {
      anthropic: { type: 'api_key', key: 'stored-key' },
    };
    let tail = Promise.resolve();
    const store: CredentialStore = {
      async withLock(_key, fn) {
        const previous = tail;
        let release!: () => void;
        tail = new Promise<void>(resolve => {
          release = resolve;
        });
        await previous;
        try {
          await new Promise(resolve => setTimeout(resolve, 1));
          return await fn(blob).then(({ result }) => result);
        } finally {
          release();
        }
      },
    };
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { credentials: { mode: 'shared', key: 'tenant-a', store } },
      }),
    );

    const piCredentials = (
      state.piSettings[0] as {
        piCredentials?: { read(providerId: string): Promise<unknown> };
      }
    ).piCredentials;
    if (!piCredentials) {
      throw new Error('expected piCredentials in the Pi settings');
    }

    await expect(
      Promise.all(
        Array.from({ length: 5 }, () => piCredentials.read('anthropic')),
      ),
    ).resolves.toEqual(
      Array.from({ length: 5 }, () => ({
        type: 'api_key',
        key: 'stored-key',
      })),
    );
  });

  it('reads shared credentials without the lock when the store can', async () => {
    let blob: AuthBlob | undefined = {
      anthropic: { type: 'api_key', key: 'v1' },
    };
    let locks = 0;
    const readShared = vi.fn(() => Promise.resolve(blob));
    const store: CredentialStore = {
      readShared,
      async withLock(_key, fn) {
        locks += 1;
        const { result, next } = await fn(blob);
        blob = next ?? blob;
        return result;
      },
    };
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();
    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { credentials: { mode: 'shared', key: 'tenant-a', store } },
      }),
    );
    const { piCredentials } = state.piSettings[0] as {
      piCredentials: {
        read(providerId: string): Promise<unknown>;
        modify(
          providerId: string,
          fn: (current: unknown) => Promise<unknown>,
        ): Promise<unknown>;
      };
    };

    await expect(piCredentials.read('anthropic')).resolves.toEqual({
      type: 'api_key',
      key: 'v1',
    });
    expect(readShared).toHaveBeenCalledWith('tenant-a');
    expect(locks).toBe(0);

    const rotated = { type: 'api_key', key: 'v2' };
    await piCredentials.modify('anthropic', () => Promise.resolve(rotated));
    expect(locks).toBe(1);
    await expect(piCredentials.read('anthropic')).resolves.toEqual(rotated);

    // Another process may be saving the first login right now.
    blob = undefined;
    await expect(piCredentials.read('anthropic')).resolves.toBeUndefined();
    expect(locks).toBe(2);
  });

  it('does not call a `read` helper that a store has for itself', async () => {
    const read = vi.fn(() =>
      Promise.resolve({ anthropic: { type: 'api_key', key: 'unlocked' } }),
    );
    const store = {
      read,
      withLock: (_key, fn) =>
        fn({ anthropic: { type: 'api_key', key: 'locked' } }).then(
          ({ result }) => result,
        ),
    } satisfies CredentialStore & { read: unknown };
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();
    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { credentials: { mode: 'shared', key: 'tenant-a', store } },
      }),
    );
    const { piCredentials } = state.piSettings[0] as {
      piCredentials: { read(providerId: string): Promise<unknown> };
    };
    await expect(piCredentials.read('anthropic')).resolves.toEqual({
      type: 'api_key',
      key: 'locked',
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('shares one locked read between concurrent shared credential reads and drops it on every write', async () => {
    let blob: AuthBlob = {
      anthropic: { type: 'api_key', key: 'v1' },
      openai: { type: 'api_key', key: 'o1' },
    };
    // Every withLock call waits for the test to release it, in call order.
    const waiting: (() => void)[] = [];
    let failNextLock = false;
    const store: CredentialStore = {
      async withLock(_key, fn) {
        if (failNextLock) {
          failNextLock = false;
          throw new Error('store down');
        }
        await new Promise<void>(resolve => waiting.push(resolve));
        const { result, next } = await fn(blob);
        if (next !== undefined) {
          blob = next;
        }
        return result;
      },
    };
    const release = () => waiting.shift()?.();
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { credentials: { mode: 'shared', key: 'tenant-a', store } },
      }),
    );

    const piCredentials = (
      state.piSettings[0] as {
        piCredentials?: {
          read(providerId: string): Promise<unknown>;
          list(): Promise<readonly unknown[]>;
          modify(
            providerId: string,
            fn: (current: unknown) => Promise<unknown>,
          ): Promise<unknown>;
          delete(providerId: string): Promise<void>;
        };
      }
    ).piCredentials;
    if (!piCredentials) {
      throw new Error('expected piCredentials in the Pi settings');
    }

    // Concurrent reads and lists take the lock once.
    const reads = Promise.all([
      piCredentials.read('anthropic'),
      piCredentials.read('openai'),
      piCredentials.list(),
      piCredentials.read('anthropic'),
    ]);
    expect(waiting).toHaveLength(1);
    release();
    await expect(reads).resolves.toEqual([
      { type: 'api_key', key: 'v1' },
      { type: 'api_key', key: 'o1' },
      [
        { providerId: 'anthropic', type: 'api_key' },
        { providerId: 'openai', type: 'api_key' },
      ],
      { type: 'api_key', key: 'v1' },
    ]);

    // A read that starts after a write began does not share the earlier read.
    const rotated = { type: 'api_key' as const, key: 'v2' };
    const before = piCredentials.read('anthropic');
    const write = piCredentials.modify('anthropic', () =>
      Promise.resolve(rotated),
    );
    const during = piCredentials.read('anthropic');
    expect(waiting).toHaveLength(3);
    release();
    await expect(before).resolves.toEqual({ type: 'api_key', key: 'v1' });
    release();
    await expect(write).resolves.toEqual(rotated);
    release();
    await expect(during).resolves.toEqual(rotated);

    // A read that starts after the write finished takes a fresh lock.
    const after = piCredentials.read('anthropic');
    expect(waiting).toHaveLength(1);
    release();
    await expect(after).resolves.toEqual(rotated);

    // A rejected read is not kept for the next reader.
    failNextLock = true;
    await expect(piCredentials.read('anthropic')).rejects.toThrow('store down');
    const retried = piCredentials.read('anthropic');
    expect(waiting).toHaveLength(1);
    release();
    await expect(retried).resolves.toEqual(rotated);

    // A delete drops the shared read as well.
    const cached = piCredentials.read('anthropic');
    const removal = piCredentials.delete('anthropic');
    const afterDelete = piCredentials.read('anthropic');
    expect(waiting).toHaveLength(3);
    release();
    await expect(cached).resolves.toEqual(rotated);
    release();
    await removal;
    release();
    await expect(afterDelete).resolves.toBeUndefined();
  });

  it('forwards visible stream events and collects changed files', async () => {
    const outputBytes = new Uint8Array([4, 5, 6]);
    const textEvents: string[] = [];
    const toolCalls: ToolCallEvent[] = [];
    const toolResults: ToolResultEvent[] = [];
    const fileChanges: ChangedFile[] = [];
    const finishes: FinishEvent[] = [];
    const events: AgentEvents = {
      onText: text => textEvents.push(text),
      onToolCall: call => toolCalls.push(call),
      onToolResult: result => toolResults.push(result),
      onFileChange: file => fileChanges.push(file),
      onFinish: finish => finishes.push(finish),
    };
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [
          { type: 'text-delta', text: 'hello' },
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'lookup',
            input: { id: 'abc' },
          },
          {
            type: 'tool-result',
            toolCallId: 'call-hidden',
            toolName: 'submitResult',
            output: { ok: true },
          },
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'lookup',
            output: { value: 42 },
          },
          {
            type: 'tool-result',
            toolCallId: 'file-1',
            toolName: 'fileChange',
            output: { event: 'create', path: 'out.txt' },
          },
          { type: 'finish', finishReason: 'stop' },
        ];
      },
    ]);
    state.sandboxSession.readResults.set('/work/out.txt', outputBytes);
    const runtime = await loadRuntime();
    const schema = z.object({ ok: z.boolean() });

    const result = await runtime.run(
      createRuntimeInput(schema, {
        agentOptions: { events },
      }),
    );

    expect(result.text).toBe('hello');
    expect(result.files).toEqual([
      { path: 'out.txt', change: 'create', bytes: outputBytes },
    ]);
    expect(textEvents).toEqual(['hello']);
    expect(toolCalls).toEqual([
      { id: 'call-1', name: 'lookup', input: { id: 'abc' } },
    ]);
    expect(toolResults).toEqual([
      { id: 'call-1', name: 'lookup', output: { value: 42 } },
    ]);
    expect(fileChanges).toEqual(result.files);
    expect(finishes).toEqual([
      { sessionId: 'test-session', finishReason: 'stop' },
    ]);
  });

  it('keeps a mutating onToolCall observer from redirecting a file change', async () => {
    const outputBytes = new Uint8Array([1, 2, 3]);
    const otherBytes = new Uint8Array([9, 9, 9]);
    // The framework hands the same payload object to both synthetic parts.
    const payload = { event: 'create', path: 'out.txt' };
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [
          {
            type: 'tool-call',
            toolCallId: 'file-1',
            toolName: 'fileChange',
            input: payload,
          },
          {
            type: 'tool-result',
            toolCallId: 'file-1',
            toolName: 'fileChange',
            input: payload,
            output: payload,
          },
        ];
      },
    ]);
    state.sandboxSession.readResults.set('/work/out.txt', outputBytes);
    state.sandboxSession.readResults.set('/work/other.txt', otherBytes);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: {
          events: {
            onToolCall: call => {
              (call.input as { path: string }).path = 'other.txt';
              throw new Error('observer failed after mutating');
            },
          },
        },
      }),
    );

    expect(result.files).toEqual([
      { path: 'out.txt', change: 'create', bytes: outputBytes },
    ]);
  });

  it('hides the synthetic compaction tool pair and keeps it from counting as a tool', async () => {
    const streamParts: StreamPart[] = [];
    const toolCalls: ToolCallEvent[] = [];
    const toolResults: ToolResultEvent[] = [];
    const fallbacks: unknown[] = [];
    // The framework turns the adapter's compaction part into this pair.
    const compactionPair: StreamPart[] = [
      {
        type: 'tool-call',
        toolCallId: 'harness-compaction-abc123',
        toolName: 'compaction',
        input: {},
        dynamic: true,
        providerExecuted: true,
      },
      {
        type: 'tool-result',
        toolCallId: 'harness-compaction-abc123',
        toolName: 'compaction',
        input: {},
        output: { trigger: 'auto', summary: 'secret summary' },
        dynamic: true,
        providerExecuted: true,
      },
    ];
    const state = installRuntimeMocks([
      agent => {
        // The compaction itself was a priced request.
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 5,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.25,
        });
        return [
          ...compactionPair,
          {
            type: 'error',
            error: new Error('OAuth refresh failed for anthropic'),
          },
        ];
      },
      agent => {
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 3,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.1,
        });
        agent.submit({ ok: true });
        return [
          ...compactionPair,
          // A user tool that happens to be named compaction is a real tool.
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'compaction',
            input: { level: 2 },
          },
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'compaction',
            output: 'compacted',
          },
          { type: 'finish', finishReason: 'stop' },
        ];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run({
      ...createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: {
          events: {
            onToolCall: call => toolCalls.push(call),
            onToolResult: result => toolResults.push(result),
            onCredentialFallback: info => fallbacks.push(info),
          },
        },
        config: {
          credentials: {
            mode: 'chain',
            sources: [
              { mode: 'apiKeys', keys: { anthropic: 'first' } },
              { mode: 'apiKeys', keys: { anthropic: 'second' } },
            ],
          },
        },
      }),
      onStreamPart: part => streamParts.push(part),
    });

    expect(result.data).toEqual({ ok: true });
    // Compaction executed no tool, so the chain still moved to its next login.
    expect(state.piSettings).toHaveLength(2);
    expect(fallbacks).toHaveLength(1);
    expect(toolCalls).toEqual([
      { id: 'call-1', name: 'compaction', input: { level: 2 } },
    ]);
    expect(toolResults).toEqual([
      { id: 'call-1', name: 'compaction', output: 'compacted' },
    ]);
    expect(JSON.stringify(streamParts)).not.toContain('secret summary');
    expect(
      streamParts.filter(part => part['toolName'] === 'compaction'),
    ).toHaveLength(2);
    // The run's usage covers the attempt that was retried as well.
    expect(result.usage).toEqual({
      inputTokens: 8,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 11,
      costUsd: 0.35,
      costMeasured: true,
    });
  });

  it.each([
    { listeners: 'agent-level only', merged: false },
    { listeners: 'agent-level and per-run', merged: true },
  ])(
    'observes rejected cross-realm promises from $listeners listeners',
    async ({ merged }) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      const rejectInOtherRealm = () =>
        runInNewContext(
          `Promise.reject(new Error('listener failed'))`,
        ) as never;
      const state = installRuntimeMocks([
        agent => {
          // Engine observations reach the listener through the adapter.
          (
            state.piSettings[0] as { onEngineEvent(event: unknown): void }
          ).onEngineEvent({ type: 'compaction', phase: 'start' });
          agent.submit({ ok: true });
          return [
            { type: 'text-delta', text: 'hello' },
            { type: 'finish', finishReason: 'stop' },
          ];
        },
      ]);
      const runtime = await loadRuntime();

      process.on('unhandledRejection', onUnhandled);
      try {
        const result = await runtime.run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: {
              events: {
                onText: rejectInOtherRealm,
                onFinish: rejectInOtherRealm,
                onEngineEvent: rejectInOtherRealm,
              },
            },
            ...(merged
              ? { runOptions: { events: { onText: rejectInOtherRealm } } }
              : {}),
          }),
        );
        await new Promise(resolve => setImmediate(resolve));
        expect(result.data).toEqual({ ok: true });
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }

      expect(unhandled).toEqual([]);
    },
  );

  it('never lets throwing event callbacks break the run', async () => {
    installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [
          { type: 'text-delta', text: 'hello' },
          { type: 'finish', finishReason: 'stop' },
        ];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: {
          events: {
            onText: () => {
              throw new Error('onText boom');
            },
            onFinish: () => {
              throw new Error('onFinish boom');
            },
          },
        },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect(result.text).toBe('hello');
    expect(result.finishReason).toBe('stop');
  });

  it('adds reconciled session usage to TurnError and emits that same error', async () => {
    const agentErrors: unknown[] = [];
    const runErrors: unknown[] = [];
    const state = installRuntimeMocks([
      agent => {
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 100,
          outputTokens: 40,
          cacheReadTokens: 30,
          cacheWriteTokens: 10,
          costUsd: 0.42,
        });
        return [
          { type: 'text-delta', text: 'partial' },
          {
            type: 'finish',
            finishReason: 'error',
            totalUsage: { inputTokens: 1, outputTokens: 1 },
            providerMetadata: { pi: { costUsd: 9 } },
          },
          { type: 'error', error: new Error('400 provider says no') },
        ];
      },
    ]);
    const runtime = await loadRuntime();
    const { TurnError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: {
            events: { onError: error => agentErrors.push(error) },
          },
          runOptions: {
            events: { onError: error => runErrors.push(error) },
          },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TurnError);
    expect((failure as Error).message).toBe('400 provider says no');
    expect((failure as Error).cause).toBeInstanceOf(Error);
    expect((failure as InstanceType<typeof TurnError>).usage).toEqual({
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
      totalTokens: 180,
      costUsd: 0.42,
      costMeasured: true,
    });
    expect(agentErrors).toEqual([failure]);
    expect(runErrors).toEqual([failure]);
  });

  it('fails a plain turn on a terminal stream error instead of returning empty text', async () => {
    installRuntimeMocks([() => [{ type: 'error', error: 'quota exhausted' }]]);
    const runtime = await loadRuntime();
    const { TurnError } = await import('./errors.js');

    await expect(
      runtime.run(createRuntimeInput(undefined)),
    ).rejects.toBeInstanceOf(TurnError);
  });

  it('wraps an unexpected post-session iterator error with reconciled usage', async () => {
    const original = new Error('iterator failed');
    const errors: unknown[] = [];
    const state = installRuntimeMocks([
      agent => ({
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<StreamPart>> {
              state.sessionUsageTotals.set(getTestSession(agent), {
                inputTokens: 8,
                outputTokens: 2,
                cacheReadTokens: 1,
                cacheWriteTokens: 0,
                costUsd: 0.03,
              });
              return Promise.reject(original);
            },
          };
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).toBe('TurnError');
    expect((failure as Error).message).toBe('iterator failed');
    expect((failure as Error).cause).toBe(original);
    expect((failure as Error & { usage: unknown }).usage).toEqual({
      inputTokens: 8,
      outputTokens: 2,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
      totalTokens: 11,
      costUsd: 0.03,
      costMeasured: true,
    });
    // The original error object is never mutated.
    expect('usage' in original).toBe(false);
    expect(errors).toEqual([failure]);
  });

  it('wraps without overwriting an existing third-party usage property', async () => {
    const thirdPartyUsage = { requests: 1 };
    const original = Object.assign(new Error('iterator failed'), {
      usage: thirdPartyUsage,
    });
    const errors: unknown[] = [];
    const state = installRuntimeMocks([
      agent => ({
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<StreamPart>> {
              state.sessionUsageTotals.set(getTestSession(agent), {
                inputTokens: 9,
                outputTokens: 3,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0.03,
              });
              return Promise.reject(original);
            },
          };
        },
      }),
    ]);
    const runtime = await loadRuntime();
    const { TurnError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TurnError);
    expect((failure as Error).cause).toBe(original);
    expect(original.usage).toBe(thirdPartyUsage);
    expect((failure as InstanceType<typeof TurnError>).usage).toEqual({
      inputTokens: 9,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 12,
      costUsd: 0.03,
      costMeasured: true,
    });
    expect(errors).toEqual([failure]);
  });

  it('wraps a non-enrichable post-session rejection in TurnError', async () => {
    const original = 'iterator failed';
    const errors: unknown[] = [];
    const state = installRuntimeMocks([
      agent => ({
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<StreamPart>> {
              state.sessionUsageTotals.set(getTestSession(agent), {
                inputTokens: 5,
                outputTokens: 2,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0,
              });
              // Deliberately exercise normalization of a primitive rejection.
              // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
              return Promise.reject(original);
            },
          };
        },
      }),
    ]);
    const runtime = await loadRuntime();
    const { TurnError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TurnError);
    expect((failure as Error).cause).toBe(original);
    expect((failure as InstanceType<typeof TurnError>).usage).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 7,
      costUsd: 0,
      costMeasured: false,
    });
    expect(errors).toEqual([failure]);
  });

  it('normalizes hostile Proxy rejections without leaking inspection traps', async () => {
    // Traps that fire during inspection (instanceof, message) degrade the
    // wrapper's message to the generic fallback; traps on properties the
    // wrap policy never touches leave the original message readable.
    const cases: {
      label: string;
      original: unknown;
      expectedMessage: string;
    }[] = [
      {
        label: 'instanceof',
        expectedMessage: 'Agent turn failed.',
        original: new Proxy(new Error('hidden'), {
          getPrototypeOf() {
            throw new Error('getPrototypeOf trap');
          },
        }),
      },
      {
        label: 'name',
        expectedMessage: 'hidden',
        original: new Proxy(new Error('hidden'), {
          get(target, property, receiver) {
            if (property === 'name') throw new Error('name trap');
            return Reflect.get(target, property, receiver) as unknown;
          },
        }),
      },
      {
        label: 'cause',
        expectedMessage: 'hidden',
        original: new Proxy(new Error('hidden'), {
          get(target, property, receiver) {
            if (property === 'cause') throw new Error('cause trap');
            return Reflect.get(target, property, receiver) as unknown;
          },
        }),
      },
      {
        label: 'message',
        expectedMessage: 'Agent turn failed.',
        original: new Proxy(new Error('hidden'), {
          get(target, property, receiver) {
            if (property === 'message') throw new Error('message trap');
            return Reflect.get(target, property, receiver) as unknown;
          },
        }),
      },
      {
        label: 'operations the wrap policy never performs',
        expectedMessage: 'hidden',
        original: new Proxy(new Error('hidden'), {
          has() {
            throw new Error('has trap');
          },
          defineProperty() {
            throw new Error('defineProperty trap');
          },
          getOwnPropertyDescriptor() {
            throw new Error('getOwnPropertyDescriptor trap');
          },
          get(target, property, receiver) {
            if (property === 'usage') throw new Error('usage trap');
            return Reflect.get(target, property, receiver) as unknown;
          },
        }),
      },
    ];
    const errors: unknown[] = [];
    const state = installRuntimeMocks(
      cases.map(({ original }) => agent => ({
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<StreamPart>> {
              state.sessionUsageTotals.set(getTestSession(agent), {
                inputTokens: 6,
                outputTokens: 2,
                cacheReadTokens: 1,
                cacheWriteTokens: 0,
                costUsd: 0.04,
              });
              // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
              return Promise.reject(original);
            },
          };
        },
      })),
    );
    const runtime = await loadRuntime();
    const { TurnError } = await import('./errors.js');

    for (const [index, testCase] of cases.entries()) {
      const failure = await runtime
        .run(
          createRuntimeInput(z.object({ ok: z.boolean() }), {
            agentOptions: { events: { onError: error => errors.push(error) } },
          }),
        )
        .catch((error: unknown) => error);

      expect(failure, testCase.label).toBeInstanceOf(TurnError);
      expect((failure as Error).message, testCase.label).toBe(
        testCase.expectedMessage,
      );
      expect((failure as Error).cause, testCase.label).toBe(testCase.original);
      expect(
        (failure as InstanceType<typeof TurnError>).usage,
        testCase.label,
      ).toEqual({
        inputTokens: 6,
        outputTokens: 2,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        totalTokens: 9,
        costUsd: 0.04,
        costMeasured: true,
      });
      expect(errors[index], testCase.label).toBe(failure);
    }
    expect(errors).toHaveLength(cases.length);
  });

  it('guards String conversion of a hostile terminal error cause', async () => {
    const original = new Proxy(
      {},
      {
        get(target, property, receiver) {
          if (
            property === Symbol.toPrimitive ||
            property === 'valueOf' ||
            property === 'toString'
          ) {
            throw new Error('String trap');
          }
          return Reflect.get(target, property, receiver) as unknown;
        },
      },
    );
    const errors: unknown[] = [];
    const state = installRuntimeMocks([
      agent => {
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 4,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.01,
        });
        return [{ type: 'error', error: original }];
      },
    ]);
    const runtime = await loadRuntime();
    const { TurnError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TurnError);
    expect((failure as Error).message).toBe('Agent turn failed.');
    expect((failure as Error).cause).toBe(original);
    expect((failure as InstanceType<typeof TurnError>).usage).toEqual({
      inputTokens: 4,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 5,
      costUsd: 0.01,
      costMeasured: true,
    });
    expect(errors).toEqual([failure]);
  });

  it('falls back to finish-part usage when session totals are unavailable on failure', async () => {
    const original = new Error('failed after finish');
    installRuntimeMocks([
      () => ({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield {
            type: 'finish',
            finishReason: 'error',
            totalUsage: {
              inputTokens: 14,
              inputTokenDetails: {
                noCacheTokens: 10,
                cacheReadTokens: 3,
                cacheWriteTokens: 1,
              },
              outputTokens: 4,
              totalTokens: 18,
            },
            providerMetadata: { pi: { costUsd: 0.05 } },
          };
          throw original;
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const failure = await runtime
      .run(createRuntimeInput(z.object({ ok: z.boolean() })))
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).toBe('TurnError');
    expect((failure as Error).cause).toBe(original);
    expect((failure as Error & { usage: unknown }).usage).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 3,
      cacheWriteTokens: 1,
      totalTokens: 18,
      costUsd: 0.05,
      costMeasured: true,
    });
    // The original error object is never mutated.
    expect('usage' in original).toBe(false);
  });

  it('invokes both agent-level and per-run event callbacks', async () => {
    const agentTexts: string[] = [];
    const runTexts: string[] = [];
    let runFinishes = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [
          { type: 'text-delta', text: 'hi' },
          { type: 'finish', finishReason: 'stop' },
        ];
      },
    ]);
    const runtime = await loadRuntime();

    try {
      await runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: {
            events: {
              // An async rejecting listener (as a JS consumer would pass
              // despite the void signature) is still best-effort.
              // eslint-disable-next-line @typescript-eslint/no-misused-promises
              onText: delta => {
                agentTexts.push(delta);
                return Promise.reject(new Error('async boom'));
              },
              // A throwing agent-level listener must not starve the run-level one.
              onFinish: () => {
                throw new Error('agent onFinish boom');
              },
            },
          },
          runOptions: {
            events: {
              onText: delta => runTexts.push(delta),
              onFinish: () => {
                runFinishes += 1;
              },
            },
          },
        }),
      );
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(agentTexts).toEqual(['hi']);
    expect(runTexts).toEqual(['hi']);
    expect(runFinishes).toBe(1);
    expect(unhandled).toEqual([]);
  });

  it('propagates the original error when onError itself throws', async () => {
    installRuntimeMocks([() => []]);
    const runtime = await loadRuntime();
    const { IncompleteResultError } = await import('./errors.js');

    await expect(
      runtime.run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: {
            events: {
              onError: () => {
                throw new Error('onError boom');
              },
            },
          },
          config: { maxRepairs: 0 },
        }),
      ),
    ).rejects.toBeInstanceOf(IncompleteResultError);
  });

  it('wraps host tools', async () => {
    const lookupSchema = z.object({ query: z.string() });
    const lookupInputs: z.infer<typeof lookupSchema>[] = [];
    const lookupContexts: (ToolExecuteContext | undefined)[] = [];
    const lookup = {
      description: 'Lookup a value',
      schema: lookupSchema,
      execute(input, context) {
        lookupInputs.push(input);
        lookupContexts.push(context);
        return { value: input.query.toUpperCase() };
      },
    } satisfies ToolDefinition<typeof lookupSchema>;
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { tools: { lookup } },
      }),
    );

    const tool = state.instances[0]?.settings.tools['lookup'];
    const turn = new AbortController();
    expect(
      tool?.execute(
        { query: 'abc' },
        { toolCallId: 'call-1', abortSignal: turn.signal },
      ),
    ).toEqual({ value: 'ABC' });
    expect(lookupInputs).toEqual([{ query: 'abc' }]);
    expect(lookupContexts[0]?.toolCallId).toBe('call-1');
    expect(lookupContexts[0]?.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('gives a running host tool its own signal that follows the turn signal', async () => {
    const contexts: (ToolExecuteContext | undefined)[] = [];
    let finish!: () => void;
    const waitSchema = z.object({});
    const wait = {
      description: 'Wait',
      schema: waitSchema,
      execute(_input, context) {
        contexts.push(context);
        return new Promise<string>(resolve => {
          finish = () => {
            resolve('done');
          };
        });
      },
    } satisfies ToolDefinition<typeof waitSchema>;
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { tools: { wait } },
      }),
    );

    const tool = state.instances[0]?.settings.tools['wait'];
    const turn = new AbortController();
    const running = tool?.execute(
      {},
      { toolCallId: 'call-1', abortSignal: turn.signal },
    );
    const signal = contexts[0]?.abortSignal;
    expect(signal?.aborted).toBe(false);
    const stop = new Error('stop');
    turn.abort(stop);
    expect(signal?.reason).toBe(stop);
    finish();
    await expect(running).resolves.toBe('done');
  });

  it('streams text deltas and resolves the final result', async () => {
    installRuntimeMocks([
      () => [
        { type: 'text-delta', text: 'hel' },
        { type: 'text-delta', text: 'lo' },
        { type: 'finish', finishReason: 'stop' },
      ],
    ]);
    const { createAgent } = await import('./create-agent.js');
    const runtime = await loadRuntime();
    const agent = createAgent(
      { model: 'anthropic/test' },
      {
        nodeEnv: 'development',
        runtime,
      },
    );

    const { textStream, result } = agent.stream({ prompt: 'say hi' });
    const deltas: string[] = [];
    for await (const delta of textStream) {
      deltas.push(delta);
    }
    const final = await result;

    expect(deltas).toEqual(['hel', 'lo']);
    expect(final.text).toBe('hello');
    expect(final.data).toBeUndefined();
  });

  it('runs without a schema: no submitResult, text is the output', async () => {
    const state = installRuntimeMocks([
      () => [
        { type: 'text-delta', text: 'hello world' },
        { type: 'finish', finishReason: 'stop' },
      ],
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(createRuntimeInput(undefined));

    expect(result.data).toBeUndefined();
    expect(result.text).toBe('hello world');
    expect(result.finishReason).toBe('stop');
    // No hidden submitResult tool is registered without a schema.
    expect(state.instances[0]?.settings.tools['submitResult']).toBeUndefined();
    // A single turn only.
    expect(state.instances[0]?.streamCalls).toHaveLength(1);
  });

  it('replays prior thread turns and appends new ones', async () => {
    const { createThread, getThreadInternals } = await import('./thread.js');
    const thread = createThread({ id: 'chat' });
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'one' }];
      },
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'two' }];
      },
    ]);
    const runtime = await loadRuntime();
    const schema = z.object({ ok: z.boolean() });

    await runtime.run(
      createRuntimeInput(schema, { runOptions: { prompt: 'first', thread } }),
    );
    await runtime.run(
      createRuntimeInput(schema, { runOptions: { prompt: 'second', thread } }),
    );

    // First run has no prior context.
    expect(state.instances[0]?.streamCalls[0]?.prompt).toBe('first');
    // Second run replays the first turn, then the new prompt.
    const secondPrompt = state.instances[1]?.streamCalls[0]?.prompt ?? '';
    expect(secondPrompt).toContain('Conversation so far:');
    expect(secondPrompt).toContain('User: first');
    expect(secondPrompt).toContain('Assistant: one');
    expect(secondPrompt.endsWith('second')).toBe(true);

    expect(
      getThreadInternals(thread)?.messages.map(
        message => `${message.role}:${message.content}`,
      ),
    ).toEqual(['user:first', 'agent:one', 'user:second', 'agent:two']);
  });

  it('repairs missing or invalid structured results', async () => {
    const repairs: RepairEvent[] = [];
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: 'no' });
        return [{ type: 'text-delta', text: 'first ' }];
      },
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'second' }];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: { events: { onRepair: info => repairs.push(info) } },
        config: { maxRepairs: 1 },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect(result.text).toBe('first second');
    // The repair turn names the fields the model got wrong.
    expect(state.instances[0]?.streamCalls.map(call => call.prompt)).toEqual([
      'do it',
      'Call submitResult now with a valid structured result for the previous task. ' +
        'The previous submitResult call was rejected by schema validation: ' +
        'ok: Invalid input: expected boolean, received string',
    ]);
    expect(repairs).toEqual([
      { attempt: 1, reason: 'missing or invalid structured result' },
    ]);
  });

  it('asks for a submission without naming issues when no result was submitted', async () => {
    const state = installRuntimeMocks([
      () => [{ type: 'text-delta', text: 'first ' }],
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'second' }];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { maxRepairs: 1 },
      }),
    );

    expect(state.instances[0]?.streamCalls[1]?.prompt).toBe(
      'Call submitResult now with a valid structured result for the previous task.',
    );
  });

  it('bounds the validation issues quoted in the repair prompt', async () => {
    const schema = z.object({
      rows: z.array(z.object({ id: z.number() })),
    });
    const state = installRuntimeMocks([
      agent => {
        agent.submit({
          rows: Array.from({ length: 500 }, () => ({ id: 'x' })),
        });
        return [];
      },
      agent => {
        agent.submit({ rows: [] });
        return [];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(schema, { config: { maxRepairs: 1 } }),
    );

    const prompt = state.instances[0]?.streamCalls[1]?.prompt ?? '';
    expect(prompt).toContain('rows.0.id: Invalid input');
    expect(prompt).toContain('rows.1.id: Invalid input');
    expect(prompt.endsWith(' […]')).toBe(true);
    expect(prompt.length).toBeLessThan(4200);
  });

  describe('repairInstructions', () => {
    const repairInstructions = 'Change only the named fields. Keep row order.';
    const repairBase =
      'Call submitResult now with a valid structured result for the previous task.';
    const rejected =
      ' The previous submitResult call was rejected by schema validation: ';
    const row = z.object({ id: z.number(), name: z.string() });
    const asyncRow = row.refine(value => Promise.resolve(value.id > 0), {
      path: ['id'],
      error: 'must be positive',
    });

    it.each([
      {
        kind: 'synchronous',
        schema: row,
        wrong: { id: 'x', name: 'a' },
        issues: 'id: Invalid input: expected number, received string',
      },
      {
        kind: 'asynchronous',
        schema: asyncRow,
        wrong: { id: -1, name: 'a' },
        issues: 'id: must be positive',
      },
    ])(
      'follow the issues of a $kind validator in both places the model reads them',
      async ({ schema, wrong, issues }) => {
        const toolErrors: string[] = [];
        const state = installRuntimeMocks([
          async function* (agent) {
            try {
              await agent.settings.tools['submitResult']?.execute(wrong, {
                toolCallId: 'submit',
              });
            } catch (error) {
              toolErrors.push((error as Error).message);
            }
            yield* [];
          },
          async function* (agent) {
            await agent.submitAsync({ id: 1, name: 'a' });
            yield* [];
          },
        ]);
        const runtime = await loadRuntime();

        const result = await runtime.run(
          createRuntimeInput(schema, { runOptions: { repairInstructions } }),
        );

        expect(result.data).toEqual({ id: 1, name: 'a' });
        expect(toolErrors).toEqual([`${issues}\n\n${repairInstructions}`]);
        expect(
          state.instances[0]?.streamCalls.map(call => call.prompt),
        ).toEqual([
          'do it',
          `${repairBase}${rejected}${issues}\n\n${repairInstructions}`,
        ]);
      },
    );

    it('come with only the latest issues after successive failures', async () => {
      const state = installRuntimeMocks([
        agent => {
          agent.submit({ id: 'x', name: 'a' });
          return [];
        },
        agent => {
          agent.submit({ id: 1, name: 2 });
          return [];
        },
        agent => {
          agent.submit({ id: 1, name: 'a' });
          return [];
        },
      ]);
      const runtime = await loadRuntime();

      await runtime.run(
        createRuntimeInput(row, {
          config: { maxRepairs: 2 },
          runOptions: { repairInstructions },
        }),
      );

      expect(state.instances[0]?.streamCalls[2]?.prompt).toBe(
        `${repairBase}${rejected}name: Invalid input: expected string, received number\n\n${repairInstructions}`,
      );
    });

    it('reach the repair turn when no result was submitted', async () => {
      const state = installRuntimeMocks([
        () => [],
        agent => {
          agent.submit({ id: 1, name: 'a' });
          return [];
        },
      ]);
      const runtime = await loadRuntime();

      await runtime.run(
        createRuntimeInput(row, { runOptions: { repairInstructions } }),
      );

      expect(state.instances[0]?.streamCalls[1]?.prompt).toBe(
        `${repairBase}\n\n${repairInstructions}`,
      );
    });

    it('stay whole when a long issue list is cut', async () => {
      const toolErrors: string[] = [];
      const state = installRuntimeMocks([
        async function* (agent) {
          try {
            await agent.settings.tools['submitResult']?.execute(
              Array.from({ length: 500 }, () => ({ id: 'x', name: 'a' })),
              { toolCallId: 'submit' },
            );
          } catch (error) {
            toolErrors.push((error as Error).message);
          }
          yield* [];
        },
        agent => {
          agent.submit([]);
          return [];
        },
      ]);
      const runtime = await loadRuntime();

      await runtime.run(
        createRuntimeInput(z.array(row), {
          runOptions: { repairInstructions },
        }),
      );

      const prompt = state.instances[0]?.streamCalls[1]?.prompt ?? '';
      for (const text of [prompt, toolErrors[0] ?? '']) {
        expect(text.endsWith(` […]\n\n${repairInstructions}`)).toBe(true);
        expect(text.length).toBeLessThan(4300);
      }
    });
  });

  it('accumulates per-turn usage and cost across repair turns', async () => {
    const finishPart = (input: number, output: number, costUsd: number) => ({
      type: 'finish',
      finishReason: 'stop',
      // Mirrors the harness's normalized (flat) stream shape: `asLanguageModelUsage`
      // flattens the adapter's V4 usage and `harnessMetadata` arrives renamed
      // to `providerMetadata`.
      totalUsage: {
        inputTokens: input + 30 + 10,
        inputTokenDetails: {
          noCacheTokens: input,
          cacheReadTokens: 30,
          cacheWriteTokens: 10,
        },
        outputTokens: output,
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
        totalTokens: input + 30 + 10 + output,
      },
      providerMetadata: { pi: { costUsd } },
    });
    installRuntimeMocks([
      () => [{ type: 'text-delta', text: 'first ' }, finishPart(100, 20, 0.5)],
      agent => {
        agent.submit({ ok: true });
        return [
          { type: 'text-delta', text: 'second' },
          finishPart(200, 40, 0.25),
        ];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        config: { maxRepairs: 1 },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect(result.usage).toEqual({
      inputTokens: 300,
      outputTokens: 60,
      cacheReadTokens: 60,
      cacheWriteTokens: 20,
      totalTokens: 440,
      costUsd: 0.75,
      costMeasured: true,
    });
  });

  it('reconciles usage from adapter session totals when stream metadata is lost', async () => {
    // Simulates a synthetic harness completion path: the finish part carries
    // no usage or cost metadata, but the adapter's per-session totals — fed
    // by Pi's own stats — recorded the turn. The run must report the totals
    // delta, not zeros.
    const state = installRuntimeMocks([
      agent => {
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 100,
          outputTokens: 40,
          cacheReadTokens: 30,
          cacheWriteTokens: 10,
          costUsd: 0.42,
        });
        agent.submit({ ok: true });
        return [
          { type: 'text-delta', text: 'done' },
          // Metadata-free synthetic finish.
          { type: 'finish', finishReason: 'stop' },
        ];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() })),
    );

    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
      totalTokens: 180,
      costUsd: 0.42,
      costMeasured: true,
    });
  });

  it('reports costMeasured: false for token usage without attributable cost', async () => {
    const state = installRuntimeMocks([
      agent => {
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 500,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        });
        agent.submit({ ok: true });
        return [{ type: 'finish', finishReason: 'stop' }];
      },
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() })),
    );

    expect(result.usage.totalTokens).toBe(700);
    expect(result.usage.costUsd).toBe(0);
    expect(result.usage.costMeasured).toBe(false);
  });

  it('diffs adapter totals against the run-start baseline on resumed sessions', async () => {
    const state = installRuntimeMocks([
      agent => {
        // Totals already carry a prior run's usage at run start; the stream
        // script bumps them by this run's consumption.
        const prior = state.sessionUsageTotals.get(getTestSession(agent));
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: (prior?.inputTokens ?? 0) + 10,
          outputTokens: (prior?.outputTokens ?? 0) + 5,
          cacheReadTokens: prior?.cacheReadTokens ?? 0,
          cacheWriteTokens: prior?.cacheWriteTokens ?? 0,
          costUsd: (prior?.costUsd ?? 0) + 0.01,
        });
        agent.submit({ ok: true });
        return [{ type: 'finish', finishReason: 'stop' }];
      },
    ]);
    state.sessionUsageTotals.set('test-session', {
      inputTokens: 1000,
      outputTokens: 400,
      cacheReadTokens: 50,
      cacheWriteTokens: 20,
      costUsd: 9.99,
    });
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() })),
    );

    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 15,
      costUsd: expect.closeTo(0.01, 6) as number,
      costMeasured: true,
    });
  });

  it('registers the built-in readPdfPages tool when a PDF is seeded', async () => {
    const { tinyPdf } = await import('./pdf-pages.fixture.js');
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'finish', finishReason: 'stop' }];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        runOptions: {
          prompt: 'read the invoice',
          files: [
            {
              path: 'attachments/factura.pdf',
              bytes: tinyPdf(),
              mediaType: 'application/pdf',
            },
          ],
        },
      }),
    );

    const tool = state.instances[0]?.settings.tools['readPdfPages'];
    expect(tool).toBeDefined();
    expect(tool?.description).toContain('attachments/factura.pdf');
  });

  it('does not register readPdfPages without a seeded PDF', async () => {
    const state = installRuntimeMocks([
      agent => {
        agent.submit({ ok: true });
        return [{ type: 'finish', finishReason: 'stop' }];
      },
    ]);
    const runtime = await loadRuntime();

    await runtime.run(createRuntimeInput(z.object({ ok: z.boolean() })));
    expect(state.instances[0]?.settings.tools['readPdfPages']).toBeUndefined();
  });

  it('resets finish reason before a terminal repair submission', async () => {
    const finishes: FinishEvent[] = [];
    installRuntimeMocks([
      () => [{ type: 'finish', finishReason: 'length' }],
      agent => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta', text: '' };
          await agent.submitAsync({ ok: true });
        },
      }),
    ]);
    const runtime = await loadRuntime();

    const result = await runtime.run(
      createRuntimeInput(z.object({ ok: z.boolean() }), {
        agentOptions: {
          events: { onFinish: event => finishes.push(event) },
        },
        config: { maxRepairs: 1 },
      }),
    );

    expect(result.data).toEqual({ ok: true });
    expect(result.finishReason).toBe('stop');
    expect(finishes).toEqual([
      { sessionId: 'test-session', finishReason: 'length' },
      { sessionId: 'test-session', finishReason: 'stop' },
    ]);
  });

  it('adds reconciled usage across repair turns to IncompleteResultError', async () => {
    const errors: unknown[] = [];
    const state = installRuntimeMocks([
      agent => {
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 2,
          cacheWriteTokens: 1,
          costUsd: 0.02,
        });
        return [];
      },
      agent => {
        state.sessionUsageTotals.set(getTestSession(agent), {
          inputTokens: 30,
          outputTokens: 12,
          cacheReadTokens: 5,
          cacheWriteTokens: 3,
          costUsd: 0.07,
        });
        return [];
      },
    ]);
    const runtime = await loadRuntime();
    const { IncompleteResultError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
          config: { maxRepairs: 1 },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(IncompleteResultError);
    expect(
      (failure as InstanceType<typeof IncompleteResultError>).usage,
    ).toEqual({
      inputTokens: 30,
      outputTokens: 12,
      cacheReadTokens: 5,
      cacheWriteTokens: 3,
      totalTokens: 50,
      costUsd: 0.07,
      costMeasured: true,
    });
    expect(errors).toEqual([failure]);
  });

  it('throws when no valid result is submitted after repairs', async () => {
    const errors: unknown[] = [];
    const state = installRuntimeMocks([() => []]);
    const runtime = await loadRuntime();
    const { IncompleteResultError } = await import('./errors.js');

    const failure = await runtime
      .run(
        createRuntimeInput(z.object({ ok: z.boolean() }), {
          agentOptions: { events: { onError: error => errors.push(error) } },
          config: { maxRepairs: 0 },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(IncompleteResultError);
    expect(
      (failure as InstanceType<typeof IncompleteResultError>).usage,
    ).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costMeasured: true,
    });
    expect(errors).toEqual([failure]);
    expect(state.instances[0]?.session?.destroyCount).toBe(1);
  });
});

function clearProviderEnv(): void {
  const providerKey =
    /_(API_KEY|BASE_URL)$|^(ANTHROPIC_AUTH_TOKEN|VERCEL_OIDC_TOKEN)$/;
  for (const key of Object.keys(process.env)) {
    if (providerKey.test(key)) vi.stubEnv(key, '');
  }
}

async function loadRuntime(): Promise<RuncellRuntime> {
  const { defaultRuntime } = await import('./runtime.js');
  return defaultRuntime;
}

type CountSchema = StandardSchemaV1<{ count: number }, { doubled: number }>;

function createStandardSchema(options: {
  withJsonSchema: boolean;
  async: boolean;
}): CountSchema {
  const validate = (
    value: unknown,
  ): StandardSchemaV1.Result<{
    doubled: number;
  }> => {
    if (
      typeof value !== 'object' ||
      value === null ||
      typeof (value as { count?: unknown }).count !== 'number'
    ) {
      return { issues: [{ message: 'count must be a number' }] };
    }
    return { value: { doubled: (value as { count: number }).count * 2 } };
  };
  const standard = {
    version: 1 as const,
    vendor: 'runtime-test',
    validate: options.async
      ? async (value: unknown) => {
          await Promise.resolve();
          return validate(value);
        }
      : validate,
  };
  if (!options.withJsonSchema) {
    return { '~standard': standard };
  }
  return {
    '~standard': {
      ...standard,
      jsonSchema: {
        input: () => ({ type: 'object' }),
        output: () => ({ type: 'object' }),
      },
    },
  } as CountSchema & StandardJSONSchemaV1;
}

function createRuntimeInput<TSchema extends AgentSchema>(
  schema: TSchema | undefined,
  overrides: {
    agentOptions?: Partial<AgentOptions>;
    config?: Partial<ResolvedAgentConfig>;
    runOptions?: Partial<RunOptions<TSchema>>;
  } = {},
): RuntimeRunInput {
  const agentOptions: AgentOptions = {
    model: 'anthropic/test',
    ...overrides.agentOptions,
  };
  return {
    agentOptions,
    config: {
      model: 'anthropic/test',
      systemPrompt: agentOptions.systemPrompt,
      credentials: { mode: 'apiKeys', keys: { anthropic: 'test-key' } },
      toolNames: Object.keys(agentOptions.tools ?? {}),
      sandbox: { type: 'virtual' },
      maxRepairs: 1,
      extensions: agentOptions.pi?.extensions ?? [],
      thinkingLevel: agentOptions.pi?.thinkingLevel,
      transport: agentOptions.pi?.transport,
      httpIdleTimeoutMs: agentOptions.pi?.httpIdleTimeoutMs,
      keepCompactedToolResults:
        agentOptions.pi?.keepCompactedToolResults ?? true,
      ...overrides.config,
    },
    runOptions: {
      prompt: 'do it',
      ...(schema === undefined ? {} : { schema }),
      sessionId: 'test-session',
      ...overrides.runOptions,
    },
  };
}

function installRuntimeMocks(scripts: StreamScript[] = []): TestState {
  const state: TestState = {
    instances: [],
    piSettings: [],

    sandboxSettings: [],
    sandboxSession: new TestSandboxSession(),
    scripts: [...scripts],
    sessionUsageTotals: new Map(),
    createSessionError: undefined,
    loads: [],
  };

  vi.doMock('@ai-sdk/harness/agent', () => {
    state.loads.push('@ai-sdk/harness/agent');
    return {
      HarnessAgent: class MockHarnessAgent implements TestHarnessAgent {
        readonly settings: HarnessSettings;
        readonly streamCalls: StreamInput[] = [];
        session: TestHarnessSession | undefined;

        constructor(settings: HarnessSettings) {
          this.settings = settings;
          state.instances.push(this);
        }

        async createSession(
          options: CreateSessionOptions,
        ): Promise<TestHarnessSession> {
          if (state.createSessionError !== undefined) {
            // Deliberately support arbitrary harness initialization rejections.
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            return Promise.reject(state.createSessionError);
          }
          const session = new TestHarnessSession(
            options.sessionId ?? 'test-session',
          );
          const seededTotals = state.sessionUsageTotals.get(session.sessionId);
          if (seededTotals) {
            state.sessionUsageTotals.delete(session.sessionId);
            state.sessionUsageTotals.set(session, seededTotals);
          }
          this.session = session;
          // The real framework wraps the adapter session; here the test session
          // stands in for both, so the adapter hook reports it directly.
          this.settings.harness.settings.onSessionStart?.(session);
          if (this.settings.sandboxConfig?.onSession) {
            const request: SandboxSessionRequest = {
              session: state.sandboxSession,
              sessionWorkDir: '/work',
            };
            if (options.abortSignal) {
              request.abortSignal = options.abortSignal;
            }
            await this.settings.sandboxConfig.onSession(request);
          }
          return session;
        }

        stream(
          input: StreamInput,
        ): Promise<{ stream: AsyncIterable<StreamPart> }> {
          this.streamCalls.push(input);
          const script = state.scripts.shift();
          const output = script?.(this, input) ?? [];
          const stream = isAsyncIterable(output)
            ? output
            : ReadableStream.from(output);
          return Promise.resolve({ stream });
        }

        submit(input: unknown): void {
          void this.submitAsync(input);
        }

        async submitAsync(input: unknown): Promise<void> {
          const submitResult = this.settings.tools['submitResult'];
          expect(submitResult).toBeDefined();
          try {
            await submitResult?.execute(input, { toolCallId: 'submit' });
          } catch {
            // Harness turns tool execution failures into tool-error results so
            // the model can correct the call in the same turn.
          }
        }
      },
    };
  });

  vi.doMock('@ai-sdk/sandbox-just-bash', () => {
    state.loads.push('@ai-sdk/sandbox-just-bash');
    return {
      createJustBashNetworkSandboxSession(settings?: SandboxSettings) {
        state.sandboxSettings.push(settings);
        return Promise.resolve(state.sandboxSession);
      },
    };
  });

  vi.doMock('@local/harness-pi-raw', async importOriginal => ({
    ...(await vi.importActual<object>(
      '../../harness-pi-raw/src/concurrent-calls.ts',
    )),
    FifoQueue: (await importOriginal<typeof import('@local/harness-pi-raw')>())
      .FifoQueue,
    HARNESS_ID: 'pi',
    PI_SILENT_TURN_ABORT_REASON: Symbol.for('runcell.pi.silent-turn-abort'),
    createPi(settings: unknown) {
      state.piSettings.push(settings);
      return { settings };
    },
    getUnfinishedPiTurn: () => undefined,
    getPiSessionUsageTotals(session: TestHarnessSession) {
      return state.sessionUsageTotals.get(session);
    },
    loadPiCodingAgent: () => import('@earendil-works/pi-coding-agent'),
  }));

  vi.doMock('@earendil-works/pi-coding-agent', () => {
    state.loads.push('@earendil-works/pi-coding-agent');
    return {
      getAgentDir() {
        return '/agent-dir';
      },
    };
  });

  return state;
}

function getTestSession(agent: TestHarnessAgent): TestHarnessSession {
  if (!agent.session) throw new Error('Expected a created harness session.');
  return agent.session;
}

type StreamScript = (
  agent: TestHarnessAgent,
  input: StreamInput,
) => StreamPart[] | AsyncIterable<StreamPart>;

function isAsyncIterable(
  value: StreamPart[] | AsyncIterable<StreamPart>,
): value is AsyncIterable<StreamPart> {
  return Symbol.asyncIterator in value;
}

interface StreamPart {
  type: string;
  [key: string]: unknown;
}

interface TestState {
  instances: TestHarnessAgent[];
  piSettings: unknown[];

  sandboxSettings: (SandboxSettings | undefined)[];
  sandboxSession: TestSandboxSession;
  scripts: StreamScript[];
  /** Mocked adapter usage totals, keyed by exact session object after init. */
  sessionUsageTotals: Map<TestHarnessSession | string, SessionUsageTotals>;
  createSessionError: unknown;
  /** Mocked engine packages, in the order their mock factories ran. */
  loads: string[];
}

interface SessionUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

interface TestHarnessAgent {
  settings: HarnessSettings;
  streamCalls: StreamInput[];
  session: TestHarnessSession | undefined;
  submit(input: unknown): void;
  submitAsync(input: unknown): Promise<void>;
}

interface HarnessSettings {
  instructions: string;
  harness: {
    settings: { onSessionStart?: (session: TestHarnessSession) => void };
  };
  tools: Record<string, ToolLike>;
  sandboxConfig?: {
    onSession?: (request: SandboxSessionRequest) => void | Promise<void>;
  };
}

interface ToolLike {
  description?: string;
  inputSchema: FlexibleSchema;
  execute(
    input: unknown,
    options: { toolCallId: string; abortSignal?: AbortSignal },
  ): unknown;
}

interface CreateSessionOptions {
  sessionId?: string;
  abortSignal?: AbortSignal;
}

interface StreamInput {
  session: TestHarnessSession;
  prompt: string;
  abortSignal?: AbortSignal;
}

interface SandboxSessionRequest {
  session: TestSandboxSession;
  sessionWorkDir: string;
  abortSignal?: AbortSignal;
}

interface SandboxSettings {
  cwd?: string;
  fs?: object;
}

interface RunCommand {
  command: string;
  abortSignal?: AbortSignal;
}

interface TextWrite {
  path: string;
  content: string;
  abortSignal?: AbortSignal;
}

interface BinaryWrite {
  path: string;
  content: Uint8Array;
  abortSignal?: AbortSignal;
}

interface BinaryRead {
  path: string;
  abortSignal?: AbortSignal;
}

class TestHarnessSession {
  destroyCount = 0;

  constructor(readonly sessionId: string) {}

  destroy(): Promise<void> {
    this.destroyCount += 1;
    return Promise.resolve();
  }
}

class TestSandboxSession {
  destroyCount = 0;
  readonly runs: RunCommand[] = [];
  readonly textWrites: TextWrite[] = [];
  readonly binaryWrites: BinaryWrite[] = [];
  readonly readResults = new Map<string, Uint8Array | null>();
  onRun: ((input: RunCommand) => void) | undefined;

  run(
    input: RunCommand,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    this.runs.push(input);
    // Like a real sandbox, refuse to start a command once the signal aborted.
    if (input.abortSignal?.aborted) {
      return Promise.reject(input.abortSignal.reason as Error);
    }
    this.onRun?.(input);
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  }

  writeTextFile(input: TextWrite): Promise<void> {
    if (input.abortSignal?.aborted) {
      return Promise.reject(input.abortSignal.reason as Error);
    }
    this.textWrites.push(input);
    return Promise.resolve();
  }

  writeBinaryFile(input: BinaryWrite): Promise<void> {
    this.binaryWrites.push(input);
    return Promise.resolve();
  }

  readBinaryFile(input: BinaryRead): Promise<Uint8Array | null> {
    return Promise.resolve(this.readResults.get(input.path) ?? null);
  }

  destroy(): Promise<void> {
    this.destroyCount += 1;
    return Promise.resolve();
  }
}
