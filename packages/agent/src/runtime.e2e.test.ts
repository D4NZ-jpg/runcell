/**
 * Runtime tests through the real harness agent and Pi agent loop. A Pi
 * extension registers a scripted in-process provider, so usage accounting
 * and stream normalization follow the same path production uses.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';
import { createSandbox, type Sandbox } from './sandbox-handle.js';
import {
  createVirtualSandboxProvider,
  type SandboxOption,
  type SandboxProvider,
} from './sandbox.js';
import { createThread } from './thread.js';

type Reply =
  | { text: string }
  | { toolCall: { name: string; arguments: Record<string, unknown> } }
  | { error: string }
  | { waitForAbort: true };

const COST_PER_REQUEST = 0.25;

function message(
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
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: 18,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: COST_PER_REQUEST,
      },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

/**
 * Register `fake/model`, answering request `index` with `script(index)`.
 * `requests` receives the user turns the model saw in each request.
 */
function fakeProvider(
  script: (index: number) => Reply,
  requests: string[][] = [],
): ExtensionFactory {
  let calls = 0;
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
          cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
          contextWindow: 100_000,
          maxTokens: 1_000,
        },
      ],
      streamSimple: (_model, context, options) => {
        const index = calls++;
        requests.push(userTurns(context.messages));
        const reply = script(index);
        const stream = createAssistantMessageEventStream();
        if ('waitForAbort' in reply) {
          options?.signal?.addEventListener('abort', () => {
            stream.push({
              type: 'error',
              reason: 'aborted',
              error: message([], 'aborted', 'aborted'),
            } as never);
          });
          return stream;
        }
        setTimeout(() => {
          if ('error' in reply) {
            stream.push({
              type: 'error',
              reason: 'error',
              error: message([], 'error', reply.error),
            } as never);
            return;
          }
          if ('text' in reply) {
            const partial = message([{ type: 'text', text: '' }], 'stop');
            stream.push({ type: 'start', partial } as never);
            stream.push({
              type: 'text_delta',
              contentIndex: 0,
              delta: reply.text,
              partial,
            } as never);
            stream.push({
              type: 'done',
              reason: 'stop',
              message: message([{ type: 'text', text: reply.text }], 'stop'),
            } as never);
            return;
          }
          stream.push({
            type: 'done',
            reason: 'toolUse',
            message: message(
              [
                {
                  type: 'toolCall',
                  id: `call-${index}`,
                  name: reply.toolCall.name,
                  arguments: reply.toolCall.arguments,
                },
              ],
              'toolUse',
            ),
          } as never);
        }, 5);
        return stream;
      },
    });
  };
}

/** User texts, without the directory a prompt states when it is new per run. */
function userTurns(
  messages: readonly { role: string; content: unknown }[],
): string[] {
  return messages
    .flatMap(({ role, content }) => {
      if (role !== 'user') return [];
      return typeof content === 'string'
        ? [content]
        : (content as { type: string; text?: string }[])
            .filter(part => part.type === 'text')
            .map(part => part.text ?? '');
    })
    .map(text => text.replace(/\n\n<cwd>[^<]*<\/cwd>$/, ''));
}

function until(condition: () => boolean): Promise<void> {
  return new Promise(resolve => {
    const poll = setInterval(() => {
      if (condition()) {
        clearInterval(poll);
        resolve();
      }
    }, 5);
  });
}

