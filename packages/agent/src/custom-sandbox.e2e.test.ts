/**
 * Runs Pi's built-in `write` and `edit` tools through the real Pi agent loop
 * on a custom sandbox provider. A Pi extension registers a scripted in-process
 * provider that asks for the tool calls.
 */
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import path from 'node:path';
import { InMemoryFs, Sandbox as JustBash } from 'just-bash';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';
import {
  createSandbox,
  createVirtualSandbox,
  type Sandbox,
} from './sandbox-handle.js';
import { createSandboxProvider, type SandboxProvider } from './sandbox.js';
import { createThread } from './thread.js';

type SandboxSession = Awaited<ReturnType<SandboxProvider['createSession']>>;

/** Session methods that `@ai-sdk/provider-utils` added after the first release. */
const NEWER_SESSION_METHODS = ['stat', 'listDirectory', 'deleteFile'];

/** Hide the newer methods, as on a custom provider written before them. */
function withoutNewerMethods<T extends object>(session: T): T {
  return new Proxy(session, {
    has: (target, property) =>
      !NEWER_SESSION_METHODS.includes(String(property)) &&
      Reflect.has(target, property),
    get(target, property) {
      if (NEWER_SESSION_METHODS.includes(String(property))) return undefined;
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      return property === 'restricted'
        ? () => withoutNewerMethods(method() as object)
        : method;
    },
  });
}

function customProvider(
  wrap: (session: SandboxSession) => SandboxSession,
): SandboxProvider {
  const base = createSandboxProvider({ type: 'virtual' });
  return {
    specificationVersion: 'harness-sandbox-v1',
    providerId: 'custom-e2e',
    createSession: async options => wrap(await base.createSession(options)),
  };
}

/** Replace one method, also on the restricted view of the session. */
function overrideMethod<
  T extends object,
  Name extends 'readBinaryFile' | 'writeTextFile',
>(
  session: T,
  name: Name,
  replacement: (
    input: Parameters<SandboxSession[Name]>[0],
    original: (
      input: Parameters<SandboxSession[Name]>[0],
    ) => ReturnType<SandboxSession[Name]>,
  ) => ReturnType<SandboxSession[Name]>,
): T {
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      if (property === 'restricted') {
        return () => overrideMethod(method() as object, name, replacement);
      }
      return property === name
        ? (input: Parameters<SandboxSession[Name]>[0]) =>
            replacement(input, method as never)
        : method;
    },
  });
}

type TextWrite = Parameters<SandboxSession['writeTextFile']>[0];

function overrideWrites<T extends object>(
  session: T,
  onWrite: (
    input: TextWrite,
    write: (input: TextWrite) => PromiseLike<void>,
  ) => Promise<void>,
): T {
  return overrideMethod(session, 'writeTextFile', onWrite);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Drop `stderr` from command results, as a plain JavaScript provider may. */
function withoutStderr<T extends object>(session: T): T {
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      if (property === 'restricted') {
        return () => withoutStderr(method() as object);
      }
      if (property !== 'run') return method;
      return async (input: unknown) => {
        const { exitCode, stdout } = (await method(input)) as {
          exitCode: number;
          stdout: string;
        };
        return { exitCode, stdout };
      };
    },
  });
}

interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * Register `fake/model`, which makes each tool call in turn, then stops. The
 * calls of a nested list go into one message. `'hang'` never answers.
 */
function toolCallingProvider(
  steps: readonly (ToolCall | readonly ToolCall[] | 'hang')[],
  toolResults: string[],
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
        const messages = context.messages as {
          role: string;
          content: unknown;
        }[];
        const results = messages.filter(
          message => message.role === 'toolResult',
        );
        const latest = results.at(-1);
        if (latest) toolResults.push(JSON.stringify(latest.content));
        const stepIndex = messages.filter(
          message => message.role === 'assistant',
        ).length;
        const step = steps[stepIndex];
        const calls =
          step === undefined || step === 'hang' ? [] : [step].flat();
        const hangs = step === 'hang';
        const reason = hangs ? 'aborted' : step ? 'toolUse' : 'stop';
        const stream = createAssistantMessageEventStream();
        const message = {
          role: 'assistant',
          content: step
            ? calls.map((call, index) => ({
                type: 'toolCall',
                id: `call-${stepIndex}-${index}`,
                ...call,
              }))
            : [{ type: 'text', text: 'done' }],
          api: 'fake-api',
          provider: 'fake',
          model: 'model',
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: reason,
          timestamp: Date.now(),
        };
        const push = (event: object) => {
          stream.push(event as never);
        };
        if (hangs) {
          options?.signal?.addEventListener('abort', () => {
            push({ type: 'error', reason, error: message });
          });
          return stream;
        }
        if (!step) {
          const partial = { contentIndex: 0, partial: message };
          push({ type: 'start', partial: message });
          push({ type: 'text_start', ...partial });
          push({ type: 'text_delta', delta: 'done', ...partial });
          push({ type: 'text_end', content: 'done', ...partial });
        }
        push({ type: 'done', reason, message });
        return stream;
      },
    });
  };
}

