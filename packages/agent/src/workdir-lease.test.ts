/**
 * Working directory leases, mostly through the real Pi agent loop: a Pi
 * extension registers a scripted in-process provider, so the prompt, the tools,
 * the sandbox, and the process-wide `fs` routing are the ones production uses.
 */
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { createPatchedJustBashSandboxSession } from './just-bash-env.js';
import { createSandbox, createVirtualSandbox } from './sandbox-handle.js';
import {
  createSandboxProvider,
  predictableWorkDirCheck,
  type SandboxProvider,
} from './sandbox.js';
import { createThread, threadFromJSON, type ThreadState } from './thread.js';
import { leaseThreadWorkDir, leaseWorkDir } from './workdir-lease.js';

vi.mock('./just-bash-env.js', async importOriginal => {
  const original = await importOriginal<typeof import('./just-bash-env.js')>();
  return {
    ...original,
    createPatchedJustBashSandboxSession: vi.fn(
      original.createPatchedJustBashSandboxSession,
    ),
  };
});

const { createPatchedJustBashSandboxSession: createSandboxSession } =
  await vi.importActual<typeof import('./just-bash-env.js')>(
    './just-bash-env.js',
  );

const SESSION_NAMED_DIR = /^\/home\/user\/pi-[0-9a-f-]{36}$/;

function leasedNames(): string[] {
  const store = globalThis as Record<symbol, Set<string> | undefined>;
  return [...(store[Symbol.for('runcell.workdir-leases.v1')] ?? [])];
}

interface ToolCall {
  tool: string;
  arguments: Record<string, unknown>;
}

type Reply =
  | { text: string }
  | ToolCall
  | { tools: ToolCall[] }
  | { error: string }
  | 'hang';

interface ProviderRequest {
  cwd: string;
  /** The newest user message. */
  prompt: string;
  /** Text of every tool result so far. */
  toolResults: string[];
  /** Every user and assistant text, oldest first. */
  history: string[];
  /** The whole request context, serialized. */
  raw: string;
}

/** Answers a request. A promise holds the request open until it settles. */
type Script = (request: ProviderRequest) => Reply | Promise<Reply>;

function assistantMessage(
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

function contentText(content: unknown): string {
  return typeof content === 'string'
    ? content
    : (content as { text?: string }[]).map(part => part.text ?? '').join('');
}

/** Register `fake/model`, recording each request and answering with `script`. */
function fakeProvider(
  requests: ProviderRequest[],
  script: Script,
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
        const request: ProviderRequest = {
          // Pi keeps the system prompts of earlier thread turns in the history.
          cwd:
            [
              ...JSON.stringify(context)
                .replaceAll('\\n', '\n')
                .matchAll(/<cwd>\s*(\S+)\s*<\/cwd>/g),
            ].at(-1)?.[1] ?? 'missing',
          prompt: contentText(
            messages.filter(m => m.role === 'user').at(-1)?.content,
          ),
          toolResults: messages
            .filter(m => m.role === 'toolResult')
            .map(m => contentText(m.content)),
          history: messages
            .filter(m => m.role === 'user' || m.role === 'assistant')
            .map(m => contentText(m.content))
            .filter(text => text !== ''),
          raw: JSON.stringify(context),
        };
        requests.push(request);
        const scripted = script(request);
        const stream = createAssistantMessageEventStream();
        const push = (event: unknown) => {
          stream.push(event as never);
        };
        const answer = (reply: Reply) => {
          if (options?.signal?.aborted || reply === 'hang') return;
          if ('error' in reply) {
            push({
              type: 'error',
              reason: 'error',
              error: assistantMessage([], 'error', reply.error),
            });
          } else if ('text' in reply) {
            const partial = assistantMessage(
              [{ type: 'text', text: '' }],
              'stop',
            );
            push({ type: 'start', partial });
            push({
              type: 'text_delta',
              contentIndex: 0,
              delta: reply.text,
              partial,
            });
            push({
              type: 'done',
              reason: 'stop',
              message: assistantMessage(
                [{ type: 'text', text: reply.text }],
                'stop',
              ),
            });
          } else {
            push({
              type: 'done',
              reason: 'toolUse',
              message: assistantMessage(
                ('tools' in reply ? reply.tools : [reply]).map((call, i) => ({
                  type: 'toolCall',
                  id: `call-${requests.length}-${i}`,
                  name: call.tool,
                  arguments: call.arguments,
                })),
                'toolUse',
              ),
            });
          }
        };
        const timer = setTimeout(() => {
          void Promise.resolve(scripted).then(answer);
        }, 5);
        options?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          push({
            type: 'error',
            reason: 'aborted',
            error: assistantMessage([], 'aborted', 'Request was aborted'),
          });
        });
        return stream;
      },
    });
  };
}