describe('runtime through the real harness agent', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('ignores provider keys the caller changes after its next await', async () => {
    const authorizations: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      authorizations.push(req.headers.authorization);
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"rejected by the test server"}}');
    });
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${port}/v1`);
      vi.stubEnv('OPENAI_API_KEY', 'key-at-call');
      const run = createAgent({
        model: 'openai/gpt-5.1',
        credentials: { type: 'env' },
      })
        .run({ prompt: 'go' })
        .catch((error: unknown) => error);
      await Promise.resolve();
      vi.stubEnv('OPENAI_API_KEY', 'key-after-await');

      expect(await run).toBeInstanceOf(TurnError);
      expect(authorizations).toEqual(['Bearer key-at-call']);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  it('reports the usage of a priced tool round on a failed run', async () => {
    const agent = createAgent({
      model: 'fake/model',
      tools: {
        lookup: {
          description: 'Look something up.',
          schema: z.object({}),
          execute: () => 'found',
        },
      },
      pi: {
        extensions: [
          fakeProvider(index =>
            index === 0
              ? { toolCall: { name: 'lookup', arguments: {} } }
              : { error: 'provider rejected the second request' },
          ),
        ],
      },
    });

    const failure = await agent.run({ prompt: 'go' }).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(TurnError);
    expect((failure as TurnError).message).toContain('second request');
    const usage = (failure as TurnError).usage;
    expect(usage?.inputTokens).toBeGreaterThanOrEqual(10);
    expect(usage?.outputTokens).toBeGreaterThanOrEqual(5);
    expect(usage?.costUsd).toBeGreaterThanOrEqual(COST_PER_REQUEST);
    expect(usage?.costMeasured).toBe(true);
  });

  it('continues the conversation on the next run after a caller abort', async () => {
    const requests: string[][] = [];
    const agent = createAgent({
      model: 'fake/model',
      pi: {
        extensions: [
          fakeProvider(
            index =>
              index === 1 ? { waitForAbort: true } : { text: `reply-${index}` },
            requests,
          ),
        ],
      },
    });
    const thread = createThread();
    const stop = new Error('caller stop');

    await agent.run({ prompt: 'first', thread });
    const controller = new AbortController();
    const interrupted = agent.run({
      prompt: 'second',
      thread,
      signal: controller.signal,
    });
    await until(() => requests.length === 2);
    controller.abort(stop);
    const failure = await interrupted.catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(TurnError);
    expect((failure as TurnError).cause).toBe(stop);
    expect(thread.messages.map(entry => entry.content)).toEqual([
      'first',
      'reply-0',
    ]);

    const result = await agent.run({ prompt: 'third', thread });

    expect(result.text).toBe('reply-2');
    expect(requests[2]).toEqual(['first', 'second', 'third']);
  });

  it('continues the conversation after an abort that interrupts a host tool', async () => {
    const requests: string[][] = [];
    let finishTool!: () => void;
    let toolStarted = false;
    const agent = createAgent({
      model: 'fake/model',
      tools: {
        slow: {
          description: 'Takes a while.',
          schema: z.object({}),
          execute: async () => {
            toolStarted = true;
            await new Promise<void>(resolve => {
              finishTool = resolve;
            });
            return 'done';
          },
        },
      },
      pi: {
        extensions: [
          fakeProvider(
            index =>
              index === 1
                ? { toolCall: { name: 'slow', arguments: {} } }
                : { text: `reply-${index}` },
            requests,
          ),
        ],
      },
    });
    const thread = createThread();

    await agent.run({ prompt: 'first', thread });
    const controller = new AbortController();
    const interrupted = agent
      .run({ prompt: 'second', thread, signal: controller.signal })
      .catch((e: unknown) => e);
    await until(() => toolStarted);
    controller.abort(new Error('caller stop'));
    setTimeout(finishTool, 50);
    expect(await interrupted).toBeInstanceOf(TurnError);

    const result = await agent.run({ prompt: 'third', thread });

    expect(result.text).toBe('reply-2');
    expect(requests[2]).toEqual(['first', 'second', 'third']);
  });

  it("keeps the thread usable when the abort lands in the run's own file read", async () => {
    const requests: string[][] = [];
    const controller = new AbortController();
    const stop = new Error('caller stop');
    let armed = false;
    // The runtime reads a changed file while Pi's turn is still running; the
    // abort fires inside that read, so the stream loop ends before the turn.
    const provider = interceptingSandboxProvider((path, input) => {
      if (armed && path.endsWith('/note.txt') && input.abortSignal) {
        armed = false;
        controller.abort(stop);
        throw stop;
      }
      return undefined;
    });
    const agent = createAgent({
      model: 'fake/model',
      sandbox: { type: 'custom', provider },
      pi: {
        extensions: [
          fakeProvider(
            index =>
              index === 1
                ? {
                    toolCall: {
                      name: 'write',
                      arguments: { file_path: 'note.txt', content: 'hi' },
                    },
                  }
                : { text: `reply-${index}` },
            requests,
          ),
        ],
      },
    });
    const thread = createThread();

    await agent.run({ prompt: 'first', thread });
    const before = thread.toJSON();
    const failure = await agent
      .run({
        prompt: 'second',
        thread,
        signal: controller.signal,
        events: {
          onToolCall: call => {
            armed ||= call.name === 'write';
          },
        },
      })
      .catch((e: unknown) => e);
    expect((failure as TurnError).cause).toBe(stop);
    // The unfinished turn is not frozen into the thread; the previous
    // continuation stays and the next run starts from it.
    expect(thread.toJSON()).toEqual(before);

    const result = await agent.run({ prompt: 'third', thread });

    expect(result.text).toBe('reply-2');
    expect(requests[2]).toEqual(['first', 'third']);
  });

  it.each(['its own', "the caller's"])(
    'keeps the conversation when the abort lands while files are seeded into %s sandbox',
    async owner => {
      const requests: string[][] = [];
      const controller = new AbortController();
      const stop = new Error('caller stop');
      const seeded: string[] = [];
      const provider = interceptingSandboxProvider(
        () => undefined,
        path => {
          seeded.push(path);
          if (seeded.length === 2) controller.abort(stop);
        },
      );
      const option = { type: 'custom', provider } as const;
      const sandbox =
        owner === 'its own' ? option : await createSandbox(option);
      const agent = createAgent({
        model: 'fake/model',
        pi: {
          extensions: [
            fakeProvider(index => ({ text: `reply-${index}` }), requests),
          ],
        },
      });
      const thread = createThread();

      await agent.run({ prompt: 'first', thread, sandbox });
      const before = thread.toJSON();
      const reported: unknown[] = [];
      const failure = await agent
        .run({
          prompt: 'second',
          thread,
          sandbox,
          signal: controller.signal,
          events: { onError: error => reported.push(error) },
          files: ['a', 'b', 'c'].map(name => ({
            path: `${name}.txt`,
            text: name,
          })),
        })
        .catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(TurnError);
      expect((failure as TurnError).cause).toBe(stop);
      expect(reported).toEqual([failure]);
      expect(seeded).toHaveLength(2);
      expect(thread.toJSON()).toEqual(before);

      const result = await agent.run({ prompt: 'third', thread, sandbox });

      expect(result.text).toBe('reply-1');
      expect(requests).toEqual([['first'], ['first', 'third']]);
    },
  );

  describe('on a resumed thread', () => {
    /** A thread with one completed turn, and a second run that must fail. */
    async function failSecondRun(
      sandbox: SandboxOption | Sandbox,
      options: { signal?: AbortSignal; timeoutMs?: number },
      beforeSecondRun: () => void = () => undefined,
    ) {
      const requests: string[][] = [];
      const reported: unknown[] = [];
      const agent = createAgent({
        model: 'fake/model',
        pi: {
          extensions: [
            fakeProvider(index => ({ text: `reply-${index}` }), requests),
          ],
        },
      });
      const thread = createThread();
      await agent.run({ prompt: 'first', thread, sandbox });
      const before = thread.toJSON();
      beforeSecondRun();
      const failure: unknown = await agent
        .run({
          prompt: 'second',
          thread,
          sandbox,
          ...options,
          // Enough writes that a budget of 1 ms ends before the last one.
          files: Array.from({ length: 200 }, (_, index) => ({
            path: `file-${index}.txt`,
            text: 'x',
          })),
          events: { onError: error => reported.push(error) },
        })
        .catch((error: unknown) => error);
      expect(requests).toEqual([['first']]);
      expect(thread.toJSON()).toEqual(before);
      return { agent, thread, requests, failure, reported };
    }

    /** Run `body` with a sandbox of each kind that a run can start in. */
    async function withSandbox(
      kind: 'host' | 'virtual' | 'custom',
      body: (sandbox: SandboxOption | Sandbox) => Promise<void>,
    ) {
      if (kind === 'custom') {
        await body({ type: 'custom', provider: signalIgnoringProvider() });
        return;
      }
      if (kind === 'virtual') {
        // The caller's own: runcell cannot create one for an aborted run.
        const sandbox = await createSandbox('virtual');
        try {
          await body(sandbox);
        } finally {
          await sandbox.destroy();
        }
        return;
      }
      const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-host-'));
      try {
        await body({ type: 'host', rootDir, isolation: 'external' });
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    }

    it.each(['host', 'virtual', 'custom'] as const)(
      'reports an already aborted signal as one TurnError in a %s sandbox',
      async kind => {
        await withSandbox(kind, async sandbox => {
          const stop = new Error('caller stop');
          const { agent, thread, requests, failure, reported } =
            await failSecondRun(sandbox, { signal: AbortSignal.abort(stop) });

          expect(failure).toBeInstanceOf(TurnError);
          expect((failure as TurnError).cause).toBe(stop);
          expect(reported).toEqual([failure]);

          await agent.run({ prompt: 'third', thread, sandbox });
          expect(requests[1]).toEqual(['first', 'third']);
        });
      },
    );

    it.each(['host', 'virtual', 'custom'] as const)(
      'reports a timeout during the setup as one TurnError in a %s sandbox',
      async kind => {
        await withSandbox(kind, async sandbox => {
          const { failure, reported } = await failSecondRun(sandbox, {
            timeoutMs: 1,
          });

          expect(failure).toBeInstanceOf(TurnError);
          expect((failure as TurnError).cause).toMatchObject({
            name: 'TimeoutError',
          });
          expect(reported).toEqual([failure]);
        });
      },
    );

    it('reports an abort while Pi reads the journal back as one TurnError', async () => {
      const controller = new AbortController();
      const stop = new Error('caller stop');
      let armed = false;
      const provider = interceptingSandboxProvider(file => {
        if (armed && file.includes('/.pi-sessions/')) controller.abort(stop);
      });
      const { failure, reported } = await failSecondRun(
        { type: 'custom', provider },
        { signal: controller.signal },
        () => {
          armed = true;
        },
      );

      expect(failure).toBeInstanceOf(TurnError);
      expect((failure as TurnError).cause).toBe(stop);
      expect(reported).toEqual([failure]);
    });

    it.each(['seeding a file', 'reading the journal back'])(
      'rejects with the error itself when %s fails without an abort',
      async step => {
        const broken = new Error('disk full');
        let armed = false;
        const failAt = (fails: boolean) => {
          if (armed && fails) throw broken;
        };
        const provider = interceptingSandboxProvider(
          file => {
            failAt(
              step !== 'seeding a file' && file.includes('/.pi-sessions/'),
            );
          },
          () => {
            failAt(step === 'seeding a file');
          },
        );
        const { failure, reported } = await failSecondRun(
          { type: 'custom', provider },
          { signal: new AbortController().signal },
          () => {
            armed = true;
          },
        );

        expect(failure).toBe(broken);
        expect(reported).toEqual([]);
      },
    );
  });
});

/** A virtual sandbox that never sees the abort signal of a run. */
function signalIgnoringProvider(): SandboxProvider {
  const inner = createVirtualSandboxProvider();
  const withoutSignal = <T extends object>(session: T): T =>
    new Proxy(session, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const method = (value as (...args: unknown[]) => unknown).bind(target);
        if (prop === 'restricted') {
          return () => withoutSignal(method() as object);
        }
        return (input?: object) =>
          method(input && { ...input, abortSignal: undefined });
      },
    });
  return {
    ...inner,
    createSession: async options =>
      withoutSignal(
        await inner.createSession({ ...options, abortSignal: undefined }),
      ),
  };
}

/**
 * A virtual sandbox whose sessions let `onRead` observe every binary file
 * read made through the harness, and `onTextWrite` every text file write.
 */
function interceptingSandboxProvider(
  onRead: (path: string, input: { abortSignal?: AbortSignal }) => void,
  onTextWrite: (path: string) => void = () => undefined,
): SandboxProvider {
  const inner = createVirtualSandboxProvider();
  return {
    ...inner,
    createSession: async options => {
      const session = await inner.createSession(options);
      return new Proxy(session, {
        // Without `restricted` the harness uses the session itself, so the
        // intercepted method is the one it calls.
        has: (target, prop) => prop !== 'restricted' && prop in target,
        get(target, prop, receiver) {
          if (prop === 'restricted') return undefined;
          const value = Reflect.get(target, prop, receiver) as unknown;
          if (prop === 'readBinaryFile') {
            return async (input: {
              path: string;
              abortSignal?: AbortSignal;
            }) => {
              onRead(input.path, input);
              return (value as typeof target.readBinaryFile).call(
                target,
                input,
              );
            };
          }
          if (prop === 'writeTextFile') {
            return (input: Parameters<typeof target.writeTextFile>[0]) => {
              onTextWrite(input.path);
              return target.writeTextFile(input);
            };
          }
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        },
      });
    },
  };
}
