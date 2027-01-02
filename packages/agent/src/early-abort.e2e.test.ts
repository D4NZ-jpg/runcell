/**
 * End-to-end tests for cancellation before the first provider request: while
 * the engine is loading, while the session is being set up, and while Pi
 * prepares the prompt. Real Pi session, real provider client, local HTTP
 * server; only the engine import is delayed.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';
import { createVirtualSandbox } from './sandbox-handle.js';
import { createThread } from './thread.js';

const ENGINE_LOAD_DELAY_MS = 1_000;

const engine = vi.hoisted(() => ({ loaded: false }));

// Load the harness from source: module mocks do not reach its built `dist`.
vi.mock('@local/harness-pi-raw', () =>
  vi.importActual('../../harness-pi-raw/src/index.ts'),
);

vi.mock('@earendil-works/pi-coding-agent', async importOriginal => {
  await new Promise(resolve => setTimeout(resolve, 1_000));
  const module = await importOriginal();
  engine.loaded = true;
  return module as object;
});

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

/** Stream text until the client goes away; give up after 5 s so a missed abort fails, not hangs. */
async function streamEndlessly(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta: object, finishReason: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'chunk',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'model',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
    );
  for (let i = 0; i < 100 && !res.destroyed; i += 1) {
    send({ role: 'assistant', content: `${i} ` });
    await sleep(50);
  }
  send({}, 'stop');
  res.end('data: [DONE]\n\n');
}

/** Call `submitResult` and report `promptTokens` as the context size. */
function submitResult(res: ServerResponse, promptTokens: number) {
  const chunk = (fields: object) =>
    `data: ${JSON.stringify({
      id: 'chunk',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'model',
      ...fields,
    })}\n\n`;
  const call = {
    index: 0,
    id: `call-${promptTokens}`,
    type: 'function',
    function: { name: 'submitResult', arguments: '{"done":true}' },
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(
    chunk({
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] } }],
    }) +
      chunk({
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 10,
          total_tokens: promptTokens + 10,
        },
      }) +
      'data: [DONE]\n\n',
  );
}

