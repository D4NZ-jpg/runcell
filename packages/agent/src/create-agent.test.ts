import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createAgent, resolveAgentConfig } from './create-agent.js';
import { InvalidOptionError } from './errors.js';
import { createThread } from './thread.js';
import type { RuncellRuntime, RuntimeRunInput } from './runtime.js';
import type { PiOptions } from './types.js';

describe('resolveAgentConfig', () => {
  it('resolves a minimal config with defaults', () => {
    const config = resolveAgentConfig(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development' },
    );
    expect(config).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
      systemPrompt: undefined,
      credentials: { mode: 'env' },
      toolNames: [],
      sandbox: { type: 'virtual' },
      maxRepairs: 1,
      extensions: [],
      thinkingLevel: undefined,
      transport: undefined,
      httpIdleTimeoutMs: undefined,
      keepCompactedToolResults: true,
    });
  });

  it('rejects an empty model', () => {
    expect(() => resolveAgentConfig({ model: '  ' })).toThrow(
      InvalidOptionError,
    );
  });

  it('rejects a negative maxRepairs', () => {
    expect(() => resolveAgentConfig({ model: 'm', maxRepairs: -1 })).toThrow(
      InvalidOptionError,
    );
  });

  it('rejects a relative host sandbox rootDir', () => {
    expect(() =>
      resolveAgentConfig({
        model: 'm',
        sandbox: {
          type: 'host',
          rootDir: 'workspace',
          isolation: 'external',
        },
      }),
    ).toThrow(InvalidOptionError);
  });

  it('resolves a host sandbox rootDir', () => {
    const config = resolveAgentConfig({
      model: 'm',
      sandbox: {
        type: 'host',
        rootDir: '/tmp/runcell-workspace',
        isolation: 'external',
      },
    });

    expect(config.sandbox).toEqual({
      type: 'host',
      rootDir: '/tmp/runcell-workspace',
      isolation: 'external',
    });
  });

  it.each(['lookup', 'webSearch'])('collects tool name %s', name => {
    const config = resolveAgentConfig(
      {
        model: 'm',
        tools: {
          [name]: {
            description: 'Look something up',
            schema: z.object({ id: z.string() }),
            execute: () => ({ ok: true }),
          },
        },
      },
      { nodeEnv: 'development' },
    );
    expect(config.toolNames).toEqual([name]);
  });

  it.each([
    'read',
    'write',
    'edit',
    'bash',
    'grep',
    'glob',
    'find',
    'ls',
    'submitResult',
    'fileChange',
  ])('rejects reserved tool name %s', name => {
    expect(() =>
      resolveAgentConfig(
        {
          model: 'm',
          tools: {
            [name]: {
              description: 'Reserved tool',
              schema: z.object({}),
              execute: () => ({ ok: true }),
            },
          },
        },
        { nodeEnv: 'development' },
      ),
    ).toThrow(InvalidOptionError);
  });

  it('passes pi extensions through and rejects non-function entries', () => {
    const extension = () => undefined;
    expect(
      resolveAgentConfig(
        { model: 'm', pi: { extensions: [extension] } },
        { nodeEnv: 'development' },
      ).extensions,
    ).toEqual([extension]);

    expect(() =>
      resolveAgentConfig(
        { model: 'm', pi: { extensions: ['nope' as never] } },
        { nodeEnv: 'development' },
      ),
    ).toThrow(InvalidOptionError);
  });

  it('accepts every valid pi thinking level and rejects unknown ones', () => {
    for (const level of [
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
    ] as const) {
      expect(
        resolveAgentConfig(
          { model: 'm', pi: { thinkingLevel: level } },
          { nodeEnv: 'development' },
        ).thinkingLevel,
      ).toBe(level);
    }

    expect(
      resolveAgentConfig({ model: 'm' }, { nodeEnv: 'development' })
        .thinkingLevel,
    ).toBeUndefined();

    expect(() =>
      resolveAgentConfig(
        { model: 'm', pi: { thinkingLevel: 'ultra' as never } },
        { nodeEnv: 'development' },
      ),
    ).toThrow(InvalidOptionError);
  });

  it('accepts every pi transport and rejects unknown ones', () => {
    for (const transport of ['auto', 'sse', 'websocket'] as const) {
      expect(
        resolveAgentConfig(
          { model: 'm', pi: { transport } },
          { nodeEnv: 'development' },
        ).transport,
      ).toBe(transport);
    }

    expect(
      resolveAgentConfig({ model: 'm' }, { nodeEnv: 'development' }).transport,
    ).toBeUndefined();

    for (const transport of ['websocket-cached', '', 1, null]) {
      expect(() =>
        resolveAgentConfig(
          { model: 'm', pi: { transport: transport as never } },
          { nodeEnv: 'development' },
        ),
      ).toThrow(InvalidOptionError);
    }
  });

  it('accepts a pi HTTP idle timeout within the timer range and rejects the rest', () => {
    for (const timeout of [1, 120_000, 2_147_483_647]) {
      expect(
        resolveAgentConfig(
          { model: 'm', pi: { httpIdleTimeoutMs: timeout } },
          { nodeEnv: 'development' },
        ).httpIdleTimeoutMs,
      ).toBe(timeout);
    }

    expect(
      resolveAgentConfig({ model: 'm' }, { nodeEnv: 'development' })
        .httpIdleTimeoutMs,
    ).toBeUndefined();

    for (const timeout of [
      0,
      -1,
      1.5,
      2_147_483_648,
      Number.MAX_SAFE_INTEGER,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '1000',
      null,
    ]) {
      expect(() =>
        resolveAgentConfig(
          { model: 'm', pi: { httpIdleTimeoutMs: timeout as never } },
          { nodeEnv: 'development' },
        ),
      ).toThrow(InvalidOptionError);
    }
  });

  it('removes compacted tool results only when asked to', () => {
    const keeps = (pi?: PiOptions) =>
      resolveAgentConfig({ model: 'm', ...(pi ? { pi } : {}) })
        .keepCompactedToolResults;
    const extensions = [() => undefined];

    expect(keeps()).toBe(true);
    expect(keeps({ extensions: [] })).toBe(true);
    expect(keeps({ extensions })).toBe(true);
    expect(keeps({ keepCompactedToolResults: true })).toBe(true);
    expect(keeps({ keepCompactedToolResults: false })).toBe(false);
    expect(keeps({ extensions, keepCompactedToolResults: false })).toBe(false);
  });

  it('rejects a pi keepCompactedToolResults that is not a boolean', () => {
    for (const value of ['true', 1, null]) {
      expect(() =>
        resolveAgentConfig({
          model: 'm',
          pi: { keepCompactedToolResults: value as never },
        }),
      ).toThrow(InvalidOptionError);
    }
  });
});

