/**
 * End-to-end tests for Pi's auto-retry after a failed provider request. A real
 * HTTP server drops sockets mid-response, so the provider client, Pi's retry,
 * the harness stream, and the thread recording all run unmocked.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';
import { createThread } from './thread.js';
import type { ToolDefinition } from './types.js';

type Delta = Record<string, unknown>;

/** What the server does with one request: answer, fail, or drop the socket. */
type Attempt =
  { status: number } | { deltas: Delta[]; end: 'stop' | 'tool_calls' | 'drop' };

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function playAttempt(res: ServerResponse, attempt: Attempt) {
  if ('status' in attempt) {
    res.writeHead(attempt.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'upstream unavailable' } }));
    return;
  }
  const send = (delta: Delta, finishReason: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'chunk',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'model',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
    );
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of attempt.deltas) send(delta);
  if (attempt.end === 'drop') {
    // Let the client read the partial response before the socket dies.
    await sleep(150);
    res.destroy();
    return;
  }
  send({}, attempt.end);
  res.end('data: [DONE]\n\n');
}

/** Serve `attempts` in order, one per provider request. */
async function startProvider(attempts: Attempt[]) {
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const attempt = attempts[requests++];
      void playAttempt(res, attempt ?? { status: 400 });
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
          reasoning: true,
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

/** Run one prompt and collect everything a caller can observe. */
async function observeRun(
  attempts: Attempt[],
  options: {
    tools?: Record<string, ToolDefinition>;
    schema?: z.ZodType;
  } = {},
) {
  const provider = await startProvider(attempts);
  const thread = createThread();
  const agent = createAgent({
    model: 'local/model',
    ...(options.tools ? { tools: options.tools } : {}),
    pi: { extensions: [provider.extension] },
  });
  const run = agent.stream({
    prompt: 'What is the answer?',
    thread,
    ...(options.schema ? { schema: options.schema } : {}),
  });
  let streamed = '';
  const [settled] = await Promise.all([
    run.result.then(
      result => ({
        text: result.text,
        data: result.data as unknown,
        error: undefined,
      }),
      (error: unknown) => ({ text: undefined, data: undefined, error }),
    ),
    (async () => {
      try {
        for await (const delta of run.textStream) streamed += delta;
      } catch {
        // The rejection is asserted through `run.result`.
      }
    })(),
  ]);
  return {
    ...settled,
    streamed,
    saved: thread.messages.map(({ role, content }) => [role, content]),
    requests: provider.requests(),
  };
}

const answer: Attempt = {
  deltas: [{ role: 'assistant', content: 'The answer is 42' }],
  end: 'stop',
};
const savedAnswer = [
  ['user', 'What is the answer?'],
  ['agent', 'The answer is 42'],
];

describe('auto-retry recovery (end to end)', { timeout: 60_000 }, () => {
  it('rejects when the dropped attempt already streamed text', async () => {
    const run = await observeRun([
      {
        deltas: [{ role: 'assistant', content: 'The answer is 4' }],
        end: 'drop',
      },
      answer,
    ]);

    expect(run.requests).toBe(2);
    expect(run.text).toBeUndefined();
    expect(run.error).toBeInstanceOf(TurnError);
    // The partial text cannot be unsent, which is why the run must not succeed.
    expect(run.streamed).toBe('The answer is 4The answer is 42');
    expect(run.saved).toEqual([]);
  });

  it('still rejects when a later attempt fails before streaming', async () => {
    const run = await observeRun([
      {
        deltas: [{ role: 'assistant', content: 'The answer is 4' }],
        end: 'drop',
      },
      { status: 500 },
      answer,
    ]);

    expect(run.requests).toBe(3);
    expect(run.text).toBeUndefined();
    expect(run.error).toBeInstanceOf(TurnError);
    expect(run.saved).toEqual([]);
  });

  it('recovers when the failed attempt streamed nothing', async () => {
    const run = await observeRun([{ status: 500 }, answer]);

    expect(run.error).toBeUndefined();
    expect(run.requests).toBe(2);
    expect(run.text).toBe('The answer is 42');
    expect(run.streamed).toBe('The answer is 42');
    expect(run.saved).toEqual(savedAnswer);
  });

  it('recovers when the dropped attempt streamed only reasoning', async () => {
    const run = await observeRun([
      {
        deltas: [{ role: 'assistant', reasoning_content: 'Let me think' }],
        end: 'drop',
      },
      answer,
    ]);

    expect(run.error).toBeUndefined();
    expect(run.requests).toBe(2);
    expect(run.text).toBe('The answer is 42');
    expect(run.saved).toEqual(savedAnswer);
  });

  it('recovers a dropped tool call without executing it twice', async () => {
    const executed: unknown[] = [];
    const lookUp = (end: 'tool_calls' | 'drop'): Attempt => ({
      deltas: [
        {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call-1',
              type: 'function',
              function: { name: 'lookUp', arguments: '{"key":"answer"}' },
            },
          ],
        },
      ],
      end,
    });
    const run = await observeRun(
      [lookUp('drop'), lookUp('tool_calls'), { status: 500 }, answer],
      {
        tools: {
          lookUp: {
            description: 'Look up a value.',
            schema: z.object({ key: z.string() }),
            execute: input => {
              executed.push(input);
              return Promise.resolve('42');
            },
          },
        },
      },
    );

    expect(run.error).toBeUndefined();
    expect(run.requests).toBe(4);
    expect(executed).toEqual([{ key: 'answer' }]);
    expect(run.text).toBe('The answer is 42');
    expect(run.saved).toEqual(savedAnswer);
  });

  // Known limit, unchanged by the retry handling: an accepted submission wins
  // over the turn's error, and the text still includes the dropped attempt.
  it('keeps a structured result, with the dropped text in front of the answer', async () => {
    const submit: Attempt = {
      deltas: [
        { role: 'assistant', content: 'The answer is 42' },
        {
          tool_calls: [
            {
              index: 0,
              id: 'call-1',
              type: 'function',
              function: { name: 'submitResult', arguments: '{"answer":42}' },
            },
          ],
        },
      ],
      end: 'tool_calls',
    };
    const run = await observeRun(
      [
        {
          deltas: [{ role: 'assistant', content: 'The answer is 4' }],
          end: 'drop',
        },
        submit,
      ],
      { schema: z.object({ answer: z.number() }) },
    );

    expect(run.error).toBeUndefined();
    expect(run.requests).toBe(2);
    expect(run.data).toEqual({ answer: 42 });
    expect(run.text).toBe('The answer is 4The answer is 42');
    expect(run.saved).toEqual([
      ['user', 'What is the answer?'],
      ['agent', 'The answer is 4The answer is 42'],
    ]);
  });
});
