/**
 * Runs Pi's built-in `write` and `edit` tools through the real Pi agent loop
 * on a custom sandbox provider. A Pi extension registers a scripted in-process
 * provider that asks for the tool calls.
 */
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { describe, expect, it } from 'vitest';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';
import { createSandbox } from './sandbox-handle.js';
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

type TextWrite = Parameters<SandboxSession['writeTextFile']>[0];

/** Replace `writeTextFile`, also on the restricted view of the session. */
function overrideWrites<T extends object>(
  session: T,
  onWrite: (
    input: TextWrite,
    write: (input: TextWrite) => PromiseLike<void>,
  ) => Promise<void>,
): T {
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      if (property === 'restricted') {
        return () => overrideWrites(method() as object, onWrite);
      }
      return property === 'writeTextFile'
        ? (input: TextWrite) =>
            onWrite(input, method as (input: TextWrite) => PromiseLike<void>)
        : method;
    },
  });
}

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

/** Register `fake/model`, which makes each tool call in turn, then stops. */
function toolCallingProvider(
  toolCalls: readonly ToolCall[],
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
      streamSimple: (_model, context) => {
        const results = (
          context.messages as { role: string; content: unknown }[]
        ).filter(message => message.role === 'toolResult');
        const latest = results.at(-1);
        if (latest) toolResults.push(JSON.stringify(latest.content));
        const call = toolCalls[results.length];
        const reason = call ? 'toolUse' : 'stop';
        const stream = createAssistantMessageEventStream();
        stream.push({
          type: 'done',
          reason,
          message: {
            role: 'assistant',
            content: call
              ? [{ type: 'toolCall', id: `call-${results.length}`, ...call }]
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
});