describe('custom sandbox providers (end to end)', { timeout: 30_000 }, () => {
  it.each([
    ['without stat, listDirectory and deleteFile', withoutNewerMethods],
    ['with every session method', (session: SandboxSession) => session],
  ])('writes and edits files on a session %s', async (_name, wrap) => {
    const sandbox = await createSandbox({
      type: 'custom',
      provider: customProvider(wrap),
    });
    const toolResults: string[] = [];
    const changes: unknown[] = [];
    try {
      await sandbox.writeFile('existing.txt', 'one');
      const agent = createAgent({
        model: 'fake/model',
        pi: {
          extensions: [
            toolCallingProvider(
              [
                {
                  name: 'write',
                  arguments: { file_path: 'src/new.txt', content: 'one' },
                },
                {
                  name: 'edit',
                  arguments: {
                    file_path: 'existing.txt',
                    old_string: 'one',
                    new_string: 'two',
                  },
                },
              ],
              toolResults,
            ),
          ],
        },
      });
      await agent.run({
        prompt: 'go',
        sandbox,
        events: { onFileChange: change => changes.push(change) },
      });

      expect(toolResults).toEqual([
        expect.stringContaining('Wrote src/new.txt'),
        expect.stringContaining('Edited existing.txt'),
      ]);
      await expect(sandbox.readTextFile('src/new.txt')).resolves.toBe('one');
      await expect(sandbox.readTextFile('existing.txt')).resolves.toBe('two');
      expect(changes).toMatchObject([
        { path: 'src/new.txt', change: 'create' },
        { path: 'existing.txt', change: 'modify' },
      ]);
    } finally {
      await sandbox.destroy();
    }
  });

  it('runs the built-in tools when run returns no stderr', async () => {
    const sandbox = await createSandbox({
      type: 'custom',
      provider: customProvider(withoutStderr),
    });
    const toolResults: string[] = [];
    try {
      await createAgent({
        model: 'fake/model',
        pi: {
          extensions: [
            toolCallingProvider(
              [
                {
                  name: 'write',
                  arguments: { file_path: 'a.txt', content: 'one' },
                },
                {
                  name: 'edit',
                  arguments: {
                    file_path: 'a.txt',
                    old_string: 'one',
                    new_string: 'two',
                  },
                },
                { name: 'bash', arguments: { command: 'cat a.txt' } },
                { name: 'grep', arguments: { pattern: 'two' } },
                { name: 'find', arguments: { pattern: '*.txt' } },
              ],
              toolResults,
            ),
          ],
        },
      }).run({ prompt: 'go', sandbox });

      expect(toolResults).toEqual([
        expect.stringContaining('Wrote a.txt'),
        expect.stringContaining('Edited a.txt'),
        expect.stringContaining('two'),
        expect.stringContaining('a.txt:1:two'),
        expect.stringContaining('a.txt'),
      ]);
      expect(toolResults.join()).not.toContain('undefined');
    } finally {
      await sandbox.destroy();
    }
  });

  it('refuses to write to a directory before it changes anything', async () => {
    const writes: string[] = [];
    const sandbox = await createSandbox({
      type: 'custom',
      // Accepts any write, like a backend that would replace the directory.
      provider: customProvider(session =>
        overrideWrites(session, ({ path }) => {
          writes.push(path);
          return Promise.resolve();
        }),
      ),
    });
    const toolResults: string[] = [];
    try {
      await sandbox.exec('mkdir -p src');
      await createAgent({
        model: 'fake/model',
        pi: {
          extensions: [
            toolCallingProvider(
              [
                {
                  name: 'write',
                  arguments: { file_path: 'src', content: 'x' },
                },
              ],
              toolResults,
            ),
          ],
        },
      }).run({ prompt: 'go', sandbox });

      expect(toolResults).toHaveLength(1);
      expect(toolResults[0]).toMatch(/directory/i);
      expect(writes).toEqual([]);
    } finally {
      await sandbox.destroy();
    }
  });

  it('stops seeding files when the run is aborted', async () => {
    const abort = new AbortController();
    const writes: string[] = [];
    const toolResults: string[] = [];
    const agent = createAgent({
      model: 'fake/model',
      sandbox: {
        type: 'custom',
        provider: customProvider(session =>
          overrideWrites(session, async (input, write) => {
            writes.push(input.path);
            if (writes.length === 3) abort.abort(new Error('caller left'));
            await write(input);
          }),
        ),
      },
      pi: { extensions: [toolCallingProvider([], toolResults)] },
    });

    const thread = createThread();
    const failure = await agent
      .run({
        prompt: 'go',
        thread,
        files: Array.from({ length: 50 }, (_, index) => ({
          path: `dir${index}/file.txt`,
          text: `${index}`,
        })),
        signal: abort.signal,
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TurnError);
    expect(failure).toMatchObject({ cause: { message: 'caller left' } });
    expect(writes).toHaveLength(3);
    await expect(agent.run({ prompt: 'again', thread })).resolves.toMatchObject(
      {
        finishReason: 'stop',
      },
    );
  });

  it.each(['createSession', 'resumeSession'] as const)(
    'gives %s the abort signal and disposes a session that comes after it',
    async method => {
      const abort = new AbortController();
      const stop = new Error('caller left');
      const signals: (AbortSignal | undefined)[] = [];
      const destroy = vi.fn(() => Promise.resolve());
      const provider = customProvider(session =>
        Object.assign(session, { destroy }),
      );
      const open: SandboxProvider['createSession'] = async options => {
        signals.push(options?.abortSignal);
        abort.abort(stop);
        return provider.createSession({ sessionId: 'custom-sandbox' });
      };
      const agent = createAgent({
        model: 'fake/model',
        pi: { extensions: [toolCallingProvider([], [])] },
      });
      const thread = createThread();
      await agent.run({ prompt: 'one', thread });

      await expect(
        agent.run({
          prompt: 'two',
          sandbox: {
            type: 'custom',
            provider: { ...provider, [method]: open },
          },
          signal: abort.signal,
          ...(method === 'resumeSession'
            ? { thread, sessionId: 'custom-sandbox' }
            : {}),
        }),
      ).rejects.toMatchObject({ cause: stop });
      expect(signals.map(signal => signal?.aborted)).toEqual([true]);
      expect(destroy).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['the first write', 1, 'signal'],
    ['the last write', 3, 'signal'],
    ['the first write', 1, 'timeout'],
  ] as const)(
    'rejects with one reported TurnError when %s of %i meets the run %s',
    async (_, stopAt, by) => {
      const stop = new Error('caller left');
      const abort = new AbortController();
      let writes = 0;
      const agent = createAgent({
        model: 'fake/model',
        sandbox: {
          type: 'custom',
          provider: customProvider(session =>
            overrideWrites(session, async (input, write) => {
              writes += 1;
              if (writes === stopAt) {
                if (by === 'signal') abort.abort(stop);
                else await new Promise(resolve => setTimeout(resolve, 5_500));
              }
              await write(input);
            }),
          ),
        },
        pi: { extensions: [toolCallingProvider([], [])] },
      });
      const reported: unknown[] = [];

      const failure = await agent
        .run({
          prompt: 'go',
          files: ['a', 'b', 'c'].map(name => ({ path: name, text: name })),
          ...(by === 'signal'
            ? { signal: abort.signal }
            : { timeoutMs: 5_000 }),
          events: { onError: error => reported.push(error) },
        })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(TurnError);
      const { cause, usage } = failure as TurnError;
      if (by === 'signal') expect(cause).toBe(stop);
      else expect(cause).toMatchObject({ name: 'TimeoutError' });
      expect(usage).toMatchObject({ inputTokens: 0, outputTokens: 0 });
      expect(reported).toEqual([failure]);
      expect(reported[0]).toBe(failure);
    },
    30_000,
  );

  it('rejects with the error itself when seeding fails without an abort', async () => {
    const broken = new Error('disk full');
    const reported: unknown[] = [];
    const run = createAgent({
      model: 'fake/model',
      sandbox: {
        type: 'custom',
        provider: customProvider(session =>
          overrideWrites(session, () => Promise.reject(broken)),
        ),
      },
      pi: { extensions: [toolCallingProvider([], [])] },
      events: { onError: error => reported.push(error) },
    }).run({ prompt: 'go', files: [{ path: 'a', text: 'a' }] });

    await expect(run).rejects.toBe(broken);
    expect(reported).toEqual([]);
  });

  describe('concurrent file calls', () => {
    const seeds = Array.from({ length: 60 }, (_, index) => ({
      path: `src/f${index}.txt`,
      text: `${index}`,
    }));

    it.each([
      [undefined, 1],
      [16, 16],
    ])(
      'seeds files with maxConcurrentFileCalls %s, %i at once, and names that differ in case in order',
      async (maxConcurrentFileCalls, expectedPeak) => {
        let inFlight = 0;
        let peak = 0;
        const written: string[] = [];
        const sandbox = await createSandbox({
          type: 'custom',
          ...(maxConcurrentFileCalls !== undefined
            ? { maxConcurrentFileCalls }
            : {}),
          provider: customProvider(session =>
            overrideWrites(session, async (input, write) => {
              inFlight += 1;
              peak = Math.max(peak, inFlight);
              await sleep(input.content === 'old' ? 30 : 2);
              await write(input);
              written.push(input.content);
              inFlight -= 1;
            }),
          ),
        });
        try {
          await createAgent({
            model: 'fake/model',
            pi: { extensions: [toolCallingProvider([], [])] },
          }).run({
            prompt: 'go',
            sandbox,
            files: [
              { path: 'Note.txt', text: 'old' },
              ...seeds,
              { path: 'note.txt', text: 'last' },
            ],
          });
          expect(peak).toBe(expectedPeak);
          // One file on a case-insensitive filesystem, where the last one wins.
          expect(written.at(-1)).toBe('last');
          const { files } = await sandbox.snapshot();
          expect(
            Object.fromEntries(
              files.map(file => [
                file.path,
                Buffer.from(file.data, 'base64').toString(),
              ]),
            ),
          ).toEqual({
            'Note.txt': 'old',
            'note.txt': 'last',
            ...Object.fromEntries(seeds.map(file => [file.path, file.text])),
          });
        } finally {
          await sandbox.destroy();
        }
      },
    );

    it.each([
      [undefined, 1],
      [16, 16],
    ])(
      'syncs skills with maxConcurrentFileCalls %s, %i at once',
      async (maxConcurrentFileCalls, expectedPeak) => {
        let inFlight = 0;
        let peak = 0;
        const sandbox = await createSandbox({
          type: 'custom',
          ...(maxConcurrentFileCalls !== undefined
            ? { maxConcurrentFileCalls }
            : {}),
          provider: customProvider(session =>
            overrideMethod(session, 'readBinaryFile', async (input, read) => {
              inFlight += 1;
              peak = Math.max(peak, inFlight);
              await sleep(2);
              inFlight -= 1;
              return read(input);
            }),
          ),
        });
        try {
          for (let index = 0; index < 40; index += 1) {
            await sandbox.writeFile(
              `.agents/skills/s${index}/SKILL.md`,
              `---\nname: s${index}\ndescription: skill ${index}\n---\n`,
            );
          }
          await createAgent({
            model: 'fake/model',
            pi: { extensions: [toolCallingProvider([], [])] },
          }).run({ prompt: 'go', sandbox });
          expect(peak).toBe(expectedPeak);
        } finally {
          await sandbox.destroy();
        }
      },
    );

    it.each(['a dropped connection', 'an abort'])(
      'writes nothing after a run rejects because of %s while it seeds files',
      async cause => {
        const stop = new Error(cause);
        const abort = new AbortController();
        let started = 0;
        let settled = 0;
        const run = createAgent({
          model: 'fake/model',
          sandbox: {
            type: 'custom',
            maxConcurrentFileCalls: 16,
            provider: customProvider(session =>
              overrideWrites(session, async ({ path, content }, write) => {
                started += 1;
                const isTwentieth = started === 20;
                // Without the signal, like a provider that ignores it.
                await sleep(isTwentieth ? 1 : 15);
                try {
                  if (isTwentieth && cause === 'an abort') abort.abort(stop);
                  else if (isTwentieth) throw stop;
                  await write({ path, content });
                } finally {
                  settled += 1;
                }
              }),
            ),
          },
          pi: { extensions: [toolCallingProvider([], [])] },
        }).run({ prompt: 'go', files: seeds, signal: abort.signal });

        const failure = await run.catch((error: unknown) => error);
        const startedAtRejection = started;
        expect(settled).toBe(started);
        expect(started).toBeLessThan(seeds.length);
        if (cause === 'an abort') {
          expect(failure).toBeInstanceOf(TurnError);
          expect((failure as TurnError).cause).toBe(stop);
        } else {
          expect(failure).toBe(stop);
        }
        await sleep(40);
        expect(started).toBe(startedAtRejection);
      },
    );

    it('works by default with a provider that allows 8 requests at once', async () => {
      let inFlight = 0;
      async function limited<T>(call: () => PromiseLike<T>): Promise<T> {
        if (inFlight >= 8) throw new Error('429 too many requests');
        inFlight += 1;
        try {
          await sleep(1);
          return await call();
        } finally {
          inFlight -= 1;
        }
      }
      const sandbox = await createSandbox({
        type: 'custom',
        provider: customProvider(session =>
          overrideMethod(
            overrideWrites(session, (input, write) =>
              limited(() => write(input)),
            ),
            'readBinaryFile',
            (input, read) => limited(() => read(input)),
          ),
        ),
      });
      try {
        const agent = createAgent({
          model: 'fake/model',
          pi: { extensions: [toolCallingProvider([], [])] },
        });
        const skills = seeds.map((_, index) => ({
          path: `.agents/skills/s${index}/SKILL.md`,
          text: `---\nname: s${index}\ndescription: skill ${index}\n---\n`,
        }));
        await agent.run({
          prompt: 'go',
          sandbox,
          files: [...seeds, ...skills],
        });
        // Syncs the skills of the first run.
        await agent.run({ prompt: 'go', sandbox });
        const { files } = await sandbox.snapshot();
        expect(files).toHaveLength(120);
      } finally {
        await sandbox.destroy();
      }
    });

    /**
     * Seeds two names that differ in case, writes two files in turn, then sends text. Logs
     * the file calls on a provider with the default limit, and the events.
     */
    async function logDefaultRun(failingCall?: string) {
      const log: string[] = [];
      let failing = failingCall;
      const logged = async <T>(name: string, call: () => PromiseLike<T>) => {
        log.push(name);
        await sleep(5);
        if (name === failing) throw new Error('connection lost');
        const result = await call();
        log.push(`${name} done`);
        return result;
      };
      const sandbox = await createSandbox({
        type: 'custom',
        provider: customProvider(session =>
          overrideMethod(
            overrideWrites(session, (input, write) =>
              logged(`write ${path.basename(input.path)}`, () => write(input)),
            ),
            'readBinaryFile',
            (input, read) =>
              logged(`read ${path.basename(input.path)}`, () => read(input)),
          ),
        ),
      });
      try {
        const error = await createAgent({
          model: 'fake/model',
          pi: {
            extensions: [
              toolCallingProvider(
                [
                  {
                    name: 'write',
                    arguments: { file_path: 'x', content: 'x' },
                  },
                  {
                    name: 'write',
                    arguments: { file_path: 'y', content: 'y' },
                  },
                ],
                [],
              ),
            ],
          },
          events: {
            onText: text => log.push(`text ${text}`),
            onToolResult: result => log.push(`result ${result.id}`),
            onFileChange: file => log.push(`change ${file.path}`),
            onFinish: () => log.push('finish'),
          },
        })
          .run({
            prompt: 'go',
            sandbox,
            files: ['A', 'b', 'a', 'c'].map(name => ({
              path: name,
              text: name,
            })),
          })
          .then(
            () => undefined,
            (failure: unknown) => failure,
          );
        // The agent writes x and y while runcell handles the events before.
        const calls = log.filter(entry => !/^write [xy]/.test(entry));
        failing = undefined;
        const { files } = await sandbox.snapshot();
        return { calls, error, files: files.map(file => file.path) };
      } finally {
        await sandbox.destroy();
      }
    }

    it('makes the calls one after the other by default', async () => {
      const run = await logDefaultRun();
      expect(run.calls).toEqual([
        'write A',
        'write A done',
        'write b',
        'write b done',
        'write a',
        'write a done',
        'write c',
        'write c done',
        'read x',
        'read x done',
        'change x',
        'result call-0-0',
        'read y',
        'read y done',
        'change y',
        'result call-1-0',
        'text done',
        'finish',
      ]);
      expect(run.files).toEqual(['A', 'a', 'b', 'c', 'x', 'y']);
    });

    it('stops at a failed seed write by default', async () => {
      const run = await logDefaultRun('write b');
      expect(run.calls).toEqual(['write A', 'write A done', 'write b']);
      expect(run.error).toMatchObject({ message: 'connection lost' });
      expect(run.files).toEqual(['A']);
    });

    it('stops at a failed read of a changed file by default', async () => {
      const run = await logDefaultRun('read x');
      expect(run.calls.slice(8)).toEqual(['read x']);
      expect(run.error).toBeInstanceOf(TurnError);
      expect(run.error).toMatchObject({
        cause: { message: 'connection lost' },
      });
    });

    /**
     * An agent that makes the calls of `steps` on a provider with 16 file calls
     * at once by default, whose reads of files that a tool has written go through
     * `onReadBack`.
     */
    function createReadBackAgent(
      steps: Parameters<typeof toolCallingProvider>[0],
      onReadBack: (
        path: string,
        read: () => PromiseLike<Uint8Array | null>,
      ) => Promise<Uint8Array | null>,
      {
        maxConcurrentFileCalls = 16,
        tools,
        extensions = [],
      }: {
        maxConcurrentFileCalls?: number;
        tools?: Parameters<typeof createAgent>[0]['tools'];
        extensions?: ExtensionFactory[];
      } = {},
    ) {
      const written = new Set<string>();
      return createAgent({
        model: 'fake/model',
        sandbox: {
          type: 'custom',
          maxConcurrentFileCalls,
          provider: customProvider(session =>
            overrideMethod(
              overrideWrites(session, async (input, write) => {
                await write(input);
                written.add(input.path);
              }),
              'readBinaryFile',
              (input, read) =>
                written.has(input.path)
                  ? onReadBack(input.path, () => read(input))
                  : read(input),
            ),
          ),
        },
        tools,
        pi: { extensions: [toolCallingProvider(steps, []), ...extensions] },
      });
    }

    function runWithReadBack(
      steps: Parameters<typeof createReadBackAgent>[0],
      onReadBack: Parameters<typeof createReadBackAgent>[1],
      options: Pick<
        Parameters<ReturnType<typeof createAgent>['run']>[0],
        'events' | 'signal'
      > = {},
    ) {
      return createReadBackAgent(steps, onReadBack).run({
        prompt: 'go',
        ...options,
      });
    }

    const writeCall = (file_path: string, content: string): ToolCall => ({
      name: 'write',
      arguments: { file_path, content },
    });
    const writes = seeds
      .slice(0, 40)
      .map(file => writeCall(file.path, file.text));

    it('reads changed files back while the text streams, and resolves with all of them', async () => {
      let showText!: () => void;
      const textShown = new Promise<void>(resolve => {
        showText = resolve;
      });
      let inFlight = 0;
      let peak = 0;
      const order: string[] = [];
      const result = await runWithReadBack(
        [writes],
        async (_, read) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await textShown;
          inFlight -= 1;
          return read();
        },
        {
          events: {
            onText: () => {
              showText();
            },
            onFileChange: file => order.push(file.path),
            onFinish: () => order.push('finish'),
          },
        },
      );
      expect(peak).toBe(16);
      expect(result.files.map(file => file.path)).toEqual(order.slice(0, -1));
      expect(order.at(-1)).toBe('finish');
      expect(
        Object.fromEntries(
          result.files.map(file => [
            file.path,
            Buffer.from(file.bytes).toString(),
          ]),
        ),
      ).toEqual(
        Object.fromEntries(
          seeds.slice(0, 40).map(file => [file.path, file.text]),
        ),
      );
    });

    it('reports each changed file before the result of the write, without holding the text back', async () => {
      const order: string[] = [];
      await runWithReadBack(
        [writes],
        async (_, read) => {
          await sleep(20);
          return read();
        },
        {
          events: {
            onText: () => order.push('text'),
            onFileChange: file => order.push(file.path),
            onToolResult: result => order.push(result.id),
            onFinish: () => order.push('finish'),
          },
        },
      );
      writes.forEach((write, index) => {
        const changed = order.indexOf(String(write.arguments['file_path']));
        expect(changed).toBeGreaterThanOrEqual(0);
        expect(order.indexOf(`call-0-${index}`)).toBeGreaterThan(changed);
      });
      expect(order.indexOf('text')).toBeLessThan(order.indexOf('call-0-39'));
      expect(order.at(-1)).toBe('finish');
    });

    it('still reports onFinish when a read fails after an accepted submitResult', async () => {
      const finished: unknown[] = [];
      const result = await createReadBackAgent(
        [
          writeCall('note.txt', 'one'),
          { name: 'submitResult', arguments: { answer: 42 } },
        ],
        async () => {
          await sleep(100);
          throw new Error('connection lost');
        },
      ).run({
        prompt: 'go',
        schema: z.object({ answer: z.number() }),
        events: { onFinish: event => finished.push(event) },
      });
      expect(result.data).toEqual({ answer: 42 });
      expect(finished).toHaveLength(1);
    });

    it('keeps the other changed files when a read fails after an accepted submitResult', async () => {
      const finished: unknown[] = [];
      const result = await createReadBackAgent(
        [
          [writeCall('lost.txt', 'one'), writeCall('kept.txt', 'two')],
          { name: 'submitResult', arguments: { answer: 42 } },
        ],
        async (filePath, read) => {
          await sleep(filePath.endsWith('/lost.txt') ? 100 : 150);
          if (filePath.endsWith('/lost.txt'))
            throw new Error('connection lost');
          return read();
        },
      ).run({
        prompt: 'go',
        schema: z.object({ answer: z.number() }),
        events: { onFinish: event => finished.push(event) },
      });
      expect(result.data).toEqual({ answer: 42 });
      expect(result.files.map(file => file.path)).toEqual(['kept.txt']);
      expect(finished).toHaveLength(1);
    });

    it.each([1, 16])(
      'reports and reads nothing after the grace period of a submission with maxConcurrentFileCalls %i',
      async maxConcurrentFileCalls => {
        let accepted = false;
        let started = 0;
        let answer!: () => void;
        const answered = new Promise<void>(resolve => {
          answer = resolve;
        });
        const abort = new AbortController();
        const reported: string[] = [];
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const run = createReadBackAgent(
            [
              // More files than the limit, so that some reads are queued.
              writes.slice(0, 20),
              { name: 'submitResult', arguments: { answer: 42 } },
            ],
            // Ignores the signal and answers after the run.
            async () => {
              started += 1;
              await answered;
              return new Uint8Array([1]);
            },
            { maxConcurrentFileCalls },
          ).run({
            prompt: 'go',
            signal: abort.signal,
            schema: z.object({ answer: z.number() }).refine(() => {
              accepted = true;
              return true;
            }),
            events: {
              onFileChange: file => reported.push(file.path),
              onToolResult: result => reported.push(result.name),
              onFinish: () => reported.push('finish'),
            },
          });
          await vi.waitFor(() => {
            expect({ accepted, started }).toEqual({
              accepted: true,
              started: maxConcurrentFileCalls,
            });
          }, 20_000);
          abort.abort(new Error('caller left'));
          await vi.advanceTimersByTimeAsync(10_000);
          const { data, files } = await run;
          expect(data).toEqual({ answer: 42 });
          expect(files).toEqual([]);

          answer();
          await vi.advanceTimersByTimeAsync(100);
          await new Promise(resolve => setImmediate(resolve));
          expect(reported).toEqual(['finish']);
          expect(started).toBe(maxConcurrentFileCalls);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it('reports what the sandbox stored after several writes to one file', async () => {
      const seen: string[] = [];
      let reads = 0;
      const result = await runWithReadBack(
        ['one', 'two', 'three'].map(text => writeCall('note.txt', text)),
        async (_, read) => {
          reads += 1;
          const bytes = await read();
          // The first read answers last.
          await sleep(40 - reads * 10);
          return new TextEncoder().encode(
            `${Buffer.from(bytes ?? []).toString()} as stored`,
          );
        },
        {
          events: {
            onFileChange: file => seen.push(Buffer.from(file.bytes).toString()),
          },
        },
      );
      expect(seen).toHaveLength(3);
      expect(seen.at(-1)).toBe('three as stored');
      expect(result.files).toMatchObject([
        { path: 'note.txt', change: 'create' },
      ]);
      expect(Buffer.from(result.files[0]?.bytes ?? []).toString()).toBe(
        'three as stored',
      );
    });

    it('fails the run at once when a changed file cannot be read back', async () => {
      const lost = new Error('connection lost');
      const finished: unknown[] = [];
      const failure = await runWithReadBack(
        [writes, 'hang'],
        async (path, read) => {
          await sleep(5);
          if (path.endsWith('/f3.txt')) throw lost;
          return read();
        },
        { events: { onFinish: event => finished.push(event) } },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TurnError);
      expect((failure as TurnError).cause).toBe(lost);
      expect(finished).toEqual([]);
    });

    it.each([1, 16])(
      'accepts no submission after a failed read ended the turn, with maxConcurrentFileCalls %i',
      async maxConcurrentFileCalls => {
        const lost = new Error('connection lost');
        let startValidation!: () => void;
        const validating = new Promise<void>(resolve => {
          startValidation = resolve;
        });
        let endTurn!: () => void;
        const turnEnded = new Promise<void>(resolve => {
          endTurn = resolve;
        });
        const finished: unknown[] = [];
        const failure = await createReadBackAgent(
          [
            [
              { name: 'watchTurn', arguments: {} },
              writeCall('lost.txt', 'one'),
              { name: 'submitResult', arguments: { answer: 42 } },
            ],
          ],
          async () => {
            await validating;
            throw lost;
          },
          {
            maxConcurrentFileCalls,
            tools: {
              watchTurn: {
                description: 'Returns when the turn is aborted.',
                schema: z.object({}),
                execute: (_input, context) => {
                  context?.abortSignal.addEventListener('abort', endTurn);
                  return turnEnded;
                },
              },
            },
          },
        )
          .run({
            prompt: 'go',
            schema: z.object({ answer: z.number() }).refine(async () => {
              startValidation();
              await turnEnded;
              return true;
            }),
            events: { onFinish: event => finished.push(event) },
          })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(TurnError);
        expect((failure as TurnError).cause).toBe(lost);
        expect(finished).toEqual([]);
      },
    );

    it.each([1, 16])(
      'fails the run after a failed read while a Pi tool ignores the abort, with maxConcurrentFileCalls %i',
      async maxConcurrentFileCalls => {
        const lost = new Error('connection lost');
        let startTool!: () => void;
        const toolStarted = new Promise<void>(resolve => {
          startTool = resolve;
        });
        let inFlight = 0;
        const failure = await createReadBackAgent(
          [
            [writeCall('lost.txt', 'one'), writeCall('slow.txt', 'two')],
            { name: 'stuck', arguments: {} },
          ],
          async (filePath, read) => {
            inFlight += 1;
            try {
              // With a limit of 1 the stream waits for this read.
              if (maxConcurrentFileCalls > 1) await toolStarted;
              await sleep(filePath.endsWith('/lost.txt') ? 50 : 150);
              if (filePath.endsWith('/lost.txt')) throw lost;
              return await read();
            } finally {
              inFlight -= 1;
            }
          },
          {
            maxConcurrentFileCalls,
            extensions: [
              pi => {
                pi.registerTool({
                  name: 'stuck',
                  label: 'stuck',
                  description: 'Never returns.',
                  parameters: { type: 'object', properties: {} } as never,
                  execute: () => {
                    startTool();
                    return new Promise<never>(() => undefined);
                  },
                });
              },
            ],
          },
        )
          .run({ prompt: 'go' })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(TurnError);
        expect((failure as TurnError).cause).toBe(lost);
        // The reads that had started are over before the sandbox is disposed.
        expect(inFlight).toBe(0);
      },
      10_000,
    );

    it('keeps the interrupted conversation when the caller leaves during the read-back', async () => {
      const abort = new AbortController();
      const thread = createThread();
      const failure = await createReadBackAgent(
        [writeCall('note.txt', 'one'), 'hang'],
        () =>
          new Promise((_resolve, reject) => {
            abort.signal.addEventListener('abort', () => {
              reject(new Error('read aborted'));
            });
            setTimeout(() => {
              abort.abort(new Error('caller left'));
            }, 50);
          }),
      )
        .run({ prompt: 'go', thread, signal: abort.signal })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TurnError);

      const toolResults: string[] = [];
      await createAgent({
        model: 'fake/model',
        pi: { extensions: [toolCallingProvider([], toolResults)] },
      }).run({ prompt: 'go on', thread });
      expect(toolResults).toEqual([expect.stringContaining('Wrote note.txt')]);
    });

    it('rejects with the abort reason when the caller leaves during the read-back', async () => {
      const stop = new Error('caller left');
      const abort = new AbortController();
      let started = 0;
      const failure = await runWithReadBack(
        [writes],
        async (_, read) => {
          started += 1;
          if (started === 5) abort.abort(stop);
          await sleep(5);
          abort.signal.throwIfAborted();
          return read();
        },
        { signal: abort.signal },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TurnError);
      expect((failure as TurnError).cause).toBe(stop);
      expect(started).toBeLessThanOrEqual(16);
    });
  });
});

/** Run `hook` before every call of a method; `vi.restoreAllMocks` undoes it. */
function beforeEachCall(
  prototype: object,
  method: string,
  hook: (args: unknown[]) => void,
): void {
  type Method = (...args: unknown[]) => unknown;
  const methods = prototype as Record<string, Method>;
  const original = methods[method];
  if (!original) throw new Error(`no method ${method}`);
  vi.spyOn(methods, method).mockImplementation(function (
    this: unknown,
    ...args
  ) {
    hook(args);
    return Reflect.apply(original, this, args);
  });
}

describe('grep tool per sandbox type (end to end)', { timeout: 30_000 }, () => {
  /** The grep commands just-bash gets while Pi's grep tool searches a tree. */
  async function grepCommands(sandbox: Sandbox): Promise<{
    commands: string[];
    result: string | undefined;
  }> {
    const toolResults: string[] = [];
    try {
      for (let index = 0; index < 120; index += 1) {
        const name = `src/f${String(index).padStart(3, '0')}.ts`;
        await sandbox.writeFile(name, 'const value = 1;\n'.repeat(30));
      }
      const runCommand = vi.spyOn(JustBash.prototype, 'runCommand');
      const agent = createAgent({
        model: 'fake/model',
        pi: {
          extensions: [
            toolCallingProvider(
              [{ name: 'grep', arguments: { pattern: 'const' } }],
              toolResults,
            ),
          ],
        },
      });
      await agent.run({ prompt: 'go', sandbox });
      const calls = runCommand.mock.calls as unknown as [{ args?: string[] }][];
      const commands = calls
        .map(([input]) => input.args?.join(' ') ?? '')
        .filter(command => command.includes("grep '-r'"))
        // Every sandbox has its own workspace name.
        .map(command => command.replace(/pi-[0-9a-f-]{36}/g, 'pi-id'));
      return { commands, result: toolResults[0] };
    } finally {
      vi.restoreAllMocks();
      await sandbox.destroy();
    }
  }

  it('stops early in the virtual sandbox and nowhere else', async () => {
    const custom = await grepCommands(
      await createSandbox({
        type: 'custom',
        provider: customProvider(session => session),
      }),
    );
    expect(custom.commands).toHaveLength(1);
    expect(custom.commands[0]).toContain(
      "-e 'const' '.' /dev/null; grep_status",
    );

    for (const sandbox of [
      await createVirtualSandbox(),
      await createSandbox({ type: 'virtual' }),
    ]) {
      const virtual = await grepCommands(sandbox);
      expect(virtual.result).toBe(custom.result);
      expect(virtual.commands).toHaveLength(1);
      expect(virtual.commands[0]).toContain("'src/f000.ts' 'src/f001.ts'");
      expect(virtual.commands[0]).not.toContain('src/f050.ts');
    }

    // A caller's PATH may lead to another grep.
    const withPath = await grepCommands(
      await createVirtualSandbox({ env: { PATH: '/tools:/usr/bin:/bin' } }),
    );
    expect(withPath).toEqual(custom);
  });

  it.each([
    ['sample', 0],
    ['search of the first files', 1],
    ['search of the whole tree', 2],
  ])(
    'finishes and stores a grep when the caller aborts during the %s',
    async (_, abortedSearch) => {
      const sandbox = await createVirtualSandbox();
      const abort = new AbortController();
      const toolResults: string[] = [];
      const outputs: unknown[] = [];
      let searches = 0;
      try {
        for (let index = 0; index < 120; index += 1) {
          await sandbox.writeFile(`src/f${index}.ts`, 'const value = 1;\n');
        }
        await sandbox.writeFile('src/last.ts', 'const\n');
        beforeEachCall(JustBash.prototype, 'runCommand', args => {
          if (!JSON.stringify(args).includes("grep '-r'")) return;
          searches += 1;
          if (searches === abortedSearch) {
            abort.abort(new Error('caller left'));
          }
        });
        beforeEachCall(InMemoryFs.prototype, 'readFileBuffer', ([path]) => {
          if (abortedSearch === 0 && String(path).endsWith('.ts')) {
            abort.abort(new Error('caller left'));
          }
        });
        const agent = createAgent({
          model: 'fake/model',
          pi: {
            extensions: [
              toolCallingProvider(
                // The word is common, but only the last file matches.
                [{ name: 'grep', arguments: { pattern: 'const$', limit: 10 } }],
                toolResults,
              ),
            ],
          },
        });
        const thread = createThread();
        await expect(
          agent.run({
            prompt: 'go',
            sandbox,
            thread,
            signal: abort.signal,
            events: { onToolResult: ({ output }) => outputs.push(output) },
          }),
        ).rejects.toThrow('caller left');
        expect(searches).toBe(2);
        expect(outputs).toEqual(['src/last.ts:1:const']);

        // The next turn resumes the stored thread.
        await expect(
          agent.run({ prompt: 'again', sandbox, thread }),
        ).resolves.toMatchObject({ finishReason: 'stop' });
        expect(toolResults).toEqual([
          JSON.stringify([{ type: 'text', text: 'src/last.ts:1:const' }]),
        ]);
      } finally {
        vi.restoreAllMocks();
        await sandbox.destroy();
      }
    },
  );
});
