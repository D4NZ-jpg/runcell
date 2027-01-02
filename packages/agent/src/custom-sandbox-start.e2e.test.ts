/**
 * Runs with a `custom` sandbox whose option states its working directory, so
 * that the sandbox is created only when a tool needs it. Real Pi session and
 * real provider client; the model is a fake on this machine and the provider
 * counts what it does with in-memory sandboxes.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgent } from './create-agent.js';
import type { CredentialStore } from './credentials.js';
import { InvalidOptionError, TurnError } from './errors.js';
import { createPatchedJustBashSandboxSession } from './just-bash-env.js';
import { IndexedInMemoryFs } from './just-bash-indexed-fs.js';
import type { CustomSandboxOption, SandboxProvider } from './sandbox.js';
import type { SandboxEvent } from './sandbox-events.js';
import {
  createLazySandbox,
  createLazySandboxProvider,
  createSandbox,
  getLazySandboxInternals,
  type LazySandboxOptions,
} from './sandbox-handle.js';
import { createThread } from './thread.js';
import type { AgentOptions } from './types.js';

type Session = Awaited<ReturnType<SandboxProvider['createSession']>>;

interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** One answer of the model. `status` refuses the request. */
type Answer = string | ToolCall[] | { status: number };

interface ModelRequest {
  messages: { role: string; content: unknown }[];
}

const DIRECTORY = '/home/user';

