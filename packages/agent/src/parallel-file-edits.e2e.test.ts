/**
 * Several built-in `edit` and `write` calls in one assistant message, through
 * the real Pi agent loop, which runs them in parallel. A Pi extension registers
 * a scripted in-process provider, as in `custom-sandbox.e2e.test.ts`.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgent } from './create-agent.js';
import { createSandbox } from './sandbox-handle.js';
import { createThread } from './thread.js';
import {
  createSandboxProvider,
  type SandboxOption,
  type SandboxProvider,
} from './sandbox.js';

type SandboxSession = Awaited<ReturnType<SandboxProvider['createSession']>>;
type TextWrite = Parameters<SandboxSession['writeTextFile']>[0];
type BinaryRead = Parameters<SandboxSession['readBinaryFile']>[0];

interface FileHooks {
  onWrite: (input: TextWrite, write: () => PromiseLike<void>) => Promise<void>;
  /** Runs before each binary read; a throw fails the read. */
  onRead?: (input: BinaryRead) => void | Promise<void>;
}

interface ToolCall {
  name: 'edit' | 'write' | 'submitResult';
  arguments: Record<string, unknown>;
}

function edit(file_path: string, old_string: string, new_string: string) {
  return {
    name: 'edit',
    arguments: { file_path, old_string, new_string },
  } satisfies ToolCall;
}

function write(file_path: string, content: string) {
  return {
    name: 'write',
    arguments: { file_path, content },
  } satisfies ToolCall;
}

/** Register `fake/model`: one message with every tool call, then "done". */
function parallelCallsProvider(
  toolCalls: readonly ToolCall[],
): ExtensionFactory & { toolResults: string[] } {
  const toolResults: string[] = [];
  const factory: ExtensionFactory = pi => {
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
      streamSimple: (_model, context) => {
        const messages = context.messages as {
          role: string;
          content: { text?: string }[];
        }[];
        // A thread also sends the tool results of its earlier turns.
        const results = messages
          .slice(messages.map(message => message.role).lastIndexOf('user'))
          .filter(message => message.role === 'toolResult');
        toolResults.push(
          ...results.map(result => result.content[0]?.text ?? ''),
        );
        const reason = results.length === 0 ? 'toolUse' : 'stop';
        const stream = createAssistantMessageEventStream();
        stream.push({
          type: 'done',
          reason,
          message: {
            role: 'assistant',
            content:
              results.length === 0
                ? toolCalls.map((call, index) => ({
                    type: 'toolCall',
                    id: `call-${index}`,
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
          },
        } as never);
        return stream;
      },
    });
  };
  return Object.assign(factory, { toolResults });
}

/** Route file calls through `hooks`, also on the restricted view. */
function hookFiles<T extends object>(session: T, hooks: FileHooks): T {
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      switch (property) {
        case 'restricted':
          return () => hookFiles(method() as object, hooks);
        case 'writeTextFile':
          return (input: TextWrite) =>
            hooks.onWrite(input, () => method(input) as PromiseLike<void>);
        case 'readBinaryFile':
          return async (input: BinaryRead) => {
            await hooks.onRead?.(input);
            return await method(input);
          };
        default:
          return method;
      }
    },
  });
}

/** A custom sandbox whose tool writes go through `onWrite`. */
function customSandbox(
  onWrite: FileHooks['onWrite'],
  onRead?: FileHooks['onRead'],
): SandboxOption {
  const base = createSandboxProvider({ type: 'virtual' });
  return {
    type: 'custom',
    provider: {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'custom-e2e',
      createSession: async options =>
        hookFiles(await base.createSession(options), {
          onWrite,
          ...(onRead ? { onRead } : {}),
        }),
    },
  };
}

function makeGate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });
  return { open, opened };
}

const slowSandbox = () =>
  customSandbox(async (_input, write) => {
    await new Promise(resolve => setTimeout(resolve, 10));
    await write();
  });

function agentWith(provider: ExtensionFactory) {
  return createAgent({
    model: 'fake/model',
    credentials: { type: 'apiKeys', keys: { fake: 'x' } },
    pi: { extensions: [provider] },
  });
}