describe('createAgent', () => {
  it('rejects an uncoercible maxRepairs with InvalidOptionError', () => {
    const runtime = createRuntimeMock();
    const options = {
      model: 'm',
      maxRepairs: JSON.parse('{"toString": null}') as number,
    };

    expect(() => createAgent(options, { runtime })).toThrow(InvalidOptionError);
    expect(() => createAgent(options, { runtime })).toThrow(
      '"maxRepairs" must be a non-negative integer, received: object',
    );
    expect(runtime.calls).toHaveLength(0);
  });

  it('validates run options before execution', async () => {
    const runtime = createRuntimeMock();
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );

    const runFailure = await agent
      .run({ prompt: '   ', schema: z.object({}) })
      .catch((error: unknown) => error);
    expect(runFailure).toBeInstanceOf(InvalidOptionError);
    expect(runFailure).not.toHaveProperty('usage');

    const streamFailure = await agent
      .stream({ prompt: '   ', schema: z.object({}) })
      .result.catch((error: unknown) => error);
    expect(streamFailure).toBeInstanceOf(InvalidOptionError);
    expect(streamFailure).not.toHaveProperty('usage');
    expect(runtime.calls).toHaveLength(0);
  });

  it.each(['run', 'stream'] as const)(
    'rejects an uncoercible timeoutMs with InvalidOptionError in %s',
    async method => {
      const runtime = createRuntimeMock();
      const agent = createAgent({ model: 'm' }, { runtime });
      const options = {
        prompt: 'go',
        timeoutMs: JSON.parse('{"toString": null}') as number,
      };
      const result =
        method === 'run' ? agent.run(options) : agent.stream(options).result;

      await expect(result).rejects.toBeInstanceOf(InvalidOptionError);
      await expect(result).rejects.toThrow(
        'run "timeoutMs" must be a positive integer',
      );
      expect(runtime.calls).toHaveLength(0);
    },
  );

  it('rejects an invalid per-run pi thinking level', async () => {
    const runtime = createRuntimeMock();
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );

    await expect(
      agent.run({
        prompt: 'do a thing',
        pi: { thinkingLevel: 'turbo' as never },
      }),
    ).rejects.toBeInstanceOf(InvalidOptionError);
    expect(runtime.calls).toHaveLength(0);
  });

  it('rejects schemas that do not implement Standard Schema', async () => {
    const runtime = createRuntimeMock();
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );

    await expect(
      agent.run({ prompt: 'do a thing', schema: {} as never }),
    ).rejects.toBeInstanceOf(InvalidOptionError);
    expect(runtime.calls).toHaveLength(0);
  });

  it.each(['run', 'stream'] as const)(
    'accepts a callable Standard Schema in %s',
    async method => {
      const schema = Object.assign((input: unknown) => input, {
        '~standard': z.object({ ok: z.boolean() })['~standard'],
      });
      const runtime = createRuntimeMock({ data: { ok: true } });
      const agent = createAgent({ model: 'm' }, { runtime });
      const options = { prompt: 'do a thing', schema };
      const result =
        method === 'run' ? agent.run(options) : agent.stream(options).result;

      await expect(result).resolves.toMatchObject({ data: { ok: true } });
      expect(runtime.calls).toHaveLength(1);
      expect(runtime.calls[0]?.runOptions.schema).toBe(schema);
    },
  );

  it.each([
    () => undefined,
    Object.assign(() => undefined, { '~standard': {} }),
  ])(
    'rejects callable schemas without a Standard Schema validator',
    async schema => {
      const runtime = createRuntimeMock();
      const agent = createAgent({ model: 'm' }, { runtime });

      await expect(
        agent.run({ prompt: 'go', schema: schema as never }),
      ).rejects.toBeInstanceOf(InvalidOptionError);
      expect(runtime.calls).toHaveLength(0);
    },
  );

  it('delegates valid runs to the runtime', async () => {
    const schema = z.object({ ok: z.boolean() });
    const runtime = createRuntimeMock({ data: { ok: true } });
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );

    await expect(
      agent.run({ prompt: 'do a thing', schema }),
    ).resolves.toMatchObject({ data: { ok: true } });
    expect(runtime.calls).toHaveLength(1);
  });

  it.each([
    { deltas: ['first', 'second', 'third'], reads: 3 },
    { deltas: ['first', 'second'], reads: 4 },
  ])(
    'settles overlapping textStream reads in order: %j',
    async ({ deltas, reads }) => {
      const runtime = createRuntimeMock();
      const agent = createAgent(
        { model: 'm' },
        {
          runtime: {
            run(input) {
              for (const delta of deltas) {
                input.onTextDelta?.(delta);
              }
              return runtime.run(input);
            },
          },
        },
      );
      const stream = agent.stream({ prompt: 'go' });
      const iterator = stream.textStream[Symbol.asyncIterator]();
      const received: IteratorResult<string>[] = [];
      for (let index = 0; index < reads; index++) {
        void iterator.next().then(result => {
          received[index] = result;
        });
      }

      await stream.result;
      await new Promise(resolve => setImmediate(resolve));

      expect(received).toEqual([
        ...deltas.map(value => ({ value, done: false })),
        ...Array.from({ length: reads - deltas.length }, () => ({
          value: undefined,
          done: true,
        })),
      ]);
      await expect(iterator.next()).resolves.toEqual({
        value: undefined,
        done: true,
      });
    },
  );

  it('closes every overlapping textStream read when a run fails', async () => {
    const agent = createAgent(
      { model: 'm' },
      { runtime: createFailingRuntimeMock() },
    );
    const stream = agent.stream({ prompt: 'go' });
    const iterator = stream.textStream[Symbol.asyncIterator]();
    const received: IteratorResult<string>[] = [];
    for (let index = 0; index < 2; index++) {
      void iterator.next().then(result => {
        received[index] = result;
      });
    }

    await expect(stream.result).rejects.toThrow('run failed');
    await new Promise(resolve => setImmediate(resolve));
    expect(received).toEqual([
      { value: undefined, done: true },
      { value: undefined, done: true },
    ]);
  });

  describe('when a stream is read more slowly than the model writes', () => {
    /** An agent whose run emits `count` text deltas before it settles. */
    function agentWithDeltas(
      count: number,
      settle: RuncellRuntime = createRuntimeMock(),
    ) {
      const run = (input: RuntimeRunInput) => {
        for (let index = 0; index < count; index++) {
          input.onTextDelta?.(`${index} `);
          input.onStreamPart?.({
            type: 'text-delta',
            id: 't',
            text: `${index} `,
          });
        }
        return settle.run(input);
      };
      return createAgent({ model: 'm' }, { runtime: { run } });
    }

    async function readAll<T>(source: AsyncIterable<T>): Promise<T[]> {
      const items: T[] = [];
      for await (const item of source) items.push(item);
      return items;
    }

    it('keeps the order when deltas arrive between reads', async () => {
      let emit: (delta: string) => void = () => undefined;
      let finish: () => void = () => undefined;
      const runtime = createRuntimeMock();
      const agent = createAgent(
        { model: 'm' },
        {
          runtime: {
            async run(input) {
              emit = delta => input.onTextDelta?.(delta);
              await new Promise<void>(resolve => (finish = resolve));
              return runtime.run(input);
            },
          },
        },
      );
      const stream = agent.stream({ prompt: 'go' });
      await new Promise(resolve => setImmediate(resolve));
      const iterator = stream.textStream[Symbol.asyncIterator]();
      const read = async () => (await iterator.next()).value as string;

      emit('a');
      emit('b');
      expect(await read()).toBe('a');
      emit('c');
      expect(await read()).toBe('b');
      expect(await read()).toBe('c');
      const waiting = read();
      emit('d');
      emit('e');
      expect(await waiting).toBe('d');
      finish();
      await stream.result;
      expect(await read()).toBe('e');
      await expect(iterator.next()).resolves.toEqual({
        value: undefined,
        done: true,
      });
    });

    it('delivers the waiting deltas after the run has settled', async () => {
      const stream = agentWithDeltas(3).stream({ prompt: 'go' });
      await stream.result;
      await expect(readAll(stream.textStream)).resolves.toEqual([
        '0 ',
        '1 ',
        '2 ',
      ]);
    });

    it('delivers the waiting deltas after the run has failed', async () => {
      const stream = agentWithDeltas(2, createFailingRuntimeMock()).stream({
        prompt: 'go',
      });
      await expect(stream.result).rejects.toThrow('run failed');
      await expect(readAll(stream.textStream)).resolves.toEqual(['0 ', '1 ']);
    });

    it('keeps the unread deltas when a reader returns early', async () => {
      const stream = agentWithDeltas(4).stream({ prompt: 'go' });
      await stream.result;
      for await (const delta of stream.textStream) {
        if (delta === '1 ') break;
      }
      await expect(readAll(stream.textStream)).resolves.toEqual(['2 ', '3 ']);
    });

    /**
     * Count the array items that `run` makes built-in methods move, taking the
     * worst case of one move per item for every call. Unlike a time limit, the
     * count is the same on every machine. The methods are those of
     * `array-moves.fixture.ts` in the harness package.
     */
    async function countArrayMoves(run: () => Promise<void>): Promise<number> {
      const methods = [
        'shift',
        'unshift',
        'splice',
        'slice',
        'reverse',
        'copyWithin',
      ] as const;
      const prototype = Array.prototype as unknown as Record<
        (typeof methods)[number],
        (...args: unknown[]) => unknown
      >;
      const originals = methods.map(name => [name, prototype[name]] as const);
      let moves = 0;
      for (const [name, original] of originals) {
        prototype[name] = function (this: unknown[], ...args) {
          moves += this.length;
          return original.apply(this, args);
        };
      }
      try {
        await run();
      } finally {
        for (const [name, original] of originals) prototype[name] = original;
      }
      return moves;
    }

    it.each(['textStream', 'toUIMessageStream'] as const)(
      'moves each waiting item of %s a constant number of times',
      async source => {
        const stream = agentWithDeltas(2000).stream({ prompt: 'go' });
        await stream.result;
        let items: unknown[] = [];
        const moves = await countArrayMoves(async () => {
          items = await readAll<unknown>(
            source === 'textStream'
              ? stream.textStream
              : stream.toUIMessageStream(),
          );
        });
        expect(items.length).toBeGreaterThanOrEqual(2000);
        expect(moves).toBeLessThan(10 * 2000);
      },
    );
  });

  it('stream does not leave an unhandled rejection when only textStream is consumed', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      const agent = createAgent(
        { model: 'anthropic/claude-sonnet-4-5' },
        { nodeEnv: 'development', runtime: createFailingRuntimeMock() },
      );

      const { textStream } = agent.stream({ prompt: 'do a thing' });
      const deltas: string[] = [];
      for await (const delta of textStream) {
        deltas.push(delta);
      }
      await new Promise(resolve => setImmediate(resolve));

      expect(deltas).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('stream still rejects result for callers that await it', async () => {
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime: createFailingRuntimeMock() },
    );

    const { result } = agent.stream({ prompt: 'do a thing' });
    await expect(result).rejects.toThrow('run failed');
  });
});

