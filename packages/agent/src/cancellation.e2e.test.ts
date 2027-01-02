/**
 * How an interrupted run ends. Every case runs with `run()`, `stream()` and the
 * UI message stream, with and without a schema, and must end the same way. Real
 * Pi session and real provider client; the model is a fake on this machine.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ConcurrencyLimiter } from './concurrency.js';
import { createAgent } from './create-agent.js';
import type { CredentialPool } from './credentials.js';
import {
  ConcurrencyLeaseLostError,
  ConcurrencyTimeoutError,
  getRunUsage,
  TurnError,
} from './errors.js';
import { getRunInterruption } from './interruption.js';
import type * as LongTimeoutModule from './long-timeout.js';
import { createLazySandbox, createVirtualSandbox } from './sandbox-handle.js';
import type {
  AgentEvents,
  AgentOptions,
  RunOptionsBase,
  RunResult,
  ToolDefinition,
  UIMessageChunk,
} from './types.js';

/** Added to the next timer, which is the one of the run's `timeoutMs`. */
const timers = vi.hoisted(() => ({ delayNext: 0 }));

vi.mock('./long-timeout.js', async importOriginal => {
  const original = await importOriginal<typeof LongTimeoutModule>();
  return {
    ...original,
    setLongTimeout: (callback: () => void, ms: number) => {
      const delay = timers.delayNext;
      timers.delayNext = 0;
      return original.setLongTimeout(callback, ms + delay);
    },
  };
});