const done = (): Reply => ({ text: 'done' });

/** List the workspace once, then finish. */
const listFiles = ({ toolResults }: ProviderRequest): Reply =>
  toolResults.length === 0
    ? { tool: 'bash', arguments: { command: 'pwd; ls' } }
    : { text: toolResults.join('\n') };

function setup(
  script: Script = done,
  options: Partial<Parameters<typeof createAgent>[0]> = {},
) {
  const requests: ProviderRequest[] = [];
  const agent = createAgent({
    model: 'fake/model',
    pi: { extensions: [fakeProvider(requests, script)] },
    ...options,
  });
  return { agent, requests, cwds: () => requests.map(r => r.cwd) };
}

describe('leaseWorkDir', () => {
  it('numbers names only while an earlier lease is live', () => {
    const first = leaseWorkDir(undefined);
    const second = leaseWorkDir(undefined);
    const third = leaseWorkDir(undefined);
    expect([first.name, second.name, third.name]).toEqual([
      'pi_workspace',
      'pi_workspace-2',
      'pi_workspace-3',
    ]);
    second.release();
    const reused = leaseWorkDir(undefined);
    expect(reused.name).toBe('pi_workspace-2');
    for (const lease of [first, reused, third]) lease.release();
    expect(leasedNames()).toEqual([]);
  });

  it('ignores a second release once another run holds the name', () => {
    const first = leaseWorkDir(undefined);
    first.release();
    const second = leaseWorkDir(undefined);
    first.release();
    expect(leasedNames()).toEqual([second.name]);
    second.release();
  });

  it('never puts the conversation id in the name', () => {
    for (const id of ['../../etc', 'user@example.com', '', 'a'.repeat(5_000)]) {
      const lease = leaseWorkDir(id);
      expect(lease.name).toMatch(/^pi_[0-9a-f]{16}$/);
      lease.release();
    }
  });

  it('shares one table between copies of the module', async () => {
    const first = leaseWorkDir('chat');
    vi.resetModules();
    const copy = await import('./workdir-lease.js');
    expect(copy.leaseWorkDir).not.toBe(leaseWorkDir);
    const second = copy.leaseWorkDir('chat');
    expect(second.name).toBe(`${first.name}-2`);
    first.release();
    second.release();
  });
});

describe('names that are taken in the sandbox', () => {
  it('skips them', () => {
    const lease = leaseWorkDir(undefined, name => name === 'pi_workspace');
    expect(lease.name).toBe('pi_workspace-2');
    lease.release();
    const stored = 'pi_0123456789abcdef';
    const thread = leaseThreadWorkDir(stored, name => name === stored);
    expect(thread.name).toMatch(/^pi_[0-9a-f]{16}$/);
    expect(thread.name).not.toBe(stored);
    thread.release();
  });

  it.each([
    [{ type: 'host', rootDir: '/no/root', isolation: 'external' }, true],
    [{ type: 'vercel', runtime: 'node24' }, true],
    [{ type: 'vercel', source: { type: 'snapshot', snapshotId: 's' } }, false],
    [{ type: 'vercel', source: { type: 'git', url: 'u' } }, false],
    [{ type: 'vercel', mounts: { '/vercel/sandbox/data': {} } }, false],
    [{ type: 'vercel', image: 'vercel/sandbox/node:24' }, true],
    [{ type: 'vercel', image: 'my-repo:v1' }, false],
    [{ type: 'vercel', image: 'other/vercel/sandbox/node:24' }, false],
    [{ type: 'vercel', image: 'vcr.vercel.com/my-team/app/repo:v1' }, false],
    [{ type: 'vercel', template: { identity: 't' } }, false],
    [{ type: 'vercel', image: 'vercel/sandbox/node:24', template: {} }, false],
  ] as const)('%j can use a predictable name: %s', (config, expected) => {
    expect(predictableWorkDirCheck(config) !== undefined).toBe(expected);
  });

  it.each([
    [
      { type: 'host', rootDir: '/no/root', isolation: 'external' },
      ['/no/root/pi_workspace', '/workspace/pi_workspace'],
    ],
    [{ type: 'vercel' }, ['/vercel/sandbox/pi_workspace']],
  ] as const)('looks for them on this host for %j', (config, paths) => {
    for (const existing of paths) {
      const exists = vi
        .spyOn(fs, 'existsSync')
        .mockImplementation(file => file === existing);
      try {
        const isTaken = predictableWorkDirCheck(config);
        expect(isTaken?.('pi_workspace')).toBe(true);
        expect(isTaken?.('pi_workspace-2')).toBe(false);
      } finally {
        exists.mockRestore();
      }
    }
  });
});