describe('repairInstructions', () => {
  const agent = createAgent({ model: 'anthropic/test' });
  const schema = z.object({ ok: z.boolean() });

  it('rejects instructions that are not a non-empty string', async () => {
    await expect(
      agent.run({ prompt: 'go', schema, repairInstructions: ' ' }),
    ).rejects.toThrow(
      new InvalidOptionError(
        'run "repairInstructions" must be a non-empty string.',
      ),
    );
  });

  it('rejects instructions without a schema', async () => {
    const options = { prompt: 'go', repairInstructions: 'Keep row order.' };
    await expect(agent.run(options)).rejects.toThrow(
      new InvalidOptionError('run "repairInstructions" requires a "schema".'),
    );
  });
});

describe('messages input', () => {
  it('rejects messages with a thread before starting the runtime', async () => {
    const runtime = createRuntimeMock();
    const agent = createAgent({ model: 'm' }, { runtime });
    await expect(
      agent.run({
        messages: [{ role: 'user', content: 'next' }],
        thread: createThread(),
      }),
    ).rejects.toThrow('either "messages" or "thread"');
    expect(runtime.calls).toHaveLength(0);
  });

  it.each(['', '   ', 123])('rejects invalid conversationId %j', async id => {
    const runtime = createRuntimeMock();
    const agent = createAgent({ model: 'm' }, { runtime });
    await expect(
      agent.run({ prompt: 'go', conversationId: id as string }),
    ).rejects.toThrow('"conversationId" must be a non-empty string');
    expect(runtime.calls).toHaveLength(0);
  });
  it('rejects prompt and messages together', async () => {
    const runtime = createRuntimeMock();
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );
    await expect(
      agent.run({
        prompt: 'x',
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'y' }] }],
      }),
    ).rejects.toThrow('either "prompt" or "messages"');
    expect(runtime.calls).toHaveLength(0);
  });

  it('rejects empty or non-user-terminated histories', async () => {
    const runtime = createRuntimeMock();
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );
    await expect(agent.run({ messages: [] })).rejects.toThrow(
      'non-empty array',
    );
    await expect(
      agent.run({
        messages: [
          { role: 'user', parts: [{ type: 'text', text: 'q' }] },
          { role: 'assistant', parts: [{ type: 'text', text: 'a' }] },
        ],
      }),
    ).rejects.toThrow('end with a user message');
    expect(runtime.calls).toHaveLength(0);
  });

  it('folds a history into the runtime prompt', async () => {
    const runtime = createRuntimeMock();
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );
    await agent.run({
      conversationId: 'tenant:chat',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
        { role: 'user', parts: [{ type: 'text', text: 'and now?' }] },
      ],
    });
    expect(runtime.calls).toHaveLength(1);
    expect(runtime.calls[0]?.runOptions.prompt).toBe(
      'Conversation so far:\nUser: hi\nAssistant: hello\n\nand now?',
    );
    expect(runtime.calls[0]?.runOptions.messages).toBeUndefined();
    expect(runtime.calls[0]?.runOptions.conversationId).toBe('tenant:chat');
  });
});

