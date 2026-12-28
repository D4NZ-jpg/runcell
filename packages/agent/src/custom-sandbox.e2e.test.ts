/**
 * Runs Pi's built-in `write` and `edit` tools through the real Pi agent loop
 * on a custom sandbox provider. A Pi extension registers a scripted in-process
 * provider that asks for the tool calls.
 */
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { InMemoryFs, Sandbox as JustBash } from 'just-bash';
import { describe, expect, it, vi } from 'vitest';
import { createAgent } from './create-agent.js';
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
    await expect(
      agent.run({
        prompt: 'go',
        thread,
        files: Array.from({ length: 50 }, (_, index) => ({
          path: `dir${index}/file.txt`,
          text: `${index}`,
        })),
        signal: abort.signal,
      }),
    ).rejects.toThrow('caller left');
    expect(writes).toHaveLength(3);
    await expect(agent.run({ prompt: 'again', thread })).resolves.toMatchObject(
      {
        finishReason: 'stop',
      },
    );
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