/** Run `toolCalls` in one message on a new sandbox seeded with `a.txt`. */
async function runToolCalls(
  option: SandboxOption,
  seed: string,
  toolCalls: readonly ToolCall[],
) {
  const provider = parallelCallsProvider(toolCalls);
  const sandbox = await createSandbox(option);
  const changes: string[] = [];
  const toolResultEvents: unknown[] = [];
  try {
    await sandbox.writeFile('a.txt', seed);
    const result = await agentWith(provider).run({
      prompt: 'go',
      sandbox,
      timeoutMs: 20_000,
      events: {
        onFileChange: change => changes.push(`${change.change} ${change.path}`),
        onToolResult: ({ output }) => toolResultEvents.push(output),
      },
    });
    return {
      text: await sandbox.readTextFile('a.txt'),
      files: Object.fromEntries(
        result.files.map(file => [
          file.path,
          Buffer.from(file.bytes).toString('utf8'),
        ]),
      ),
      toolResults: provider.toolResults,
      toolResultEvents,
      changes,
    };
  } finally {
    await sandbox.destroy();
  }
}

describe('parallel edits of one file (end to end)', { timeout: 60_000 }, () => {
  describe.each(['virtual', 'host', 'custom'] as const)(
    'on the %s sandbox',
    type => {
      async function run(seed: string, toolCalls: readonly ToolCall[]) {
        if (type === 'virtual') return runToolCalls('virtual', seed, toolCalls);
        if (type === 'custom') {
          return runToolCalls(slowSandbox(), seed, toolCalls);
        }
        const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-edits-'));
        try {
          const result = await runToolCalls(
            { type: 'host', isolation: 'external', rootDir },
            seed,
            toolCalls,
          );
          await expect(
            readFile(path.join(rootDir, 'a.txt'), 'utf8'),
          ).resolves.toBe(result.text);
          return result;
        } finally {
          await rm(rootDir, { recursive: true, force: true });
        }
      }

      it('keeps every edit and reports them in call order', async () => {
        const indexes = Array.from({ length: 16 }, (_, index) => index);
        const result = await run(
          indexes.map(index => `<${index}:old>`).join('\n'),
          indexes.map(index =>
            edit('a.txt', `<${index}:old>`, `<${index}:new>`),
          ),
        );

        const expected = indexes.map(index => `<${index}:new>`).join('\n');
        expect(result.text).toBe(expected);
        expect(result.files).toEqual({ 'a.txt': expected });
        const reported = indexes.map(() => 'Edited a.txt');
        expect(result.toolResults).toEqual(reported);
        expect(result.toolResultEvents).toEqual(reported);
        expect(result.changes).toEqual(indexes.map(() => 'modify a.txt'));
      });

      it('applies writes and edits in call order', async () => {
        const result = await run('seed', [
          write('a.txt', 'first'),
          write('a.txt', 'one two'),
          edit('a.txt', 'one', '1'),
          edit('a.txt', 'two', '2'),
        ]);

        expect(result.text).toBe('1 2');
        expect(result.toolResults).toEqual([
          'Wrote a.txt',
          'Wrote a.txt',
          'Edited a.txt',
          'Edited a.txt',
        ]);
      });

      it('reports an edit whose text an earlier edit removed, and goes on', async () => {
        const result = await run('one two', [
          edit('a.txt', 'one', '1'),
          edit('a.txt', 'one', 'lost'),
          edit('a.txt', 'two', '2'),
        ]);

        expect(result.text).toBe('1 2');
        expect(result.toolResults).toEqual([
          'Edited a.txt',
          'Text to replace was not found in a.txt',
          'Edited a.txt',
        ]);
        expect(result.changes).toEqual(['modify a.txt', 'modify a.txt']);
      });
    },
  );

  it('keeps the edits of two runs that share one sandbox', async () => {
    const sandbox = await createSandbox(slowSandbox());
    const indexes = Array.from({ length: 8 }, (_, index) => index);
    try {
      await sandbox.writeFile(
        'a.txt',
        ['x', 'y'].flatMap(run => indexes.map(i => `<${run}${i}:old>`)).join(),
      );
      await Promise.all(
        ['x', 'y'].map(run =>
          agentWith(
            parallelCallsProvider(
              indexes.map(i =>
                edit('a.txt', `<${run}${i}:old>`, `<${run}${i}:new>`),
              ),
            ),
          ).run({ prompt: 'go', sandbox, timeoutMs: 20_000 }),
        ),
      );

      await expect(sandbox.readTextFile('a.txt')).resolves.toBe(
        ['x', 'y'].flatMap(run => indexes.map(i => `<${run}${i}:new>`)).join(),
      );
    } finally {
      await sandbox.destroy();
    }
  });

  it('finishes queued edits when submitResult ends the turn', async () => {
    const sandbox = await createSandbox(slowSandbox());
    try {
      await sandbox.writeFile('a.txt', 'one two three');
      const result = await agentWith(
        parallelCallsProvider([
          edit('a.txt', 'one', '1'),
          edit('a.txt', 'two', '2'),
          edit('a.txt', 'three', '3'),
          { name: 'submitResult', arguments: { ok: true } },
        ]),
      ).run({
        prompt: 'go',
        sandbox,
        schema: z.object({ ok: z.boolean() }),
        timeoutMs: 20_000,
      });

      expect(result.data).toEqual({ ok: true });
      await expect(sandbox.readTextFile('a.txt')).resolves.toBe('1 2 3');
    } finally {
      await sandbox.destroy();
    }
  });

  it.each([
    { cut: 'the run times out', withThread: false },
    { cut: 'the run times out', withThread: true },
    { cut: 'a read-back fails', withThread: false },
    { cut: 'a read-back fails', withThread: true },
  ])(
    'finishes queued edits when $cut after submitResult (thread: $withThread)',
    async ({ cut, withThread }) => {
      const timeoutMs = 3_000;
      const timesOut = cut === 'the run times out';
      let startedAt = 0;
      let writes = 0;
      let readBacks = 0;
      const sandbox = await createSandbox(
        customSandbox(
          async (_input, write) => {
            writes += 1;
            // The seed is the first write, so two edits still wait here.
            const waitMs =
              timesOut && writes === 3
                ? startedAt + timeoutMs + 100 - Date.now()
                : 30;
            await new Promise(resolve => setTimeout(resolve, waitMs));
            await write();
          },
          ({ abortSignal }) => {
            // Only the read-back of a changed file passes a signal.
            if (!abortSignal) return;
            abortSignal.throwIfAborted();
            readBacks += 1;
            if (!timesOut && readBacks === 2) throw new Error('read failed');
          },
        ),
      );
      const thread = withThread ? createThread() : undefined;
      try {
        await sandbox.writeFile('a.txt', 'one two three four');
        startedAt = Date.now();
        const result = await agentWith(
          parallelCallsProvider([
            edit('a.txt', 'one', '1'),
            edit('a.txt', 'two', '2'),
            edit('a.txt', 'three', '3'),
            edit('a.txt', 'four', '4'),
            { name: 'submitResult', arguments: { ok: true } },
          ]),
        ).run({
          prompt: 'go',
          sandbox,
          schema: z.object({ ok: z.boolean() }),
          timeoutMs: timesOut ? timeoutMs : 20_000,
          ...(thread ? { thread } : {}),
        });

        expect(result.data).toEqual({ ok: true });
        expect(writes).toBe(5);
        await expect(sandbox.readTextFile('a.txt')).resolves.toBe('1 2 3 4');
        expect(
          result.files.map(file => Buffer.from(file.bytes).toString('utf8')),
        ).toEqual(['1 2 3 4']);

        await agentWith(
          parallelCallsProvider([
            edit('a.txt', '1', 'one'),
            edit('a.txt', '4', 'four'),
          ]),
        ).run({
          prompt: 'again',
          sandbox,
          timeoutMs: 20_000,
          ...(thread ? { thread } : {}),
        });
        expect(writes).toBe(7);
        await expect(sandbox.readTextFile('a.txt')).resolves.toBe(
          'one 2 3 four',
        );
      } finally {
        await sandbox.destroy();
      }
    },
  );

  describe.each([
    "another run's hung write",
    'its own hung write',
    'a hung read-back',
    'a hung read-back that ignores its signal',
  ])('an accepted submission behind %s', blocker => {
    const ownWrite = blocker === 'its own hung write';
    const otherRun = blocker === "another run's hung write";

    it.each(
      (['timeout', 'caller abort'] as const).flatMap(cut =>
        (['run', 'stream'] as const).flatMap(method =>
          [false, true].map(withThread => ({ cut, method, withThread })),
        ),
      ),
    )(
      'ends within the grace period after a $cut ($method, thread: $withThread)',
      async ({ cut, method, withThread }) => {
        const never = makeGate();
        const abort = new AbortController();
        const timeoutMs = 60_000;
        const writes: string[] = [];
        const changes: string[] = [];
        const unanswered = new Map<string, string>();
        let accepted = false;
        let hanging = false;
        const sandbox = await createSandbox(
          customSandbox(
            async ({ path: file, content }, write) => {
              const name = path.posix.basename(file);
              writes.push(`${name}: ${content}`);
              const hangs = otherRun
                ? content === 'other'
                : ownWrite && content === '1 two';
              if (hangs) {
                hanging = true;
                await never.opened;
              }
              await write();
            },
            async ({ abortSignal, path: file }) => {
              // Only the read-back of a changed file passes a signal.
              if (!abortSignal || ownWrite || otherRun) return;
              if (!file.endsWith('a.txt')) return;
              hanging = true;
              await new Promise<void>((resolve, reject) => {
                void never.opened.then(resolve);
                if (blocker.endsWith('ignores its signal')) return;
                abortSignal.addEventListener('abort', () => {
                  reject(abortSignal.reason as Error);
                });
              });
            },
          ),
        );
        await sandbox.writeFile('a.txt', 'one two');
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const thread = withThread ? createThread() : undefined;
        let other: Promise<unknown> | undefined;
        try {
          if (otherRun) {
            other = agentWith(
              parallelCallsProvider([write('a.txt', 'other')]),
            ).run({ prompt: 'go', sandbox });
            await vi.waitFor(() => {
              expect(hanging).toBe(true);
            }, 20_000);
          }

          const agent = agentWith(
            parallelCallsProvider([
              edit('a.txt', 'one', '1'),
              edit('a.txt', 'two', '2'),
              write('b.txt', 'b'),
              { name: 'submitResult', arguments: { ok: true } },
            ]),
          );
          const options = {
            prompt: 'go',
            sandbox,
            schema: z.object({ ok: z.boolean() }).refine(() => {
              accepted = true;
              return true;
            }),
            events: {
              onFileChange: ({ path: file }: { path: string }) =>
                changes.push(file),
              onToolCall: ({ id, name }: { id: string; name: string }) => {
                if (name !== 'fileChange') unanswered.set(id, name);
              },
              onToolResult: ({ id }: { id: string }) => unanswered.delete(id),
            },
            ...(cut === 'timeout' ? { timeoutMs } : { signal: abort.signal }),
            ...(thread ? { thread } : {}),
          };
          const startedAt = Date.now();
          let settledAt = 0;
          const start = async () => {
            if (method === 'run') return agent.run(options);
            const { textStream, result } = agent.stream(options);
            // The iterator has to end too.
            for await (const delta of textStream) expect(delta).toBe('');
            return result;
          };
          const result = start().finally(() => {
            settledAt = Date.now();
          });
          await vi.waitFor(() => {
            expect({ accepted, hanging }).toEqual({
              accepted: true,
              hanging: true,
            });
          }, 20_000);

          if (cut === 'timeout') {
            await vi.advanceTimersByTimeAsync(
              startedAt + timeoutMs - Date.now(),
            );
          } else {
            abort.abort(new Error('caller left'));
          }
          const cutAt = Date.now();
          await vi.advanceTimersByTimeAsync(9_900);
          expect(settledAt).toBe(0);
          await vi.waitFor(() => {
            expect(settledAt).toBeGreaterThan(0);
          }, 5_000);
          expect(settledAt - cutAt).toBeLessThan(11_000);

          const { data, files } = await result;
          expect(data).toEqual({ ok: true });
          expect(files.map(file => file.path)).toEqual(['b.txt']);
          // The calls that did not end, or whose result came after the hung
          // read-back, are the ones without a result.
          expect([...unanswered.values()]).toEqual(
            blocker.startsWith('a hung read-back')
              ? ['edit', 'edit', 'write']
              : ['edit', 'edit'],
          );

          // Neither the hung call nor a waiting edit goes on in the ended run.
          const writesAtEnd = [...writes];
          const changesAtEnd = [...changes];
          never.open();
          await other;
          await vi.advanceTimersByTimeAsync(100);
          await new Promise(resolve => setImmediate(resolve));
          expect(writes).toEqual(writesAtEnd);
          expect(changes).toEqual(changesAtEnd);

          if (thread) {
            vi.useRealTimers();
            await agentWith(
              parallelCallsProvider([write('c.txt', 'next')]),
            ).run({ prompt: 'again', sandbox, thread, timeoutMs: 20_000 });
            await expect(sandbox.readTextFile('c.txt')).resolves.toBe('next');
          }
        } finally {
          vi.useRealTimers();
          never.open();
          await sandbox.destroy();
        }
      },
    );
  });

  it.each([
    { title: 'many edits follow submitResult', submitFirst: true, hook: false },
    { title: 'a tool_call hook is slow', submitFirst: false, hook: true },
  ])(
    'gives no result for edits that the submission cancelled when $title',
    async ({ submitFirst, hook }) => {
      const indexes = Array.from({ length: 32 }, (_, index) => index);
      const seed = indexes.map(index => `<${index}:old>`).join();
      const edits = indexes.map(index =>
        edit('a.txt', `<${index}:old>`, `<${index}:new>`),
      );
      const submit: ToolCall = {
        name: 'submitResult',
        arguments: { ok: true },
      };
      const slowHook: ExtensionFactory = pi => {
        pi.on('tool_call', async () => {
          await new Promise(resolve => setTimeout(resolve, 5));
          return undefined;
        });
      };
      const calls: string[] = [];
      const results: unknown[] = [];
      const sandbox = await createSandbox('virtual');
      try {
        await sandbox.writeFile('a.txt', seed);
        const result = await createAgent({
          model: 'fake/model',
          credentials: { type: 'apiKeys', keys: { fake: 'x' } },
          pi: {
            extensions: [
              parallelCallsProvider(
                submitFirst ? [submit, ...edits] : [...edits, submit],
              ),
              ...(hook ? [slowHook] : []),
            ],
          },
        }).run({
          prompt: 'go',
          sandbox,
          schema: z.object({ ok: z.boolean() }),
          timeoutMs: 20_000,
          events: {
            onToolCall: ({ name }) => calls.push(name),
            onToolResult: ({ output }) => results.push(output),
          },
        });

        expect(result.data).toEqual({ ok: true });
        expect(calls).toEqual(indexes.map(() => 'edit'));
        expect(results).toEqual([]);
        expect(result.files).toEqual([]);
        await expect(sandbox.readTextFile('a.txt')).resolves.toBe(seed);
      } finally {
        await sandbox.destroy();
      }
    },
  );

  it('holds the edit of another run until the write of an aborted run ends', async () => {
    const abort = new AbortController();
    const heldWrite = makeGate();
    let writes = 0;
    const sandbox = await createSandbox(
      customSandbox(async (_input, write) => {
        writes += 1;
        if (writes === 2) {
          abort.abort(new Error('caller left'));
          await heldWrite.opened;
        }
        await write();
      }),
    );
    try {
      await sandbox.writeFile('a.txt', 'one two');
      let settled = false;
      const aborted = agentWith(
        parallelCallsProvider([edit('a.txt', 'one', '1')]),
      )
        .run({ prompt: 'go', sandbox, signal: abort.signal })
        .finally(() => {
          settled = true;
        });
      const rejected = expect(aborted).rejects.toThrow('caller left');
      await vi.waitFor(() => {
        expect(writes).toBe(2);
      }, 10_000);

      const next = agentWith(
        parallelCallsProvider([edit('a.txt', 'two', '2')]),
      ).run({ prompt: 'go', sandbox, timeoutMs: 20_000 });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      expect(writes).toBe(2);
      heldWrite.open();
      await Promise.all([rejected, next]);
      await expect(sandbox.readTextFile('a.txt')).resolves.toBe('1 2');
    } finally {
      heldWrite.open();
      await sandbox.destroy();
    }
  });

  it('does not queue behind a run with the same sessionId in another sandbox', async () => {
    const started = makeGate();
    const finish = makeGate();
    const run = (sandbox: SandboxOption) =>
      agentWith(parallelCallsProvider([write('a.txt', 'text')])).run({
        prompt: 'go',
        sandbox,
        sessionId: 'parallel-edits-shared-id',
        timeoutMs: 20_000,
      });
    const first = run(
      customSandbox(async (_input, write) => {
        started.open();
        await finish.opened;
        await write();
      }),
    );
    try {
      await started.opened;
      const second = await Promise.race([
        run(slowSandbox()),
        new Promise(resolve => setTimeout(resolve, 5_000, 'still waiting')),
      ]);
      expect(second).toMatchObject({ files: [{ path: 'a.txt' }] });
    } finally {
      finish.open();
      await first;
    }
  });

  it('does not start a queued edit after the run is aborted', async () => {
    const abort = new AbortController();
    const writes: string[] = [];
    const sandbox = await createSandbox(
      customSandbox(async (input, write) => {
        writes.push(input.content);
        if (writes.length === 2) {
          abort.abort(new Error('caller left'));
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        await write();
      }),
    );
    try {
      await sandbox.writeFile('a.txt', 'one two three');
      await expect(
        agentWith(
          parallelCallsProvider([
            edit('a.txt', 'one', '1'),
            edit('a.txt', 'two', '2'),
            edit('a.txt', 'three', '3'),
          ]),
        ).run({ prompt: 'go', sandbox, signal: abort.signal }),
      ).rejects.toThrow('caller left');

      // The seed is the first write and the edit in progress the second.
      expect(writes).toEqual(['one two three', '1 two three']);
      await expect(sandbox.readTextFile('a.txt')).resolves.toBe('1 two three');
    } finally {
      await sandbox.destroy();
    }
  });
});