describe('leaseThreadWorkDir', () => {
  const stored = 'pi_0123456789abcdef';

  it('takes the stored name, or a new one while a live run holds it', () => {
    const first = leaseThreadWorkDir(stored);
    const second = leaseThreadWorkDir(stored);
    expect(first.name).toBe(stored);
    expect(second.name).toMatch(/^pi_[0-9a-f]{16}$/);
    expect(second.name).not.toBe(stored);
    first.release();
    const again = leaseThreadWorkDir(stored);
    expect(again.name).toBe(stored);
    for (const lease of [second, again]) lease.release();
    expect(leasedNames()).toEqual([]);
  });

  it.each([
    undefined,
    null,
    7,
    '',
    '..',
    '/etc',
    `../${stored}`,
    `${stored}/..`,
    `${stored}\n`,
    `${stored}-2`,
    stored.toUpperCase(),
    'pi_workspace',
    `pi-${stored}`,
  ])('never uses the stored name %j', name => {
    const lease = leaseThreadWorkDir(name);
    expect(lease.name).toMatch(/^pi_[0-9a-f]{16}$/);
    expect(lease.name).not.toBe(name);
    lease.release();
  });
});

describe('stable working directory', { timeout: 60_000 }, () => {
  beforeEach(() => {
    expect(leasedNames()).toEqual([]);
  });
  afterEach(() => {
    expect(leasedNames()).toEqual([]);
  });

  it('gives sequential runs one directory and a clean workspace', async () => {
    const { agent, cwds } = setup(listFiles);
    const first = await agent.run({
      prompt: 'one',
      files: [{ path: 'first.txt', text: 'x' }],
    });
    const second = await agent.run({ prompt: 'two' });
    expect(new Set(cwds())).toEqual(new Set(['/home/user/pi_workspace']));
    expect(first.text).toContain('first.txt');
    expect(second.text).not.toContain('first.txt');
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  it('names the directory after the conversation in a messages chat', async () => {
    const { agent, cwds } = setup();
    const messages = [{ role: 'user' as const, content: 'hi' }];
    await agent.run({ messages, conversationId: 'tenant:1' });
    await agent.run({ messages, conversationId: 'tenant:1' });
    await agent.run({ messages, conversationId: 'tenant:2' });
    const [first, again, other] = cwds();
    expect(first).toMatch(/^\/home\/user\/pi_[0-9a-f]{16}$/);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it.each([
    ['without a conversation id', undefined],
    ['with one conversation id', 'same'],
  ])('isolates concurrent runs %s', async (_name, conversationId) => {
    const { agent, requests } = setup(listFiles);
    const results = await Promise.all(
      [1, 2, 3, 4].map(n =>
        agent.run({
          prompt: `run ${n}`,
          files: [{ path: `own${n}.txt`, text: 'x' }],
          ...(conversationId ? { conversationId } : {}),
        }),
      ),
    );
    const dirs = results.map((result, i) => {
      const cwd = requests.find(r => r.prompt.includes(`run ${i + 1}`))?.cwd;
      expect(result.text).toContain(cwd);
      expect(result.text.match(/own\d\.txt/g)).toEqual([`own${i + 1}.txt`]);
      return cwd;
    });
    expect(new Set(dirs).size).toBe(4);
  });

  it('gives an agent called from a tool its own directory', async () => {
    const inner = setup(listFiles);
    const outer = setup(
      ({ toolResults }) =>
        toolResults.length === 0
          ? { tool: 'delegate', arguments: {} }
          : toolResults.length === 1
            ? { tool: 'bash', arguments: { command: 'pwd; ls' } }
            : { text: toolResults.slice(1).join('\n') },
      {
        tools: {
          delegate: {
            description: 'Ask another agent.',
            schema: z.object({}),
            execute: async () =>
              (
                await inner.agent.run({
                  prompt: 'inner',
                  files: [{ path: 'inner.txt', text: 'x' }],
                })
              ).text,
          },
        },
      },
    );
    const result = await outer.agent.run({
      prompt: 'outer',
      files: [{ path: 'outer.txt', text: 'x' }],
    });
    expect(new Set(outer.cwds())).toEqual(new Set(['/home/user/pi_workspace']));
    expect(new Set(inner.cwds())).toEqual(
      new Set(['/home/user/pi_workspace-2']),
    );
    expect(result.text).toContain('outer.txt');
    expect(result.text).not.toContain('inner.txt');
  });

  it('cannot collide with an explicit session id', async () => {
    const { agent, cwds } = setup(listFiles);
    await Promise.all([
      agent.run({ prompt: 'leased' }),
      agent.run({ prompt: 'explicit', sessionId: 'workspace' }),
    ]);
    expect(new Set(cwds())).toEqual(
      new Set(['/home/user/pi_workspace', '/home/user/pi-workspace']),
    );
  });

  it('keeps session-named directories for custom providers and caller-owned sandboxes', async () => {
    const { agent, cwds } = setup();
    const sandbox = await createVirtualSandbox();
    try {
      await agent.run({
        prompt: 'custom',
        sandbox: {
          type: 'custom',
          provider: createSandboxProvider({ type: 'virtual' }),
        },
      });
      await agent.run({ prompt: 'owned', sandbox });
      await agent.run({ prompt: 'owned again', sandbox });
    } finally {
      await sandbox.destroy();
    }
    const [custom, owned, ownedAgain] = cwds();
    for (const cwd of [custom, owned]) {
      expect(cwd).toMatch(SESSION_NAMED_DIR);
    }
    expect(ownedAgain).toBe(owned);
  });

  it('gives sequential runs in a host root one directory', async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-workdir-'));
    try {
      const { agent, cwds } = setup(done, {
        sandbox: { type: 'host', rootDir, isolation: 'external' },
      });
      await agent.run({ prompt: 'one' });
      await agent.run({ prompt: 'two' });
      expect(cwds()).toEqual([
        '/workspace/pi_workspace',
        '/workspace/pi_workspace',
      ]);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  describe('releases the name', () => {
    async function expectReleased() {
      expect(leasedNames()).toEqual([]);
      const { agent, cwds } = setup();
      await agent.run({ prompt: 'after' });
      expect(cwds()).toEqual(['/home/user/pi_workspace']);
    }

    it('after a provider error', async () => {
      const { agent } = setup(() => ({ error: '400 invalid_request_error' }));
      await expect(agent.run({ prompt: 'go' })).rejects.toThrow('400');
      await expectReleased();
    });

    it('after an abort in the middle of a turn', async () => {
      const controller = new AbortController();
      const { agent } = setup(() => {
        setTimeout(() => {
          controller.abort();
        }, 10);
        return 'hang';
      });
      await expect(
        agent.run({ prompt: 'go', signal: controller.signal }),
      ).rejects.toThrow();
      await expectReleased();
    });

    it('after an abort during a file write, without touching the next run', async () => {
      const controller = new AbortController();
      const write = (content: string) => ({
        tool: 'write',
        arguments: { file_path: 'shared.txt', content },
      });
      const aborted = setup(() => {
        setTimeout(() => {
          controller.abort();
        }, 6);
        return write('aborted run');
      });
      await expect(
        aborted.agent.run({ prompt: 'go', signal: controller.signal }),
      ).rejects.toThrow();
      const next = setup(({ toolResults }) =>
        toolResults.length === 0
          ? { tool: 'bash', arguments: { command: 'ls; echo listed' } }
          : toolResults.length === 1
            ? write('next run')
            : toolResults.length === 2
              ? { tool: 'bash', arguments: { command: 'cat shared.txt' } }
              : { text: `${toolResults[0]}|${toolResults[2]}` },
      );
      const { text } = await next.agent.run({ prompt: 'go' });
      const [listing, content] = text.split('|');
      expect(listing).toContain('listed');
      expect(listing).not.toContain('shared.txt');
      expect(content).toContain('next run');
      await expectReleased();
    });

    it('after a pre-aborted signal', async () => {
      const { agent, requests } = setup();
      await expect(
        agent.run({ prompt: 'go', signal: AbortSignal.abort() }),
      ).rejects.toThrow();
      expect(requests).toEqual([]);
      await expectReleased();
    });

    it('after a timeout', async () => {
      const { agent } = setup(() => 'hang');
      await expect(
        agent.run({ prompt: 'go', timeoutMs: 1_500 }),
      ).rejects.toThrow();
      await expectReleased();
    });

    it('after an unknown model', async () => {
      const { agent } = setup(done, { model: 'fake/missing' });
      await expect(agent.run({ prompt: 'go' })).rejects.toThrow(
        'Unknown model',
      );
      await expectReleased();
    });

    it('after the sandbox fails to start', async () => {
      vi.mocked(createPatchedJustBashSandboxSession).mockRejectedValueOnce(
        new Error('sandbox start failed'),
      );
      const { agent } = setup();
      await expect(agent.run({ prompt: 'go' })).rejects.toThrow(
        'sandbox start failed',
      );
      await expectReleased();
    });
  });
});

const LEASED_DIR = /^\/home\/user\/pi_[0-9a-f]{16}$/;

describe('thread working directory', { timeout: 60_000 }, () => {
  afterEach(() => {
    expect(leasedNames()).toEqual([]);
  });

  /** Answers prompt `x` with `re: x`. */
  const echo = ({ prompt }: ProviderRequest): Reply => ({
    text: `re: ${prompt}`,
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(settle => {
      resolve = settle;
    });
    return { promise, resolve };
  }

  /** A stored thread, as a chat server loads it on each request. */
  const reload = (thread: { toJSON(): ThreadState }) =>
    threadFromJSON(JSON.parse(JSON.stringify(thread.toJSON())) as ThreadState);

  const copies = [
    [
      'a thread and its clone()',
      (t: ReturnType<typeof createThread>) => t.clone(),
    ],
    ['two threadFromJSON copies', reload],
  ] as const;

  it.each(copies)(
    'keeps %s apart when both start together',
    async (_name, copy) => {
      const { agent, requests } = setup(echo);
      const a = createThread();
      await agent.run({ prompt: 'base', thread: a });
      const b = copy(a);
      const [first, second] = await Promise.all([
        agent.run({
          prompt: 'a1',
          thread: a,
          files: [{ path: 'AGENTS.md', text: 'rules-for-a' }],
        }),
        agent.run({
          prompt: 'b1',
          thread: b,
          files: [{ path: 'AGENTS.md', text: 'rules-for-b' }],
        }),
      ]);
      expect(second.sessionId).not.toBe(first.sessionId);
      const sent = (prompt: string) => requests.find(r => r.prompt === prompt);
      expect(sent('a1')?.raw).toContain('rules-for-a');
      expect(sent('a1')?.raw).not.toContain('rules-for-b');
      expect(sent('b1')?.raw).toContain('rules-for-b');
      expect(sent('b1')?.raw).not.toContain('rules-for-a');
      expect(sent('b1')?.cwd).not.toBe(sent('a1')?.cwd);

      await agent.run({ prompt: 'a2', thread: a });
      await agent.run({ prompt: 'b2', thread: b });
      expect(sent('a2')?.history).toEqual([
        'base',
        're: base',
        'a1',
        're: a1',
        'a2',
      ]);
      expect(sent('b2')?.history).toEqual([
        'base',
        're: base',
        'b1',
        're: b1',
        'b2',
      ]);
    },
  );

  it.each(copies)(
    'keeps %s apart when one starts in the middle of the other',
    async (_name, copy) => {
      const bFinished = deferred();
      const aAppended = deferred();
      const { agent, requests } = setup(async request => {
        if (request.prompt !== 'a1') return echo(request);
        if (request.toolResults.length === 0) {
          return { tool: 'bash', arguments: { command: 'echo from-a' } };
        }
        aAppended.resolve();
        await bFinished.promise;
        return echo(request);
      });
      const a = createThread();
      await agent.run({ prompt: 'base', thread: a });
      const b = copy(a);
      const runA = agent.run({ prompt: 'a1', thread: a });
      await aAppended.promise;
      await agent.run({ prompt: 'b1', thread: b });
      bFinished.resolve();
      await runA;

      await agent.run({ prompt: 'a2', thread: a });
      await agent.run({ prompt: 'b2', thread: b });
      const last = (prompt: string) =>
        requests.filter(r => r.prompt === prompt).at(-1);
      expect(last('a2')?.history).toEqual([
        'base',
        're: base',
        'a1',
        're: a1',
        'a2',
      ]);
      expect(last('a2')?.toolResults.join()).toContain('from-a');
      expect(last('b2')?.history).toEqual([
        'base',
        're: base',
        'b1',
        're: b1',
        'b2',
      ]);
      expect(last('b2')?.toolResults).toEqual([]);
    },
  );

  it("never resumes or destroys the caller's sandbox from a later run", async () => {
    const base = createSandboxProvider({ type: 'virtual' });
    type Session = Awaited<ReturnType<SandboxProvider['createSession']>>;
    const live = new Map<string, Session>();
    const resumed: string[] = [];
    const destroyed: string[] = [];
    const start = async (sessionId: string) => {
      const session = await base.createSession({ sessionId });
      const tracked = new Proxy(session, {
        get(target, prop) {
          if (prop === 'destroy' || prop === 'stop') {
            return async () => {
              destroyed.push(sessionId);
              live.delete(sessionId);
              await target.destroy();
            };
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        },
      });
      live.set(sessionId, tracked);
      return tracked;
    };
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'named-sandboxes',
      createSession: options => start(options?.sessionId ?? 'unnamed'),
      resumeSession: ({ sessionId }) => {
        resumed.push(sessionId);
        const existing = live.get(sessionId);
        return existing ? Promise.resolve(existing) : start(sessionId);
      },
    };
    const { agent, requests } = setup(echo, {
      sandbox: { type: 'custom', provider },
    });
    const sandbox = await createSandbox({ type: 'custom', provider });
    const [ownedId] = live.keys();
    const thread = createThread();
    await agent.run({ prompt: 'one', thread, sandbox });
    await agent.run({ prompt: 'two', thread });

    expect(resumed).toHaveLength(1);
    expect(resumed).not.toContain(ownedId);
    expect(destroyed).not.toContain(ownedId);
    expect((await sandbox.exec('echo alive')).stdout).toContain('alive');
    // The second run's directory is new, so its messages state the directory.
    expect(
      requests
        .at(-1)
        ?.history.map(text => text.replace(/\n\n<cwd>[^<]*<\/cwd>$/, '')),
    ).toEqual(['one', 're: one', 'two']);
    await sandbox.destroy();
  });

  it('sends each turn as an extension of the turn before it', async () => {
    const { agent, requests, cwds } = setup(echo);
    const thread = createThread();
    const sessionIds = new Set<string>();
    for (const prompt of ['one', 'two', 'three']) {
      sessionIds.add((await agent.run({ prompt, thread })).sessionId);
    }
    expect(cwds()[0]).toMatch(LEASED_DIR);
    expect(new Set(cwds()).size).toBe(1);
    expect(sessionIds.size).toBe(3);
    const messages = requests.map(
      r => (JSON.parse(r.raw) as { messages: unknown[] }).messages,
    );
    for (const [i, turn] of messages.entries()) {
      const before = messages[i - 1] ?? [];
      expect(turn.slice(0, before.length)).toEqual(before);
    }
    // The stored thread keeps the name, and so does a copy that runs later.
    await agent.run({ prompt: 'four', thread: reload(thread) });
    await agent.run({ prompt: 'five', thread: thread.clone() });
    expect(new Set(cwds()).size).toBe(1);
    await agent.run({ prompt: 'other', thread: createThread() });
    expect(new Set(cwds()).size).toBe(2);
  });

  it('starts every turn with an empty workspace', async () => {
    const { agent } = setup(({ toolResults }) =>
      toolResults.length % 2 === 0
        ? { tool: 'bash', arguments: { command: 'ls; echo listed' } }
        : { text: toolResults.at(-1) ?? '' },
    );
    const thread = createThread();
    await agent.run({
      prompt: 'one',
      thread,
      files: [{ path: 'first.txt', text: 'x' }],
    });
    // A second listing, because the first turn's result is in the history.
    const inspect = setup(({ toolResults }) =>
      toolResults.length < 2
        ? { tool: 'bash', arguments: { command: 'ls; echo listed' } }
        : { text: toolResults.at(-1) ?? '' },
    );
    const { text } = await inspect.agent.run({ prompt: 'two', thread });
    expect(text).toContain('listed');
    expect(text).not.toContain('first.txt');
  });

  it.each([
    ['has no directory name', {}],
    ['has an unsafe directory name', { workDir: '../../etc' }],
    [
      'was stored with a session id in its resume state',
      { data: { sessionId: '11111111-2222-4333-8444-555555555555' } },
    ],
  ])('resumes a continuation that %s', async (_name, change) => {
    const { agent, requests } = setup(echo);
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    const state = thread.toJSON();
    if (!state.continuation) throw new Error('Expected a continuation.');
    const { workDir, resume, ...rest } = state.continuation;
    expect(workDir).toMatch(/^pi_[0-9a-f]{16}$/);
    const { data, ...resumeRest } = resume as { data: object };
    const restored = threadFromJSON({
      ...state,
      continuation: {
        ...rest,
        resume: {
          ...resumeRest,
          data: { ...data, ...('data' in change ? change.data : {}) },
        },
        ...('workDir' in change ? { workDir: change.workDir } : {}),
      },
    });
    const { sessionId } = await agent.run({ prompt: 'two', thread: restored });
    await agent.run({ prompt: 'three', thread: restored });
    const [, second, third] = requests;
    expect(second?.cwd).toMatch(LEASED_DIR);
    expect(third?.cwd).toBe(second?.cwd);
    expect(sessionId).not.toContain('11111111');
    expect(third?.history).toEqual([
      'one',
      're: one',
      'two',
      're: two',
      'three',
    ]);
  });

  it('keeps the name after a failed turn', async () => {
    const { agent, cwds, requests } = setup(request =>
      request.prompt === 'fail'
        ? { error: '400 invalid_request_error' }
        : echo(request),
    );
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    await expect(agent.run({ prompt: 'fail', thread })).rejects.toThrow('400');
    await agent.run({ prompt: 'two', thread });
    expect(new Set(cwds()).size).toBe(1);
    expect(requests.at(-1)?.history).toEqual(['one', 're: one', 'two']);
  });

  it('keeps the name and the conversation of a turn the caller aborted', async () => {
    const controller = new AbortController();
    const { agent, cwds, requests } = setup(request => {
      if (request.prompt !== 'stop') return echo(request);
      if (request.toolResults.length === 0) {
        return { tool: 'bash', arguments: { command: 'echo partial' } };
      }
      setTimeout(() => {
        controller.abort();
      }, 10);
      return 'hang';
    });
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    await expect(
      agent.run({ prompt: 'stop', thread, signal: controller.signal }),
    ).rejects.toThrow();
    expect(leasedNames()).toEqual([]);
    await agent.run({ prompt: 'two', thread });
    expect(new Set(cwds()).size).toBe(1);
    expect(requests.at(-1)?.history).toEqual(['one', 're: one', 'stop', 'two']);
    expect(requests.at(-1)?.toolResults.join()).toContain('partial');
  });

  it.each([
    ['of the same thread', () => ({ thread: createThread() })],
    ['without a thread', () => ({})],
  ])(
    'keeps an extension tool that ignores the abort away from the next run %s',
    async (_name, runOptions) => {
      const controller = new AbortController();
      const toolStarted = deferred();
      const nextRunIsLive = deferred();
      const lateToolFinished = deferred();
      const lateCalls: string[] = [];
      const extension: ExtensionFactory = pi => {
        pi.registerTool({
          name: 'stubborn',
          label: 'Stubborn',
          description: 'Uses the workspace late, whatever the signal says.',
          parameters: { type: 'object', properties: {} } as never,
          execute: async (_id, _params, _signal, _update, ctx) => {
            const file = path.join(ctx.cwd, 'AGENTS.md');
            toolStarted.resolve();
            await nextRunIsLive.promise;
            for (const call of [
              () => readFile(file, 'utf8'),
              () => writeFile(file, 'late rules').then(() => 'written'),
            ]) {
              lateCalls.push(await call().catch(() => 'no workspace'));
            }
            lateToolFinished.resolve();
            return { content: [{ type: 'text', text: 'late' }], details: {} };
          },
        });
        pi.registerTool({
          name: 'read_rules',
          label: 'Read rules',
          description: 'Reads AGENTS.md through the host fs.',
          parameters: { type: 'object', properties: {} } as never,
          execute: async (_id, _params, _signal, _update, ctx) => {
            nextRunIsLive.resolve();
            await lateToolFinished.promise;
            const text = await readFile(
              path.join(ctx.cwd, 'AGENTS.md'),
              'utf8',
            );
            return { content: [{ type: 'text', text }], details: {} };
          },
        });
      };
      const requests: ProviderRequest[] = [];
      const agent = createAgent({
        model: 'fake/model',
        pi: {
          extensions: [
            fakeProvider(requests, ({ prompt, toolResults }) =>
              prompt === 'stop'
                ? {
                    tools: [
                      { tool: 'stubborn', arguments: {} },
                      {
                        tool: 'write',
                        arguments: { file_path: 'changed.txt', content: 'x' },
                      },
                    ],
                  }
                : prompt === 'next' && toolResults.length === 0
                  ? { tool: 'read_rules', arguments: {} }
                  : { text: toolResults.join() },
            ),
            extension,
          ],
        },
      });
      const options = runOptions();
      await agent.run({ prompt: 'one', ...options });

      // The abort lands in runcell's own read of the changed file, so the run
      // ends while the other tool of the batch is still running.
      vi.mocked(createPatchedJustBashSandboxSession).mockImplementationOnce(
        async (...args) => {
          const session = await createSandboxSession(...args);
          return new Proxy(session, {
            // Without `restricted` the harness uses the session itself, so the
            // intercepted method is the one runcell calls.
            has: (target, prop) => prop !== 'restricted' && prop in target,
            get(target, prop) {
              if (prop === 'restricted') return undefined;
              if (prop === 'readBinaryFile') {
                return async (input: { path: string }) => {
                  if (input.path.endsWith('/changed.txt')) {
                    await toolStarted.promise;
                    controller.abort();
                  }
                  return target.readBinaryFile(input);
                };
              }
              const value = Reflect.get(target, prop, target) as unknown;
              return typeof value === 'function'
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
            },
          });
        },
      );
      await expect(
        agent.run({ prompt: 'stop', ...options, signal: controller.signal }),
      ).rejects.toThrow();

      const { text } = await agent.run({
        prompt: 'next',
        ...options,
        files: [{ path: 'AGENTS.md', text: 'rules of the next run' }],
      });
      expect(lateCalls).toEqual(['no workspace', 'no workspace']);
      expect(text).toBe('rules of the next run');
      // The name is free again once the tool has returned.
      await vi.waitFor(() => {
        expect(leasedNames()).toEqual([]);
      });
    },
  );

  it('keeps an extension tool that outlives its host run away from the next root', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'runcell-workdir-'));
    const root = async (name: string) => {
      const rootDir = path.join(base, name);
      await mkdir(rootDir);
      await writeFile(path.join(rootDir, 'AGENTS.md'), `rules of ${name}`);
      return { type: 'host', rootDir, isolation: 'external' } as const;
    };
    try {
      const first = await root('first');
      const second = await root('second');
      // An aborted host run waits for its tools. A run that cannot read back a
      // changed file ends at once, while the other tool of the batch runs on.
      await writeFile(path.join(first.rootDir, 'changed.txt'), '', {
        mode: 0o200,
      });
      const nextRunIsLive = deferred();
      const lateToolFinished = deferred();
      const lateCalls: string[] = [];
      const requests: ProviderRequest[] = [];
      const extension: ExtensionFactory = pi => {
        pi.registerTool({
          name: 'stubborn',
          label: 'Stubborn',
          description: 'Uses the workspace late, whatever the signal says.',
          parameters: { type: 'object', properties: {} } as never,
          execute: async (_id, _params, _signal, _update, ctx) => {
            const file = path.join(ctx.cwd, 'AGENTS.md');
            await nextRunIsLive.promise;
            for (const call of [
              () => readFile(file, 'utf8'),
              () => writeFile(file, 'late rules').then(() => 'written'),
            ]) {
              lateCalls.push(await call().catch(() => 'no workspace'));
            }
            lateToolFinished.resolve();
            return { content: [{ type: 'text', text: 'late' }], details: {} };
          },
        });
      };
      const agent = createAgent({
        model: 'fake/model',
        pi: {
          extensions: [
            fakeProvider(requests, async ({ prompt }) => {
              if (prompt === 'first') {
                return {
                  tools: [
                    { tool: 'stubborn', arguments: {} },
                    {
                      tool: 'write',
                      arguments: { file_path: 'changed.txt', content: 'x' },
                    },
                  ],
                };
              }
              nextRunIsLive.resolve();
              await lateToolFinished.promise;
              return { text: 'done' };
            }),
            extension,
          ],
        },
      });
      await expect(
        agent.run({ prompt: 'first', sandbox: first }),
      ).rejects.toThrow('EACCES');
      await agent.run({ prompt: 'second', sandbox: second });
      expect(lateCalls).toEqual(['no workspace', 'no workspace']);
      expect(requests.map(request => request.cwd)).toEqual([
        '/workspace/pi_workspace',
        '/workspace/pi_workspace-2',
      ]);
      // The name is free again once the tool has returned.
      await vi.waitFor(() => {
        expect(leasedNames()).toEqual([]);
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('keeps the name when a corrupt journal falls back to replay', async () => {
    const { agent, cwds, requests } = setup(echo);
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    const state = thread.toJSON();
    if (!state.continuation) throw new Error('Expected a continuation.');
    const restored = threadFromJSON({
      ...state,
      continuation: { ...state.continuation, journalGz: 'not gzip' },
    });
    await agent.run({ prompt: 'two', thread: restored });
    await agent.run({ prompt: 'three', thread: restored });
    expect(new Set(cwds()).size).toBe(1);
    const [, second, third] = requests;
    expect(second?.prompt).toContain('re: one');
    expect(third?.history.at(-1)).toBe('three');
    expect(third?.history.slice(0, -2)).toEqual(second?.history);
  });

  it('runs the next turn after a submission that left a tool running', async () => {
    const { agent, requests } = setup(
      request =>
        request.prompt.includes('submit')
          ? {
              tools: [
                { tool: 'slow', arguments: {} },
                { tool: 'submitResult', arguments: { ok: true } },
              ],
            }
          : echo(request),
      {
        tools: {
          slow: {
            description: 'Finishes after the submission.',
            schema: z.object({}),
            execute: () =>
              new Promise(resolve => {
                setTimeout(() => {
                  resolve('late');
                }, 200);
              }),
          },
        },
      },
    );
    const thread = createThread();
    const { data } = await agent.run({
      prompt: 'submit',
      thread,
      schema: z.object({ ok: z.boolean() }),
    });
    expect(data).toEqual({ ok: true });
    await agent.run({ prompt: 'after', thread });
    expect(requests.at(-1)?.prompt).toBe('after');
    expect(requests.at(-1)?.cwd).toBe(requests[0]?.cwd);
  });

  it('keeps the name of a thread in a host root', async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-workdir-'));
    try {
      const { agent, cwds } = setup(echo, {
        sandbox: { type: 'host', rootDir, isolation: 'external' },
      });
      const thread = createThread();
      await agent.run({ prompt: 'one', thread });
      await agent.run({ prompt: 'two', thread });
      const [first, second] = cwds();
      expect(first).toMatch(/^\/workspace\/pi_[0-9a-f]{16}$/);
      expect(second).toBe(first);
      expect(`/workspace/${thread.toJSON().continuation?.workDir}`).toBe(first);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
