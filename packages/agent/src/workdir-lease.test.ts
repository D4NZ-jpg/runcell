/**
 * Working directory leases, mostly through the real Pi agent loop: a Pi
 * extension registers a scripted in-process provider, so the prompt, the tools,
 * the sandbox, and the process-wide `fs` routing are the ones production uses.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { createPatchedJustBashSandboxSession } from './just-bash-env.js';
import { createVirtualSandbox } from './sandbox-handle.js';
import { createSandboxProvider } from './sandbox.js';
import { createThread } from './thread.js';
import { leaseWorkDir } from './workdir-lease.js';

vi.mock('./just-bash-env.js', async importOriginal => {
  const original = await importOriginal<typeof import('./just-bash-env.js')>();
  return {
    ...original,
    createPatchedJustBashSandboxSession: vi.fn(
      original.createPatchedJustBashSandboxSession,
    ),
  };
});

const SESSION_NAMED_DIR = /^\/home\/user\/pi-[0-9a-f-]{36}$/;

function leasedNames(): string[] {
  const store = globalThis as Record<symbol, Set<string> | undefined>;
  return [...(store[Symbol.for('runcell.workdir-leases.v1')] ?? [])];
}

type Reply =
  | { text: string }
  | { tool: string; arguments: Record<string, unknown> }
  | { error: string }
  | 'hang';

interface ProviderRequest {
  cwd: string;
  /** The newest user message. */
  prompt: string;
  /** Text of every tool result so far. */
  toolResults: string[];
}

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
  script: (request: ProviderRequest) => Reply,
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
          cwd:
            /<cwd>\s*(\S+)\s*<\/cwd>/.exec(
              JSON.stringify(context).replaceAll('\\n', '\n'),
            )?.[1] ?? 'missing',
          prompt: contentText(
            messages.filter(m => m.role === 'user').at(-1)?.content,
          ),
          toolResults: messages
            .filter(m => m.role === 'toolResult')
            .map(m => contentText(m.content)),
        };
        requests.push(request);
        const reply = script(request);
        const stream = createAssistantMessageEventStream();
        const push = (event: unknown) => {
          stream.push(event as never);
        };
        const timer = setTimeout(() => {
          if (reply === 'hang') return;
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
                [
                  {
                    type: 'toolCall',
                    id: `call-${requests.length}`,
                    name: reply.tool,
                    arguments: reply.arguments,
                  },
                ],
                'toolUse',
              ),
            });
          }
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
  script: (request: ProviderRequest) => Reply = done,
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

  it('keeps session-named directories for threads, custom providers, and caller-owned sandboxes', async () => {
    const { agent, cwds } = setup();
    const sandbox = await createVirtualSandbox();
    try {
      await agent.run({ prompt: 'thread', thread: createThread() });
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
    const [thread, custom, owned, ownedAgain] = cwds();
    for (const cwd of [thread, custom, owned]) {
      expect(cwd).toMatch(SESSION_NAMED_DIR);
    }
    expect(ownedAgain).toBe(owned);
  });

  it('keeps session-named directories for host sandboxes', async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-workdir-'));
    try {
      const { agent, cwds } = setup(done, {
        sandbox: { type: 'host', rootDir, isolation: 'external' },
      });
      await agent.run({ prompt: 'one' });
      await agent.run({ prompt: 'two' });
      const [first, second] = cwds();
      expect(first).toMatch(/\/pi-[0-9a-f-]{36}$/);
      expect(second).not.toBe(first);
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