const bash = (command: string): ToolCall => ({
  name: 'bash',
  arguments: { command },
});

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function startModel() {
  const requests: ModelRequest[] = [];
  const script: {
    answers: Answer[];
    /** Answers a request before `answers` does. */
    reply?: (request: ModelRequest) => Answer | undefined;
  } = { answers: [] };
  const chunk = (delta: object, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id: 'chunk',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'model',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (data: Buffer) => chunks.push(data));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const request = JSON.parse(body) as ModelRequest;
      requests.push(request);
      const id = requests.length;
      const answer =
        script.reply?.(request) ?? script.answers.shift() ?? 'done';
      if (typeof answer === 'object' && 'status' in answer) {
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"refused"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta =
        typeof answer === 'string'
          ? { role: 'assistant', content: answer }
          : {
              role: 'assistant',
              tool_calls: answer.map((call, index) => ({
                index,
                id: `call-${id}-${index}`,
                type: 'function',
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.arguments),
                },
              })),
            };
      const reason = typeof answer === 'string' ? 'stop' : 'tool_calls';
      res.end(chunk(delta) + chunk({}, reason) + 'data: [DONE]\n\n');
    });
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(
    () =>
      new Promise(resolve => {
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
  return { requests, script, extension };
}

interface ProviderBehavior {
  /** Awaited before a sandbox is created. An error fails the creation. */
  beforeCreate?: () => Promise<void> | void;
  /** One filesystem for all sandboxes. */
  shared?: IndexedInMemoryFs;
  withoutDestroy?: boolean;
  /** Awaited before a sandbox counts as destroyed. An error fails it. */
  beforeDestroy?: () => Promise<void> | void;
  onWrite?: () => Promise<void>;
}

/** A provider that records every call that costs or frees something. */
function createProvider(behavior: ProviderBehavior = {}) {
  const calls: { sessionId?: string; abortSignal?: AbortSignal }[] = [];
  const operations: string[] = [];
  const counts = { created: 0, destroyed: 0, stopped: 0 };
  const watch = <T extends object>(session: T): T =>
    new Proxy(session, {
      get(target, property) {
        if (property === 'destroy' || property === 'stop') {
          if (property === 'destroy' && behavior.withoutDestroy) {
            return undefined;
          }
          return async () => {
            await behavior.beforeDestroy?.();
            counts[property === 'stop' ? 'stopped' : 'destroyed'] += 1;
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== 'function') return value;
        const method = (value as (...args: unknown[]) => unknown).bind(target);
        if (property === 'restricted') return () => watch(method() as object);
        return async (...args: unknown[]) => {
          const input = args[0] as { command?: string; path?: string };
          operations.push(input.command ?? `${String(property)} ${input.path}`);
          if (String(property).startsWith('write')) await behavior.onWrite?.();
          return method(...args);
        };
      },
    });
  const provider: SandboxProvider = {
    specificationVersion: 'harness-sandbox-v1',
    providerId: 'counting',
    createSession: async (options = {}): Promise<Session> => {
      calls.push(options);
      await behavior.beforeCreate?.();
      const session = await createPatchedJustBashSandboxSession({
        fs: behavior.shared ?? new IndexedInMemoryFs(),
      });
      counts.created += 1;
      return watch(session);
    },
  };
  return { provider, calls, operations, counts };
}

let model: Awaited<ReturnType<typeof startModel>>;

beforeEach(async () => {
  model = await startModel();
});

function agentWith(
  provider: SandboxProvider,
  {
    sandbox,
    ...options
  }: Omit<Partial<AgentOptions>, 'sandbox'> & {
    sandbox?: Partial<CustomSandboxOption>;
  } = {},
) {
  return createAgent({
    model: 'local/model',
    pi: { extensions: [model.extension] },
    sandbox: {
      type: 'custom',
      provider,
      defaultWorkingDirectory: DIRECTORY,
      ...sandbox,
    },
    ...options,
  });
}

function createSignal() {
  let send!: () => void;
  const sent = new Promise<void>(resolve => {
    send = resolve;
  });
  return { send, sent };
}

const failureOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

describe(
  'a custom sandbox with a stated directory',
  { timeout: 60_000 },
  () => {
    it('is not created for a run that needs none', async () => {
      const { provider, calls } = createProvider();
      const lookup = {
        description: 'Look something up.',
        schema: z.object({}),
        execute: () => 'found',
      };
      model.script.answers = [[{ name: 'lookup', arguments: {} }], 'hello'];
      const result = await agentWith(provider, { tools: { lookup } }).run({
        prompt: 'go',
        files: [{ path: 'in.txt', text: 'in' }],
      });

      expect(result.text).toBe('hello');
      expect(calls).toHaveLength(0);
    });

    it('is created once for parallel tools, after which files are there', async () => {
      const { provider, calls, operations, counts } = createProvider();
      model.script.answers = [
        [
          bash('cat in.txt'),
          { name: 'write', arguments: { file_path: 'a.txt', content: 'a' } },
          { name: 'write', arguments: { file_path: 'b.txt', content: 'b' } },
        ],
        'done',
      ];
      const result = await agentWith(provider).run({
        prompt: 'go',
        files: [{ path: 'in.txt', text: 'in' }],
      });

      expect(result.files.map(file => file.path).sort()).toEqual([
        'a.txt',
        'b.txt',
      ]);
      expect(calls).toHaveLength(1);
      expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
      const seeded = operations.findIndex(name =>
        /^write.*in\.txt$/.test(name),
      );
      const used = operations.findIndex(name => name.includes('cat in.txt'));
      expect(seeded).toBeGreaterThan(-1);
      expect(used).toBeGreaterThan(seeded);
    });

    it.each([
      [
        'the option states no directory',
        { defaultWorkingDirectory: undefined },
      ],
      ['the caller names the session', {}],
    ])('is still created first when %s', async (reason, sandbox) => {
      const { provider, calls } = createProvider({
        beforeCreate: () => {
          expect(model.requests).toHaveLength(0);
        },
      });
      const controller = new AbortController();
      await agentWith(provider, {
        sandbox: sandbox,
      }).run({
        prompt: 'go',
        signal: controller.signal,
        ...(reason.includes('session') ? { sessionId: 'chat' } : {}),
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.abortSignal).toBeInstanceOf(AbortSignal);
    });

    it.each([
      [undefined, 1],
      [4, 4],
    ])(
      'seeds files with maxConcurrentFileCalls %s, %i at once',
      async (maxConcurrentFileCalls, expectedPeak) => {
        let active = 0;
        let peak = 0;
        const { provider, calls } = createProvider({
          onWrite: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise(resolve => setTimeout(resolve, 5));
            active -= 1;
          },
        });
        model.script.answers = [[bash('ls | wc -l')], 'done'];
        await agentWith(provider, {
          sandbox: maxConcurrentFileCalls ? { maxConcurrentFileCalls } : {},
        }).run({
          prompt: 'go',
          files: Array.from({ length: 12 }, (_, i) => ({
            path: `${i}.txt`,
            text: 'x',
          })),
        });

        expect(JSON.stringify(model.requests[1])).toContain('12');
        expect(calls).toHaveLength(1);
        expect(peak).toBe(expectedPeak);
      },
    );

    it('is created only for the turns of a thread that use it', async () => {
      const shared = new IndexedInMemoryFs();
      const { provider, counts, operations } = createProvider({ shared });
      const agent = agentWith(provider);
      const thread = createThread();
      for (const answers of [['one'], [[bash('echo two')], 'two'], ['three']]) {
        model.script.answers = answers;
        await agent.run({ prompt: 'go', thread });
      }

      expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
      const last = JSON.stringify(model.requests.at(-1));
      expect(last).toContain('one');
      expect(last).toContain('echo two');
      // Other runs can read the files of a shared sandbox.
      expect(shared.getAllPaths().join('\n')).not.toContain('.pi-sessions');
      expect(operations.join('\n')).not.toContain('.pi-sessions');
    });

    it('is created only by the nested agent that uses it', async () => {
      const { provider, counts } = createProvider();
      const child = agentWith(provider);
      const parent = agentWith(provider, {
        tools: {
          delegate: {
            description: 'Run an agent.',
            schema: z.object({ prompt: z.string() }),
            execute: async ({ prompt }: { prompt: string }) =>
              (await child.run({ prompt })).text,
          },
        },
      });
      const delegate = (prompt: string): ToolCall => ({
        name: 'delegate',
        arguments: { prompt },
      });
      model.script.reply = ({ messages }) => {
        if (messages.at(-1)?.role === 'tool') return 'done';
        const prompt = JSON.stringify(messages.at(-1)?.content);
        if (prompt.includes('use bash')) return [bash('echo hi')];
        if (prompt.includes('only talk')) return 'hi';
        return [delegate('only talk'), delegate('use bash')];
      };
      await parent.run({ prompt: 'go' });

      expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
    });

    it('is stopped when the provider has no destroy', async () => {
      const { provider, calls, counts } = createProvider({
        withoutDestroy: true,
      });
      const agent = agentWith(provider);
      await agent.run({ prompt: 'go' });
      model.script.answers = [[bash('echo hi')], 'done'];
      await agent.run({ prompt: 'go' });

      expect(calls).toHaveLength(1);
      expect(counts).toEqual({ created: 1, destroyed: 0, stopped: 1 });
    });

    describe('that cannot be used', () => {
      it('fails the run with the error of the provider', async () => {
        const quota = new Error('quota used up');
        const { provider } = createProvider({
          beforeCreate: () => {
            throw quota;
          },
        });
        const onError = vi.fn();
        const agent = agentWith(provider, { events: { onError } });
        expect((await agent.run({ prompt: 'go' })).text).toBe('done');

        model.script.answers = [[bash('echo hi')], 'done'];
        const error = await failureOf(agent.run({ prompt: 'go' }));
        expect(error).toBeInstanceOf(TurnError);
        expect((error as TurnError).cause).toBe(quota);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(model.requests).toHaveLength(2);
      });

      it('fails the run when it reports another directory', async () => {
        const { provider, counts } = createProvider();
        const agent = agentWith(provider, {
          sandbox: { defaultWorkingDirectory: '/elsewhere' },
        });
        model.script.reply = () => [bash('echo hi')];
        const error = await failureOf(agent.run({ prompt: 'go' }));

        expect(error).toBeInstanceOf(TurnError);
        const { cause } = error as TurnError;
        expect(cause).toBeInstanceOf(InvalidOptionError);
        expect((cause as Error).message).toContain(DIRECTORY);
        expect((cause as Error).message).toContain('/elsewhere');
        // Starting again would expect the same directory.
        expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
        expect(model.requests).toHaveLength(1);
      });

      it('creates one for the login that works, and blames no login for it', async () => {
        const store: CredentialStore = {
          withLock: async (_key, fn) => (await fn(undefined)).result,
        };
        const released: unknown[] = [];
        const { provider, calls } = createProvider({
          beforeCreate: () => {
            throw Object.assign(new Error('401 Unauthorized'), { status: 401 });
          },
        });
        const agent = agentWith(provider, {
          credentials: {
            type: 'pool',
            pool: {
              acquire: ({ triedKeys }) =>
                Promise.resolve({
                  key: `key-${triedKeys.length}`,
                  store,
                  release: ({ error }) => {
                    released.push(error);
                    return Promise.resolve(
                      error === undefined ? undefined : { retry: true },
                    );
                  },
                }),
            },
          },
        });
        model.script.answers = [
          { status: 401 },
          { status: 401 },
          [bash('echo hi')],
        ];
        const error = await failureOf(agent.run({ prompt: 'go' }));

        expect((error as Error).message).toContain('The sandbox did not start');
        expect(calls).toHaveLength(1);
        expect(released).toHaveLength(3);
        expect(released[2]).toBeUndefined();
      });
    });

    describe('when the run is cancelled', () => {
      it.each(['signal', 'timeoutMs'])(
        'is destroyed once it exists (%s)',
        async by => {
          const creating = createSignal();
          const mayCreate = createSignal();
          const { provider, calls, counts } = createProvider({
            beforeCreate: () => {
              creating.send();
              return mayCreate.sent;
            },
          });
          model.script.answers = [[bash('echo hi')], 'done'];
          const controller = new AbortController();
          const run = failureOf(
            agentWith(provider).run({
              prompt: 'go',
              ...(by === 'signal'
                ? { signal: controller.signal }
                : { timeoutMs: 2_000 }),
            }),
          );
          await creating.sent;
          controller.abort(new Error('The user left.'));

          // The run does not wait for the provider.
          expect(await run).toBeInstanceOf(TurnError);
          expect(counts.created).toBe(0);
          // An interrupted request could leave a sandbox that nothing knows of.
          expect(calls[0]?.abortSignal).toBeUndefined();

          mayCreate.send();
          await vi.waitFor(() => {
            expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
          }, 10_000);
        },
      );

      it('is not created when no tool asked for it', async () => {
        const { provider, calls } = createProvider();
        const controller = new AbortController();
        model.script.reply = () => {
          controller.abort(new Error('The user left.'));
          return [bash('echo hi')];
        };
        const run = agentWith(provider).run({
          prompt: 'go',
          signal: controller.signal,
        });

        expect(await failureOf(run)).toBeInstanceOf(TurnError);
        expect(calls).toHaveLength(0);
      });
    });
  },
);

/** Collects what `onSandbox` reports. */
const record = () => {
  const seen: SandboxEvent[] = [];
  return {
    seen,
    events: { onSandbox: (event: SandboxEvent) => void seen.push(event) },
    types: () => seen.map(event => event.type),
    last: () => seen.at(-1),
  };
};

describe('onSandbox', { timeout: 60_000 }, () => {
  it('reports nothing for a run that starts no sandbox', async () => {
    const { provider, calls } = createProvider();
    const { seen, events } = record();
    // Runcell answers this call from the file that the caller passed.
    const read = { name: 'read', arguments: { file_path: 'in.txt' } };
    model.script.answers = [[read], 'hello'];
    await agentWith(provider, { events }).run({
      prompt: 'go',
      files: [{ path: 'in.txt', text: 'in' }],
    });

    expect(calls).toHaveLength(0);
    expect(seen).toEqual([]);
  });

  it('reports the one lifetime of a sandbox that a run owns', async () => {
    const { provider } = createProvider();
    const { seen, events, types } = record();
    model.script.answers = [[bash('echo SECRET'), bash('true')], 'done'];
    await agentWith(provider, { events }).run({
      prompt: 'PROMPT',
      files: [{ path: 'private.txt', text: 'CONTENT' }],
    });

    expect(types()).toEqual(['starting', 'started', 'first-used', 'disposed']);
    expect(new Set(seen.map(event => event.sandboxId)).size).toBe(1);
    expect(new Set(seen.map(event => event.runId)).size).toBe(1);
    expect(seen[0]).toMatchObject({
      provider: 'custom',
      owner: 'run',
      runId: expect.any(String) as string,
    });
    expect(seen[1]).toMatchObject({ resumed: false });
    expect(seen[3]).toMatchObject({ outcome: 'destroyed', used: true });
    expect(JSON.stringify(seen)).not.toMatch(
      /SECRET|PROMPT|CONTENT|private|home|counting/,
    );
  });

  it('shows a sandbox that nothing used, without the id of its session', async () => {
    const { provider } = createProvider();
    const { seen, events, types } = record();
    model.script.answers = ['hello'];
    await agentWith(provider, { events }).run({
      prompt: 'go',
      sessionId: 'customer-42',
      files: [{ path: 'in.txt', text: 'in' }],
    });

    expect(types()).toEqual(['starting', 'started', 'disposed']);
    expect(seen[2]).toMatchObject({ outcome: 'destroyed', used: false });
    expect(JSON.stringify(seen)).not.toContain('customer-42');
  });

  it('reports the lifetime of a shared sandbox once, also to one listener', async () => {
    const { provider, counts } = createProvider();
    const { seen, events } = record();
    const sandbox = await createSandbox(
      { type: 'custom', provider },
      { events },
    );
    const agent = agentWith(provider, { events });
    model.script.answers = ['hello', [bash('true')], 'done'];
    await agent.run({ prompt: 'one', sandbox });
    await agent.run({ prompt: 'two', sandbox });
    expect(counts.destroyed).toBe(0);
    await sandbox.destroy();
    await sandbox.destroy();

    const runs = [...new Set(seen.map(event => event.runId))];
    expect(runs).toHaveLength(3);
    const [caller, one, two] = runs;
    expect(caller).toBeUndefined();
    expect(seen.map(event => [event.type, event.runId])).toEqual([
      ['starting', caller],
      ['started', caller],
      ['reused', one],
      ['released', one],
      ['reused', two],
      ['first-used', two],
      ['released', two],
      ['disposed', caller],
    ]);
    expect(new Set(seen.map(event => event.sandboxId)).size).toBe(1);
    expect(seen.every(event => event.owner === 'caller')).toBe(true);
    expect(seen.at(-1)).toMatchObject({ outcome: 'destroyed', used: true });
  });

  it('counts an operation of the caller on the handle as the first use', async () => {
    const { provider } = createProvider();
    const { seen, events, types } = record();
    const sandbox = await createSandbox(
      { type: 'custom', provider },
      { events },
    );
    expect(types()).toEqual(['starting', 'started']);
    await sandbox.writeFile('a.txt', 'a');
    await sandbox.readTextFile('a.txt');
    await sandbox.destroy();

    expect(types()).toEqual(['starting', 'started', 'first-used', 'disposed']);
    expect(seen[2]?.runId).toBeUndefined();
  });

  it('reports a failed start without the text of the error', async () => {
    const { provider } = createProvider({
      beforeCreate: () => {
        throw new Error('token=SECRET');
      },
    });
    const { seen, events, types } = record();
    model.script.answers = [[bash('true')], 'done'];
    const error = await failureOf(
      agentWith(provider, { events }).run({ prompt: 'go' }),
    );

    expect(error).toBeInstanceOf(TurnError);
    expect(types()).toEqual(['starting', 'start-failed']);
    expect(seen[1]).toMatchObject({ cancelled: false });
    expect(JSON.stringify(seen)).not.toContain('SECRET');
  });

  it('reports a sandbox that the provider creates after the run was aborted', async () => {
    const creating = createSignal();
    const create = createSignal();
    const { provider, counts } = createProvider({
      beforeCreate: () => {
        creating.send();
        return create.sent;
      },
    });
    const { events, types, last } = record();
    const controller = new AbortController();
    model.script.answers = [[bash('true')]];
    const run = failureOf(
      agentWith(provider, { events }).run({
        prompt: 'go',
        signal: controller.signal,
      }),
    );
    await creating.sent;
    controller.abort();
    expect(await run).toBeInstanceOf(TurnError);
    expect(types()).toEqual(['starting']);

    create.send();
    await vi.waitFor(() => {
      expect(last()).toMatchObject({
        type: 'disposed',
        outcome: 'destroyed',
        used: false,
      });
    });
    expect(types()).toEqual(['starting', 'started', 'disposed']);
    expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
  });

  it.each([
    ['stopped', { withoutDestroy: true }],
    [
      'unknown',
      {
        beforeDestroy: () => {
          throw new Error('token=SECRET');
        },
      },
    ],
  ])('reports the outcome %s of a disposal', async (outcome, behavior) => {
    const { provider } = createProvider(behavior);
    const { seen, events, last } = record();
    model.script.answers = [[bash('true')], 'done'];
    const result = await agentWith(provider, { events }).run({ prompt: 'go' });

    expect(result.text).toBe('done');
    expect(last()).toMatchObject({ type: 'disposed', outcome, used: true });
    expect(JSON.stringify(seen)).not.toContain('SECRET');
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('observer');
      },
    ],
    ['rejects', vi.fn().mockRejectedValue(new Error('observer'))],
  ])('does not change a run when the listener %s', async (_, onSandbox) => {
    const { provider, counts } = createProvider();
    const sandbox = await createSandbox(
      { type: 'custom', provider },
      { events: { onSandbox } },
    );
    model.script.answers = [[bash('echo a > a.txt')], 'one', [bash('true')]];
    const agent = agentWith(provider, { events: { onSandbox } });
    expect((await agent.run({ prompt: 'go', sandbox })).text).toBe('one');
    expect(await sandbox.readTextFile('a.txt')).toBe('a\n');
    await sandbox.destroy();
    expect((await agent.run({ prompt: 'go' })).text).toBe('done');
    expect(counts).toEqual({ created: 2, destroyed: 2, stopped: 0 });
  });

  it('reports to the listeners of the agent and of the run', async () => {
    const { provider } = createProvider();
    const [ofAgent, ofRun] = [record(), record()];
    model.script.answers = [[bash('true')], 'done'];
    await agentWith(provider, { events: ofAgent.events }).run({
      prompt: 'go',
      events: ofRun.events,
    });

    expect(ofRun.types()).toHaveLength(4);
    expect(ofRun.seen).toEqual(ofAgent.seen);
  });
});

describe('createLazySandbox', { timeout: 60_000 }, () => {
  const lazy = (provider: SandboxProvider, options?: LazySandboxOptions) =>
    createLazySandbox(
      { type: 'custom', provider, defaultWorkingDirectory: DIRECTORY },
      options,
    );
  const read = (file: string): ToolCall => ({
    name: 'read',
    arguments: { file_path: file },
  });

  it('starts nothing for text-only runs, nor when it is destroyed unused', async () => {
    const { provider, calls } = createProvider();
    const { seen, events } = record();
    const initialize = vi.fn();
    const sandbox = lazy(provider, { events, initialize });
    const agent = agentWith(provider, { events });
    const thread = createThread();
    model.script.answers = ['one', 'two'];
    expect((await agent.run({ prompt: 'a', sandbox, thread })).text).toBe(
      'one',
    );
    expect((await agent.run({ prompt: 'b', sandbox, thread })).text).toBe(
      'two',
    );
    expect(JSON.stringify(model.requests[1])).toContain('one');
    expect(sandbox.id).toBeUndefined();
    await sandbox.destroy();

    expect(calls).toHaveLength(0);
    expect(initialize).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
    await expect(sandbox.exec('true')).rejects.toThrow(
      new InvalidOptionError('Sandbox has been destroyed.'),
    );
    expect(calls).toHaveLength(0);
  });

  it('starts one sandbox for simultaneous runs and calls of the caller', async () => {
    const { provider, calls, counts } = createProvider();
    const { seen, events } = record();
    const initialize = vi.fn<NonNullable<LazySandboxOptions['initialize']>>(
      async workspace => {
        await workspace.writeFile('ready.txt', 'ready');
      },
    );
    const sandbox = lazy(provider, { events, initialize });
    const agent = agentWith(provider, { events });
    model.script.reply = request =>
      request.messages.some(message => message.role === 'tool')
        ? 'done'
        : [bash('cat ready.txt')];
    const [one, two, text] = await Promise.all([
      agent.run({ prompt: 'one', sandbox }),
      agent.run({ prompt: 'two', sandbox }),
      sandbox.readTextFile('ready.txt'),
    ]);

    expect([one.text, two.text, text]).toEqual(['done', 'done', 'ready']);
    const results = model.requests
      .flatMap(request => request.messages)
      .filter(message => message.role === 'tool');
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(JSON.stringify(result.content)).toContain('ready');
    }
    expect(calls).toHaveLength(1);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(sandbox.id).toEqual(expect.any(String));
    await sandbox.destroy();
    expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });

    const count = (type: SandboxEvent['type']) =>
      seen.filter(event => event.type === type).length;
    expect(new Set(seen.map(event => event.sandboxId)).size).toBe(1);
    expect(count('started')).toBe(1);
    expect(count('first-used')).toBe(1);
    expect(count('reused')).toBe(2);
    expect(count('released')).toBe(2);
    expect(count('disposed')).toBe(1);
  });

  it('starts early on request, and does not count the preparation as use', async () => {
    const { provider, calls } = createProvider();
    const { events, types, last } = record();
    const sandbox = lazy(provider, {
      events,
      initialize: workspace => workspace.writeFile('a.txt', 'a'),
    });
    await Promise.all([sandbox.start(), sandbox.start()]);
    await sandbox.start();

    expect(calls).toHaveLength(1);
    expect(sandbox.id).toEqual(expect.any(String));
    expect(types()).toEqual(['starting', 'started']);
    await sandbox.destroy();
    expect(last()).toMatchObject({ type: 'disposed', used: false });
  });

  it('keeps the files of a run that did not start it for later runs', async () => {
    const { provider, calls } = createProvider();
    const sandbox = lazy(provider, {
      initialize: async workspace => {
        await workspace.writeFile('in.txt', 'from initialize');
        await workspace.writeFile('other.txt', 'other');
      },
    });
    const agent = agentWith(provider);
    const bytes = new TextEncoder().encode('first');
    model.script.answers = ['hello', [read('in.txt')], 'seen'];
    await agent.run({
      prompt: 'one',
      sandbox,
      files: [{ path: 'in.txt', bytes }],
    });
    bytes.fill(0);
    await agent.run({ prompt: 'two', sandbox });
    expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain('first');
    expect(calls).toHaveLength(0);

    expect(await sandbox.readTextFile('in.txt')).toBe('first');
    expect(await sandbox.readTextFile('other.txt')).toBe('other');
    expect(calls).toHaveLength(1);
    await sandbox.destroy();
  });

  it('reads a file from the sandbox once another user has started it', async () => {
    const { provider } = createProvider();
    const sandbox = lazy(provider);
    model.script.answers = [[read('in.txt')], 'done'];
    const asked = createSignal();
    const answer = createSignal();
    const lookup = {
      description: 'Wait.',
      schema: z.object({}),
      execute: async () => {
        asked.send();
        await answer.sent;
        return 'ok';
      },
    };
    model.script.answers.unshift([{ name: 'lookup', arguments: {} }]);
    const run = agentWith(provider, { tools: { lookup } }).run({
      prompt: 'go',
      sandbox,
      files: [{ path: 'in.txt', text: 'old' }],
    });
    await asked.sent;
    await sandbox.writeFile('in.txt', 'new');
    answer.send();
    await run;

    const result = model.requests
      .at(-1)
      ?.messages.filter(message => message.role === 'tool')
      .at(-1);
    expect(JSON.stringify(result?.content)).toContain('new');
    await sandbox.destroy();
  });

  it('keeps the sandbox of a cancelled run for the next one', async () => {
    const creating = createSignal();
    const create = createSignal();
    const { provider, calls, counts } = createProvider({
      beforeCreate: () => {
        creating.send();
        return create.sent;
      },
    });
    const { seen, events } = record();
    const initialize = vi.fn();
    const sandbox = lazy(provider, { events, initialize });
    const agent = agentWith(provider, { events });
    const controller = new AbortController();
    model.script.answers = [[bash('true')], [bash('true')], 'done'];
    const run = failureOf(
      agent.run({ prompt: 'one', sandbox, signal: controller.signal }),
    );
    await creating.sent;
    controller.abort();
    expect(await run).toBeInstanceOf(TurnError);

    create.send();
    expect((await agent.run({ prompt: 'two', sandbox })).text).toBe('done');
    await sandbox.destroy();
    expect(calls).toHaveLength(1);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
    // The cancelled run never got the sandbox.
    expect(seen.map(event => event.type)).toEqual([
      'starting',
      'started',
      'reused',
      'first-used',
      'released',
      'disposed',
    ]);
  });

  it.each(['provider', 'initialize'])(
    'tries again after the %s failed, without leaving a sandbox',
    async source => {
      let failures = 1;
      const failOnce = () => {
        if (failures-- > 0) throw new Error('not now');
      };
      const { provider, calls, counts } = createProvider(
        source === 'provider' ? { beforeCreate: failOnce } : {},
      );
      const { seen, events } = record();
      const sandbox = lazy(provider, {
        events,
        initialize: () => {
          if (source === 'initialize') failOnce();
        },
      });
      const agent = agentWith(provider);
      model.script.answers = [[bash('true')], [bash('cat in.txt')], 'done'];
      const error = await failureOf(
        agent.run({
          prompt: 'one',
          sandbox,
          files: [{ path: 'in.txt', text: 'kept' }],
        }),
      );
      expect(error).toBeInstanceOf(TurnError);
      expect((error as Error).message).toContain('not now');
      expect(sandbox.id).toBeUndefined();
      expect(counts.created).toBe(counts.destroyed);

      await agent.run({ prompt: 'two', sandbox });
      expect(JSON.stringify(model.requests.at(-1))).toContain('kept');
      await sandbox.destroy();
      expect(calls).toHaveLength(2);
      expect(calls[0]?.sessionId).not.toBe(calls[1]?.sessionId);
      expect(counts.created).toBe(counts.destroyed);
      expect(new Set(seen.map(event => event.sandboxId)).size).toBe(2);
    },
  );

  it.each(['creation', 'initialize'])(
    'destroys a sandbox whose handle is destroyed during the %s',
    async phase => {
      const reached = createSignal();
      const go = createSignal();
      const { provider, counts } = createProvider(
        phase === 'creation'
          ? {
              beforeCreate: () => {
                reached.send();
                return go.sent;
              },
            }
          : {},
      );
      let signal: AbortSignal | undefined;
      const sandbox = lazy(provider, {
        initialize: (_, context) => {
          signal = context.signal;
          reached.send();
          // Ignores the signal and never ends.
          return new Promise(() => undefined);
        },
      });
      const use = failureOf(sandbox.exec('true'));
      await reached.sent;
      const destroyed = sandbox.destroy();
      go.send();
      await destroyed;

      expect(await use).toEqual(
        new InvalidOptionError('Sandbox has been destroyed.'),
      );
      if (phase === 'initialize') expect(signal?.aborted).toBe(true);
      expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
    },
  );

  it('repeats a cleanup that the provider did not confirm', async () => {
    let refuse = true;
    const { provider, counts } = createProvider({
      beforeDestroy: () => {
        if (refuse) throw new Error('unavailable');
      },
    });
    const sandbox = lazy(provider, {
      initialize: () => {
        throw new Error('broken');
      },
    });
    await expect(sandbox.start()).rejects.toThrow('broken');
    expect(counts).toMatchObject({ created: 1, destroyed: 0 });
    refuse = false;
    await sandbox.destroy();
    expect(counts).toMatchObject({ created: 1, destroyed: 1 });
  });

  it('rejects an initialize that waits for its own handle', async () => {
    const { provider, counts } = createProvider();
    const sandbox = lazy(provider, {
      initialize: async () => {
        await sandbox.exec('true');
      },
    });
    await expect(sandbox.start()).rejects.toThrow(/must use the sandbox/);
    expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
  });

  it('starts before the model when it cannot know the directory', async () => {
    const { provider, calls } = createProvider();
    const sandbox = createLazySandbox({ type: 'custom', provider });
    model.script.answers = ['hello'];
    await agentWith(provider).run({ prompt: 'go', sandbox });
    expect(calls).toHaveLength(1);
    expect(sandbox.id).toEqual(expect.any(String));
    await sandbox.destroy();
  });

  it('refuses a provider that reports another directory than stated', async () => {
    const { provider, counts } = createProvider();
    const sandbox = createLazySandbox({
      type: 'custom',
      provider,
      defaultWorkingDirectory: '/elsewhere',
    });
    model.script.answers = [[bash('true')]];
    const error = await failureOf(
      agentWith(provider).run({ prompt: 'go', sandbox }),
    );
    expect((error as Error).message).toContain('/elsewhere');
    expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
    await sandbox.destroy();
  });

  it('works with the virtual sandbox, in the directory that the model was told', async () => {
    const { events, types } = record();
    const sandbox = createLazySandbox('virtual', { events });
    const { provider } = createProvider();
    const agent = agentWith(provider);
    model.script.answers = ['hello', [bash('pwd; echo a > a.txt')], 'done'];
    await agent.run({ prompt: 'one', sandbox });
    expect(types()).toEqual([]);
    await agent.run({ prompt: 'two', sandbox });
    expect(await sandbox.readTextFile('a.txt')).toBe('a\n');

    const pwd = /\/home\/user\/pi-[\w-]+/;
    const told = pwd.exec(JSON.stringify(model.requests[0]))?.[0];
    const result = model.requests[2]?.messages.at(-1);
    expect(told).toBeDefined();
    expect(JSON.stringify(result?.content)).toContain(told);
    await sandbox.destroy();
  });

  it('does not start for a run that is already cancelled', async () => {
    const { provider, calls } = createProvider({
      beforeCreate: () => {
        throw new Error('not now');
      },
    });
    const internals = getLazySandboxInternals(
      createLazySandbox({ type: 'custom', provider }),
    );
    if (!internals) throw new Error('Expected a lazy handle.');
    const reason = new Error('cancelled');
    await expect(
      createLazySandboxProvider(internals).createSession({
        abortSignal: AbortSignal.abort(reason),
      }),
    ).rejects.toBe(reason);
    expect(calls).toHaveLength(0);
  });

  it('observes a failure of an initialize that destroys its handle', async () => {
    const { provider, counts } = createProvider();
    const sandbox = lazy(provider, {
      initialize: () => {
        void sandbox.destroy();
        return Promise.reject(new Error('late'));
      },
    });
    await expect(sandbox.start()).rejects.toThrow('has been destroyed');
    await sandbox.destroy();
    expect(counts).toEqual({ created: 1, destroyed: 1, stopped: 0 });
  });

  it('rejects an initialize that is not a function', () => {
    expect(() =>
      createLazySandbox('virtual', { initialize: 'x' as never }),
    ).toThrow(InvalidOptionError);
  });
});