interface Answer {
  text?: string;
  calls?: { name: string; arguments: object }[];
  /** Go on with `.` until the client leaves, for 5 s at most. */
  endless?: boolean;
}

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function startModel(answers: Answer[]) {
  let requests = 0;
  const chunk = (delta: object, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id: 'chunk',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'model',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(finishReason
        ? {
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          }
        : {}),
    })}\n\n`;
  const send = async (res: ServerResponse, answer: Answer, id: number) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (answer.text) {
      res.write(chunk({ role: 'assistant', content: answer.text }));
    }
    for (let i = 0; answer.endless && i < 100 && !res.destroyed; i += 1) {
      res.write(chunk({ content: '.' }));
      await sleep(50);
    }
    if (answer.calls) {
      const toolCalls = answer.calls.map((call, index) => ({
        index,
        id: `call-${id}-${index}`,
        type: 'function',
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      }));
      res.write(chunk({ role: 'assistant', tool_calls: toolCalls }));
    }
    res.end(
      chunk({}, answer.calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
    );
  };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const answer = answers[requests] ?? { text: 'done' };
      requests += 1;
      void send(res, answer, requests);
    });
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>(resolve => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  );
  const { port } = server.address() as AddressInfo;
  const extension: ExtensionFactory = pi => {
    pi.registerProvider('local', {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      api: 'openai-completions',
      models: [
        {
          id: 'model',
          name: 'Local',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 1_000,
        },
      ],
    });
  };
  return { extension, requests: () => requests };
}

const write = {
  name: 'write',
  arguments: { file_path: 'a.txt', content: 'a' },
};
const submit = { name: 'submitResult', arguments: { ok: true } };
const wait = { name: 'wait', arguments: {} };

const waitTool = (
  execute: (signal: AbortSignal) => Promise<unknown>,
): ToolDefinition => ({
  description: 'Wait.',
  schema: z.object({}),
  execute: (_input, context) => {
    if (!context) throw new Error('Expected a context.');
    return execute(context.abortSignal);
  },
});

const aborted = (signal: AbortSignal) =>
  new Promise<void>(resolve => {
    signal.addEventListener(
      'abort',
      () => {
        resolve();
      },
      { once: true },
    );
  });

const reason = new Error('caller cancelled');

interface Scenario {
  answers?: Answer[];
  agent?: (abort: () => void) => Partial<AgentOptions>;
  run?: () => Promise<Partial<RunOptionsBase>> | Partial<RunOptionsBase>;
  schema?: (abort: () => void) => z.ZodType;
  isAborted?: boolean;
  onExtension?: (abort: () => void) => void;
}

type Mode = 'run' | 'stream' | 'ui';

async function play(
  scenario: Scenario,
  mode: Mode,
  hasSchema: boolean,
): Promise<{
  result: RunResult<unknown> | undefined;
  error: unknown;
  reported: unknown[];
  requests: number;
  streamed: string;
  chunks: UIMessageChunk[];
}> {
  const controller = new AbortController();
  const abort = () => {
    controller.abort(reason);
  };
  const model = await startModel(scenario.answers ?? []);
  const reported: unknown[] = [];
  const { events, ...agentOptions } = scenario.agent?.(abort) ?? {};
  const agent = createAgent({
    model: 'local/model',
    pi: {
      extensions: [model.extension, () => scenario.onExtension?.(abort)],
    },
    ...agentOptions,
    events: { ...events, onError: error => void reported.push(error) },
  });
  if (scenario.isAborted) abort();
  const options = {
    prompt: 'go',
    signal: controller.signal,
    ...(await scenario.run?.()),
    ...(hasSchema
      ? { schema: scenario.schema?.(abort) ?? z.object({ ok: z.boolean() }) }
      : {}),
  };
  let streamed = '';
  const chunks: UIMessageChunk[] = [];
  let running: Promise<RunResult<unknown>>;
  if (mode === 'run') {
    running = agent.run(options);
  } else {
    const stream = agent.stream(options);
    running = stream.result;
    if (mode === 'stream') {
      for await (const delta of stream.textStream) streamed += delta;
    } else {
      for await (const chunk of stream.toUIMessageStream()) chunks.push(chunk);
    }
  }
  const { result, error } = await running.then(
    value => ({ result: value, error: undefined }),
    (cause: unknown) => ({ result: undefined, error: cause }),
  );
  return {
    result,
    error,
    reported,
    requests: model.requests(),
    streamed,
    chunks,
  };
}

const MODES: Mode[] = ['run', 'stream', 'ui'];
const everyMode = MODES.flatMap(mode => [
  { mode, hasSchema: false },
  { mode, hasSchema: true },
]);
const withSchema = MODES.map(mode => ({ mode, hasSchema: true }));
const withoutSchema = MODES.map(mode => ({ mode, hasSchema: false }));

/** An answer that wrote a file, and then text that does not end. */
const LONG_ANSWER: Answer[] = [
  { text: 'First. ', calls: [write] },
  { text: 'Then', endless: true },
];

const abortOnDot =
  (abort: () => void): AgentEvents['onText'] =>
  text => {
    if (text === '.') abort();
  };

function losingLimiter(): ConcurrencyLimiter {
  let leases = 0;
  return {
    name: 'losing',
    acquire: () =>
      Promise.resolve({
        id: `lease-${(leases += 1)}`,
        workload: undefined,
        ttlMs: 600,
        renewAfterMs: 300,
      }),
    renew: () => Promise.resolve(undefined),
    release: () => Promise.resolve(),
  };
}

async function ownHandle(handle: {
  destroy(): Promise<void>;
}): Promise<Partial<RunOptionsBase>> {
  cleanups.push(() => handle.destroy());
  return Promise.resolve({ sandbox: handle as never });
}

describe('an interrupted run', { timeout: 30_000 }, () => {
  function expectInterrupted(
    { result, error, reported, chunks }: Awaited<ReturnType<typeof play>>,
    mode: Mode,
    type: 'cancelled' | 'timeout' | 'lease-lost',
  ) {
    expect(result).toBeUndefined();
    expect(getRunInterruption(error)?.type).toBe(type);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBe(error);
    expect(getRunUsage(error)).toBeDefined();
    if (mode === 'ui') {
      expect(chunks.at(-1)?.type).toBe('error');
      expect(chunks.map(chunk => chunk.type)).not.toContain('finish');
    }
  }

  describe.each([
    ['its own sandbox', {}],
    [
      'a live handle',
      { run: async () => ownHandle(await createVirtualSandbox()) },
    ],
    ['a lazy handle', { run: () => ownHandle(createLazySandbox()) }],
  ] satisfies [string, Scenario][])(
    'that was cancelled before the start, with %s',
    (_, scenario) => {
      it.each(everyMode)(
        'ends the same way: $mode, schema $hasSchema',
        async ({ mode, hasSchema }) => {
          const played = await play(
            { ...scenario, isAborted: true },
            mode,
            hasSchema,
          );
          expectInterrupted(played, mode, 'cancelled');
          expect(played.error).toBeInstanceOf(TurnError);
          expect((played.error as TurnError).cause).toBe(reason);
          expect(getRunUsage(played.error)?.totalTokens).toBe(0);
          expect(getRunInterruption(played.error)).toMatchObject({
            text: '',
            files: [],
          });
          expect(played.requests).toBe(0);
        },
      );
    },
  );

  it.each(everyMode)(
    'that was cancelled during its setup: $mode, schema $hasSchema',
    async ({ mode, hasSchema }) => {
      const played = await play(
        {
          onExtension: abort => {
            abort();
          },
        },
        mode,
        hasSchema,
      );
      expectInterrupted(played, mode, 'cancelled');
      expect((played.error as TurnError).cause).toBe(reason);
      expect(played.requests).toBe(0);
    },
  );

  it.each(everyMode)(
    'keeps its text, files and usage: $mode, schema $hasSchema',
    async ({ mode, hasSchema }) => {
      const played = await play(
        {
          answers: LONG_ANSWER,
          agent: abort => ({ events: { onText: abortOnDot(abort) } }),
        },
        mode,
        hasSchema,
      );
      expectInterrupted(played, mode, 'cancelled');
      const { error } = played;
      expect((error as TurnError).cause).toBe(reason);
      expect(getRunUsage(error)?.totalTokens).toBe(10);
      const interruption = getRunInterruption(error);
      expect(interruption?.text).toMatch(/^First\. Then\.+$/);
      if (mode === 'stream') expect(interruption?.text).toBe(played.streamed);
      expect(
        interruption?.files.map(file => [
          file.path,
          file.change,
          new TextDecoder().decode(file.bytes),
        ]),
      ).toEqual([['a.txt', 'create', 'a']]);
      // Loggers write the properties of an error out.
      expect(JSON.stringify(error)).not.toContain('First');
    },
  );

  it.each(
    everyMode.flatMap(mode => [
      { ...mode, tool: 'stops' },
      { ...mode, tool: 'goes on' },
    ]),
  )(
    'that was cancelled while a tool $tool: $mode, schema $hasSchema',
    async ({ mode, hasSchema, tool }) => {
      const played = await play(
        {
          answers: [{ text: 'First. ', calls: [write] }, { calls: [wait] }],
          agent: abort => ({
            tools: {
              wait: waitTool(async signal => {
                setTimeout(abort, 20);
                await aborted(signal);
                if (tool === 'stops') throw signal.reason;
                await sleep(100);
                return 'late';
              }),
            },
          }),
        },
        mode,
        hasSchema,
      );
      expectInterrupted(played, mode, 'cancelled');
      expect((played.error as TurnError).cause).toBe(reason);
      expect(getRunUsage(played.error)?.totalTokens).toBe(20);
      expect(getRunInterruption(played.error)).toMatchObject({
        text: 'First. ',
        files: [{ path: 'a.txt' }],
      });
      expect(played.requests).toBe(2);
    },
  );

  it.each(everyMode)(
    'that used up its timeoutMs: $mode, schema $hasSchema',
    async ({ mode, hasSchema }) => {
      const played = await play(
        { answers: LONG_ANSWER, run: () => ({ timeoutMs: 1_500 }) },
        mode,
        hasSchema,
      );
      expectInterrupted(played, mode, 'timeout');
      expect(getRunInterruption(played.error)?.text).toMatch(/^First\. Then/);
    },
  );

  it('does not take a timeout signal of the caller for its own timeoutMs', async () => {
    const played = await play(
      {
        answers: LONG_ANSWER,
        run: () => ({ signal: AbortSignal.timeout(1_000) }),
      },
      'run',
      false,
    );
    expectInterrupted(played, 'run', 'cancelled');
    expect((played.error as TurnError).cause).toMatchObject({
      name: 'TimeoutError',
    });
  });

  it.each(everyMode)(
    'that lost its concurrency slot: $mode, schema $hasSchema',
    async ({ mode, hasSchema }) => {
      const played = await play(
        {
          answers: LONG_ANSWER,
          agent: () => ({ concurrency: { limiter: losingLimiter() } }),
        },
        mode,
        hasSchema,
      );
      expectInterrupted(played, mode, 'lease-lost');
      expect(played.error).toBeInstanceOf(ConcurrencyLeaseLostError);
      expect(getRunUsage(played.error)?.totalTokens).toBe(10);
      expect(getRunInterruption(played.error)).toMatchObject({
        text: expect.stringMatching(/^First\. Then/) as string,
        files: [{ path: 'a.txt' }],
      });
    },
  );

  // The run and its place in the queue have a timer each for one deadline.
  it.each([
    ['the run', 0],
    ['the queue', 500],
  ])(
    'that used up its timeoutMs in the queue keeps its concurrency error, when %s notices first',
    async (_, delay) => {
      timers.delayNext = delay;
      const limiter: ConcurrencyLimiter = {
        ...losingLimiter(),
        acquire: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(signal.reason as Error);
            });
          }),
      };
      const played = await play(
        {
          agent: () => ({ concurrency: { limiter } }),
          run: () => ({ timeoutMs: 1_000 }),
        },
        'run',
        false,
      );
      expectInterrupted(played, 'run', 'timeout');
      expect(played.error).toBeInstanceOf(ConcurrencyTimeoutError);
      expect(played.requests).toBe(0);
    },
  );

  it('that was cancelled while it waits for a login', async () => {
    const played = await play(
      {
        agent: abort => {
          const pool: CredentialPool = {
            acquire: ({ signal }) =>
              new Promise((_resolve, reject) => {
                signal?.addEventListener('abort', () => {
                  reject(signal.reason as Error);
                });
                setTimeout(abort, 20);
              }),
          };
          return { credentials: { type: 'pool', pool } };
        },
      },
      'run',
      false,
    );
    expectInterrupted(played, 'run', 'cancelled');
    expect(played.error).toBeInstanceOf(TurnError);
    expect((played.error as TurnError).cause).toBe(reason);
  });

  it.each([true, false])(
    'never moves to another login, whatever the reason says: before the start %s',
    async isAborted => {
      const onCredentialFallback = vi.fn();
      const unauthorized = new Error('Unauthorized: the user signed out');
      const controller = new AbortController();
      if (isAborted) controller.abort(unauthorized);
      const played = await play(
        {
          answers: [{ text: 'Then', endless: true }],
          agent: () => ({
            credentials: [
              { type: 'apiKeys', keys: { local: 'one' } },
              { type: 'apiKeys', keys: { local: 'two' } },
            ],
            events: {
              onCredentialFallback,
              onText: () => {
                controller.abort(unauthorized);
              },
            },
          }),
          run: () => ({ signal: controller.signal }),
        },
        'run',
        false,
      );
      expectInterrupted(played, 'run', 'cancelled');
      expect((played.error as TurnError).cause).toBe(unauthorized);
      expect(onCredentialFallback).not.toHaveBeenCalled();
      expect(played.requests).toBe(isAborted ? 0 : 1);
    },
  );

  it.each(withSchema)(
    'that was cancelled before its result was valid: $mode',
    async ({ mode, hasSchema }) => {
      const played = await play(
        {
          answers: [{ text: 'First. ', calls: [submit] }],
          schema: abort =>
            z.object({ ok: z.boolean() }).refine(() => {
              abort();
              return Promise.resolve(true);
            }),
        },
        mode,
        hasSchema,
      );
      expectInterrupted(played, mode, 'cancelled');
      expect(getRunInterruption(played.error)?.text).toBe('First. ');
    },
  );

  it.each(withoutSchema)(
    'that was cancelled in onFinish: $mode',
    async ({ mode, hasSchema }) => {
      const played = await play(
        {
          answers: [{ text: 'All of it' }],
          agent: abort => ({ events: { onFinish: abort } }),
        },
        mode,
        hasSchema,
      );
      expectInterrupted(played, mode, 'cancelled');
      expect(getRunInterruption(played.error)?.text).toBe('All of it');
    },
  );
});

describe('a run that has its result', { timeout: 30_000 }, () => {
  it.each(withSchema)(
    'keeps it when the caller cancels later: $mode',
    async ({ mode, hasSchema }) => {
      const { result, reported, chunks } = await play(
        {
          answers: [{ text: 'First. ', calls: [wait, submit] }],
          agent: abort => ({
            tools: {
              wait: waitTool(async signal => {
                // Aborts once the submission is accepted.
                await aborted(signal);
                abort();
              }),
            },
          }),
        },
        mode,
        hasSchema,
      );
      expect(result).toMatchObject({ data: { ok: true }, text: 'First. ' });
      expect(reported).toEqual([]);
      if (mode === 'ui') expect(chunks.at(-1)?.type).toBe('finish');
    },
  );

  it.each(everyMode)(
    'keeps it when the caller cancels during the cleanup: $mode, schema $hasSchema',
    async ({ mode, hasSchema }) => {
      const disposed = vi.fn();
      const { result, reported } = await play(
        {
          answers: [
            { text: 'First. ', calls: [write] },
            hasSchema ? { calls: [submit] } : { text: 'Last.' },
          ],
          agent: abort => ({
            events: {
              onSandbox: event => {
                if (event.type !== 'disposed') return;
                disposed();
                abort();
              },
            },
          }),
        },
        mode,
        hasSchema,
      );
      expect(disposed).toHaveBeenCalledTimes(1);
      expect(result?.text).toBe(hasSchema ? 'First. ' : 'First. Last.');
      expect(result?.files).toMatchObject([{ path: 'a.txt' }]);
      expect(reported).toEqual([]);
    },
  );
});

describe('getRunInterruption', () => {
  it('returns nothing for other failures', async () => {
    const { error } = await play(
      { answers: [{ text: 'no result' }, { text: 'again' }] },
      'run',
      true,
    );
    expect(error).toMatchObject({ name: 'IncompleteResultError' });
    for (const value of [error, reason, new TurnError('x'), 'x', null]) {
      expect(getRunInterruption(value)).toBeUndefined();
    }
  });
});