describe('UI message stream', () => {
  it('streams a run as UI message stream SSE via toUIMessageStreamResponse', async () => {
    const runtime: RuncellRuntime = {
      run(input: RuntimeRunInput) {
        input.onStreamPart?.({ type: 'text-start', id: 't1' });
        input.onStreamPart?.({ type: 'text-delta', id: 't1', text: 'hi' });
        input.onStreamPart?.({ type: 'text-end', id: 't1' });
        input.onStreamPart?.({ type: 'finish', finishReason: 'stop' });
        input.onTextDelta?.('hi');
        return Promise.resolve({
          data: undefined,
          text: 'hi',
          files: [],
          finishReason: 'stop',
          sessionId: 'session-ui',
          usage: {
            inputTokens: 3,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 5,
            costUsd: 0.001,
            costMeasured: true,
          },
        });
      },
    };
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );

    const stream = agent.stream({ prompt: 'say hi' });
    const response = stream.toUIMessageStreamResponse();
    await stream.result;

    const body = await response.text();
    const events = body
      .trim()
      .split('\n\n')
      .map(line => line.replace(/^data: /, ''));
    expect(events.at(-1)).toBe('[DONE]');
    const chunks = events
      .slice(0, -1)
      .map(e => JSON.parse(e) as { type: string });
    expect(chunks.map(chunk => chunk.type)).toEqual([
      'start',
      'start-step',
      'text-start',
      'text-delta',
      'text-end',
      'finish-step',
      'finish',
    ]);
    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      messageMetadata: {
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 5,
          costUsd: 0.001,
          costMeasured: true,
        },
        sessionId: 'session-ui',
      },
    });
  });

  it('reports a failed run in-band with a masked message by default', async () => {
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime: createFailingRuntimeMock() },
    );

    const stream = agent.stream({ prompt: 'do a thing' });
    const response = stream.toUIMessageStreamResponse();
    await expect(stream.result).rejects.toThrow('run failed');

    const body = await response.text();
    expect(body).toContain('"type":"error"');
    // Server error details never reach the client unless opted into.
    expect(body).not.toContain('run failed');
    expect(body).toContain('An error occurred.');
    expect(body.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('exposes failure details only through an explicit onError', async () => {
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime: createFailingRuntimeMock() },
    );

    const stream = agent.stream({ prompt: 'do a thing' });
    const response = stream.toUIMessageStreamResponse({
      onError: error => (error instanceof Error ? error.message : 'unknown'),
    });
    await expect(stream.result).rejects.toThrow('run failed');

    const body = await response.text();
    expect(body).toContain('run failed');
  });

  it('applies sendTools and sendReasoning wire controls', async () => {
    const runtime: RuncellRuntime = {
      run(input: RuntimeRunInput) {
        input.onStreamPart?.({ type: 'reasoning-start', id: 'r1' });
        input.onStreamPart?.({
          type: 'reasoning-delta',
          id: 'r1',
          text: 'secret thoughts',
        });
        input.onStreamPart?.({ type: 'reasoning-end', id: 'r1' });
        input.onStreamPart?.({
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'queryBilling',
          input: { customer: 'acme' },
        });
        input.onStreamPart?.({
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'queryBilling',
          output: { balance: 42 },
        });
        input.onStreamPart?.({
          type: 'tool-call',
          toolCallId: 'c2',
          toolName: 'weather',
          input: { city: 'lima' },
        });
        input.onStreamPart?.({
          type: 'tool-result',
          toolCallId: 'c2',
          toolName: 'weather',
          output: { tempC: 18 },
        });
        input.onStreamPart?.({ type: 'finish', finishReason: 'stop' });
        return Promise.resolve({
          data: undefined,
          text: '',
          files: [],
          finishReason: 'stop',
          sessionId: 's',
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 2,
            costUsd: 0,
            costMeasured: false,
          },
        });
      },
    };
    const agent = createAgent(
      { model: 'anthropic/claude-sonnet-4-5' },
      { nodeEnv: 'development', runtime },
    );

    const stream = agent.stream({ prompt: 'go' });
    const body = await stream
      .toUIMessageStreamResponse({
        sendReasoning: false,
        sendTools: { queryBilling: false, weather: 'names-only' },
      })
      .text();
    await stream.result;

    expect(body).not.toContain('secret thoughts');
    expect(body).not.toContain('reasoning');
    expect(body).not.toContain('queryBilling');
    expect(body).not.toContain('acme');
    expect(body).toContain('"toolName":"weather"');
    expect(body).not.toContain('lima');
    expect(body).not.toContain('tempC');
    expect(body).toContain('"input":null');
    expect(body).toContain('"output":null');
  });
});

function createFailingRuntimeMock(): RuncellRuntime {
  return { run: () => Promise.reject(new Error('run failed')) };
}

function createRuntimeMock(
  result: { data: unknown } = { data: {} },
): RuncellRuntime & { calls: RuntimeRunInput[] } {
  const calls: RuntimeRunInput[] = [];
  return {
    calls,
    run(input: RuntimeRunInput) {
      calls.push(input);
      return Promise.resolve({
        data: result.data,
        text: '',
        files: [],
        finishReason: 'stop',
        sessionId: input.runOptions.sessionId ?? 'test-session',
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
    },
  };
}