/** `submissions` answer the first requests; later ones stream endlessly. */
async function startProvider(submissions: number[] = []) {
  let requests = 0;
  const server = createServer((req, res) => {
    const promptTokens = submissions[requests];
    requests += 1;
    req.resume();
    req.on('end', () => {
      if (promptTokens === undefined) void streamEndlessly(res);
      else submitResult(res, promptTokens);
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
  return { extension, requests: () => requests };
}

describe('early cancellation (end to end)', { timeout: 30_000 }, () => {
  // Must stay first: the engine loads once per process.
  it('stops a run whose budget ends while the engine is loading', async () => {
    // Load the other lazy modules up front so the budget ends in the engine.
    await import('@ai-sdk/harness/agent');
    await import('@ai-sdk/sandbox-just-bash');
    const provider = await startProvider();
    const onError = vi.fn();
    const agent = createAgent({
      model: 'local/model',
      events: { onError },
      pi: { extensions: [provider.extension] },
    });
    expect(engine.loaded).toBe(false);

    const error: unknown = await agent
      .run({ prompt: 'go', timeoutMs: ENGINE_LOAD_DELAY_MS / 2 })
      .catch((cause: unknown) => cause);

    expect(engine.loaded).toBe(true);
    expect(provider.requests()).toBe(0);
    expect(error).toBeInstanceOf(TurnError);
    expect((error as TurnError).cause).toMatchObject({ name: 'TimeoutError' });
    expect(onError.mock.calls).toEqual([[error]]);
  });

  it("stops a run in the caller's sandbox whose signal is already aborted", async () => {
    const provider = await startProvider();
    const onError = vi.fn();
    const agent = createAgent({
      model: 'local/model',
      events: { onError },
      pi: { extensions: [provider.extension] },
    });
    const sandbox = await createVirtualSandbox();
    cleanups.push(() => sandbox.destroy());
    const reason = new Error('caller cancelled');

    const error: unknown = await agent
      .run({ prompt: 'go', signal: AbortSignal.abort(reason), sandbox })
      .catch((cause: unknown) => cause);

    expect(provider.requests()).toBe(0);
    expect(error).toBeInstanceOf(TurnError);
    expect((error as TurnError).cause).toBe(reason);
    expect((error as TurnError).usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costMeasured: true,
    });
    expect(onError.mock.calls).toEqual([[error]]);
  });

  it('stops a run whose signal is aborted before runcell creates the sandbox', async () => {
    const provider = await startProvider();
    const onError = vi.fn();
    const agent = createAgent({
      model: 'local/model',
      events: { onError },
      pi: { extensions: [provider.extension] },
    });
    const reason = new Error('caller cancelled');

    const error: unknown = await agent
      .run({ prompt: 'go', signal: AbortSignal.abort(reason) })
      .catch((cause: unknown) => cause);

    expect(provider.requests()).toBe(0);
    expect(error).toBeInstanceOf(TurnError);
    expect((error as TurnError).cause).toBe(reason);
    expect(onError.mock.calls).toEqual([[error]]);
  });

  it('stops a run aborted during session setup', async () => {
    const provider = await startProvider();
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const onError = vi.fn();
    const agent = createAgent({
      model: 'local/model',
      events: { onError },
      pi: {
        extensions: [
          provider.extension,
          () => {
            controller.abort(reason);
          },
        ],
      },
    });

    const error: unknown = await agent
      .run({ prompt: 'go', signal: controller.signal })
      .catch((cause: unknown) => cause);

    expect(provider.requests()).toBe(0);
    expect(error).toBeInstanceOf(TurnError);
    expect((error as TurnError).cause).toBe(reason);
    expect(onError.mock.calls).toEqual([[error]]);
  });

  it('stops a run aborted while Pi prepares the prompt', async () => {
    const provider = await startProvider();
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const agent = createAgent({
      model: 'local/model',
      pi: {
        extensions: [
          provider.extension,
          pi => {
            pi.on('input', async () => {
              await sleep(20);
              controller.abort(reason);
            });
          },
        ],
      },
    });

    const error: unknown = await agent
      .run({ prompt: 'go', signal: controller.signal })
      .catch((cause: unknown) => cause);

    expect(provider.requests()).toBe(0);
    expect(error).toBeInstanceOf(TurnError);
    expect((error as TurnError).cause).toBe(reason);
  });

  it('sends no compaction request for a run aborted while Pi prepares the prompt', async () => {
    // The second reply puts the thread over the compaction threshold. An
    // accepted submission ends the turn before Pi would compact, so the
    // compaction is due at the start of the next run.
    const provider = await startProvider([30_000, 90_000]);
    const thread = createThread();
    const schema = z.object({ done: z.boolean() });
    const longPrompt = 'word '.repeat(20_000);
    const settings = {
      model: 'local/model',
      pi: { extensions: [provider.extension] },
    };
    for (let i = 0; i < 2; i += 1) {
      await createAgent(settings).run({ prompt: longPrompt, schema, thread });
    }
    expect(provider.requests()).toBe(2);

    const compactions: string[] = [];
    const run = (onInput: () => void, signal: AbortSignal) =>
      createAgent({
        ...settings,
        pi: {
          extensions: [
            provider.extension,
            pi => {
              pi.on('input', async () => {
                await sleep(20);
                onInput();
              });
              pi.on('session_before_compact', event => {
                compactions.push(event.reason);
              });
            },
          ],
        },
      })
        .run({ prompt: 'go', signal, thread: thread.clone() })
        .catch((cause: unknown) => cause);

    const early = new AbortController();
    const reason = new Error('caller cancelled');
    const error = await run(() => {
      early.abort(reason);
    }, early.signal);
    expect(provider.requests()).toBe(2);
    expect(compactions).toEqual([]);
    expect((error as TurnError).cause).toBe(reason);

    // Without the abort the same run does compact first.
    const late = new AbortController();
    const compacted = run(() => undefined, late.signal);
    await vi.waitFor(
      () => {
        expect(provider.requests()).toBe(3);
      },
      { timeout: 10_000 },
    );
    expect(compactions).toEqual(['threshold']);
    late.abort(reason);
    expect(((await compacted) as TurnError).cause).toBe(reason);
  });

  it('still stops a run aborted mid-stream', async () => {
    const provider = await startProvider();
    const agent = createAgent({
      model: 'local/model',
      pi: { extensions: [provider.extension] },
    });
    const controller = new AbortController();
    const run = agent.stream({ prompt: 'go', signal: controller.signal });
    const result = run.result.catch((cause: unknown) => cause);
    const reason = new Error('caller cancelled');
    try {
      for await (const delta of run.textStream) {
        if (delta) controller.abort(reason);
      }
    } catch {
      // The rejection is asserted through `run.result`.
    }

    const error = await result;
    expect(provider.requests()).toBe(1);
    expect(error).toBeInstanceOf(TurnError);
    expect((error as TurnError).cause).toBe(reason);
  });
});
