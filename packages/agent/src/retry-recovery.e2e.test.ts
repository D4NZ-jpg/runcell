/**
 * End-to-end tests for Pi's auto-retry after a failed provider request. A real
 * HTTP server drops sockets mid-response, so the provider client, Pi's retry,
 * the harness stream, and the thread recording all run unmocked.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';
import { createThread } from './thread.js';
import type { AgentEvents, ToolDefinition } from './types.js';

type Delta = Record<string, unknown>;

/** What the server does with one request: answer, fail, or drop the socket. */
type Attempt =
  { status: number } | { deltas: Delta[]; end: 'stop' | 'tool_calls' | 'drop' };

const cleanups: (() => Promise<void>)[] = [];

afterAll(async () => {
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
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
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
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      bodies.push(body);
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
  return { extension, bodies, requests: () => requests };
}

const tool = (name: string, key = 'answer'): Delta => ({
  role: 'assistant',
  tool_calls: [
    {
      index: 0,
      id: `call-${name}-${key}`,
      type: 'function',
      function: { name, arguments: JSON.stringify({ key }) },
    },
  ],
});
const text = (content: string): Delta => ({ role: 'assistant', content });
const drop = (...deltas: Delta[]): Attempt => ({ deltas, end: 'drop' });

/** Run one prompt with `agent.run`, whose text nobody reads meanwhile. */
async function runUnread(
  attempts: Attempt[],
  options: {
    schema?: z.ZodType;
    events?: AgentEvents;
    runEvents?: AgentEvents;
    extension?: ExtensionFactory;
    signal?: AbortSignal;
  } = {},
) {
  const provider = await startProvider(attempts);
  const executed: unknown[] = [];
  const thread = createThread();
  const agent = createAgent({
    model: 'local/model',
    tools: {
      mail: {
        description: 'Send a mail.',
        schema: z.object({ key: z.string() }),
        execute: ({ key }: { key: string }) => {
          executed.push(key);
          return 'sent';
        },
      },
    },
    ...(options.events ? { events: options.events } : {}),
    pi: {
      extensions: [
        provider.extension,
        ...(options.extension ? [options.extension] : []),
      ],
    },
  });
  const run = {
    prompt: 'What is the answer?',
    thread,
    ...(options.runEvents ? { events: options.runEvents } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const outcome = await (
    options.schema
      ? agent.run({ ...run, schema: options.schema })
      : agent.run(run)
  ).then(
    result => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error }),
  );
  return { ...outcome, agent, executed, provider, thread };
}

/** Run one prompt and collect everything a caller can observe. */
async function observeRun(
  attempts: Attempt[],
  tools?: Record<string, ToolDefinition>,
) {
  const provider = await startProvider(attempts);
  const thread = createThread();
  const agent = createAgent({
    model: 'local/model',
    ...(tools ? { tools } : {}),
    pi: { extensions: [provider.extension] },
  });
  const run = agent.stream({ prompt: 'What is the answer?', thread });
  let streamed = '';
  const [settled] = await Promise.all([
    run.result.then(
      result => ({ text: result.text, error: undefined }),
      (error: unknown) => ({ text: undefined, error }),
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

// Most of the time is Pi's wait before a retry, so the tests wait together.
const options = { concurrent: true, timeout: 60_000 };

describe('auto-retry recovery (end to end)', options, () => {
  it('rejects at once when the dropped attempt already streamed text', async () => {
    const run = await observeRun([
      {
        deltas: [{ role: 'assistant', content: 'The answer is 4' }],
        end: 'drop',
      },
      answer,
    ]);

    // The partial text cannot be unsent, so another request would be wasted.
    expect(run.requests).toBe(1);
    expect(run.text).toBeUndefined();
    expect(run.error).toBeInstanceOf(TurnError);
    expect(String(run.error)).not.toContain('Retry cancelled');
    expect(run.streamed).toBe('The answer is 4');
    expect(run.saved).toEqual([]);
  });

  it.each([
    ['one drop', [drop(text('PARTIAL'))]],
    ['two drops', [drop(text('PARTIAL A')), drop(text('PARTIAL B'))]],
    ['a drop and a server error', [drop(text('PARTIAL')), { status: 500 }]],
    [
      'text on both sides of reasoning',
      [drop(text('PARTIAL A'), { reasoning_content: 'hm' }, text('PARTIAL B'))],
    ],
  ] satisfies [string, Attempt[]][])(
    'replaces text that nobody read after %s',
    async (_name, failures) => {
      const run = await runUnread([
        { deltas: [text('é😀 '), tool('mail')], end: 'tool_calls' },
        ...failures,
        answer,
        answer,
      ]);

      expect(run.error).toBeUndefined();
      expect(run.result?.text).toBe('é😀 The answer is 42');
      expect(run.executed).toEqual(['answer']);
      expect(run.provider.requests()).toBe(failures.length + 2);
      expect(run.thread.messages.map(({ content }) => content)).toEqual([
        'What is the answer?',
        'é😀 The answer is 42',
      ]);

      await run.agent.run({ prompt: 'Sure?', thread: run.thread });
      expect(run.provider.bodies.at(-1)).toContain('The answer is 42');
      expect(run.provider.bodies.at(-1)).not.toContain('PARTIAL');
    },
  );

  it('replaces the text of a run whose events do not read it', async () => {
    const run = await runUnread([drop(text('PARTIAL')), answer], {
      events: { onFinish: () => undefined },
      runEvents: { onError: () => undefined },
    });

    expect(run.result?.text).toBe('The answer is 42');
  });

  it.each(['events', 'runEvents'] as const)(
    'stops before another request or tool when onText of %s read the text',
    async source => {
      const seen: string[] = [];
      const run = await runUnread(
        [
          drop(text('PARTIAL')),
          { deltas: [tool('mail')], end: 'tool_calls' },
          answer,
        ],
        { [source]: { onText: (delta: string) => seen.push(delta) } },
      );

      expect(run.error).toBeInstanceOf(TurnError);
      expect(seen).toEqual(['PARTIAL']);
      expect(run.provider.requests()).toBe(1);
      expect(run.executed).toEqual([]);
      expect(run.thread.messages).toEqual([]);
    },
  );

  it.each([{}, { events: { onText: () => undefined } }])(
    'keeps the partial text out of the result of a schema run: %o',
    async options => {
      const run = await runUnread(
        [
          drop(text('PARTIAL')),
          {
            deltas: [text('Here it is.'), tool('submitResult', '42')],
            end: 'tool_calls',
          },
        ],
        { ...options, schema: z.object({ key: z.string() }) },
      );

      expect(run.error).toBeUndefined();
      expect(run.result?.data).toEqual({ key: '42' });
      expect(run.result?.text).toBe('Here it is.');
      expect(JSON.stringify(run.thread)).not.toContain('PARTIAL');
    },
  );

  it('asks a schema run for its result when the repeated answer lacks it', async () => {
    const run = await runUnread(
      [
        drop(text('PARTIAL')),
        answer,
        { deltas: [tool('submitResult', '42')], end: 'tool_calls' },
      ],
      { schema: z.object({ key: z.string() }) },
    );

    expect(run.error).toBeUndefined();
    expect(run.result?.data).toEqual({ key: '42' });
    expect(run.result?.text).toBe('The answer is 42');
  });

  it('runs a tool once when its first call was cut off after text', async () => {
    const cutOff: Delta = {
      tool_calls: [
        {
          index: 0,
          id: 'call-cut-off',
          type: 'function',
          function: { name: 'mail', arguments: '{"key":"ans' },
        },
      ],
    };
    const run = await runUnread([
      drop(text('PARTIAL'), cutOff),
      { deltas: [text('Sending. '), tool('mail')], end: 'tool_calls' },
      answer,
    ]);

    expect(run.error).toBeUndefined();
    expect(run.executed).toEqual(['answer']);
    expect(run.result?.text).toBe('Sending. The answer is 42');
  });

  it('counts the usage of the dropped requests', async () => {
    const run = await runUnread([
      drop(text('PARTIAL A')),
      drop(text('PARTIAL B')),
      answer,
    ]);

    expect(run.result?.usage).toMatchObject({
      inputTokens: 30,
      outputTokens: 3,
    });
  });

  it('tells an extension that the partial message failed', async () => {
    const seen: unknown[] = [];
    const run = await runUnread([drop(text('PARTIAL')), answer], {
      extension: pi => {
        pi.on('message_end', ({ message }) => {
          if (message.role === 'assistant') seen.push(message.stopReason);
        });
      },
    });

    expect(run.result?.text).toBe('The answer is 42');
    expect(seen).toEqual(['error', 'stop']);
  });

  it('sends no message that an extension queued after the run is lost', async () => {
    let queued = false;
    const run = await runUnread([drop(text('PARTIAL')), answer, answer], {
      events: { onText: () => undefined },
      extension: pi => {
        pi.on('message_update', () => {
          if (queued) return;
          queued = true;
          pi.sendUserMessage('One more thing.', { deliverAs: 'followUp' });
        });
      },
    });

    expect(queued).toBe(true);
    expect(run.error).toBeInstanceOf(TurnError);
    expect(run.provider.requests()).toBe(1);
  });

  it('continues a thread without the partial text after an abort', async () => {
    const controller = new AbortController();
    const run = await runUnread([drop(text('PARTIAL')), answer], {
      signal: controller.signal,
      events: {
        onEngineEvent: event => {
          if (event.type === 'retry') controller.abort();
        },
      },
    });
    expect(run.error).toBeInstanceOf(TurnError);
    expect(run.provider.requests()).toBe(1);

    const next = await run.agent.run({ prompt: 'Sure?', thread: run.thread });
    expect(next.text).toBe('The answer is 42');
    expect(run.provider.bodies.at(-1)).toContain('What is the answer?');
    expect(run.provider.bodies.at(-1)).not.toContain('PARTIAL');
  });

  it('fails with the error of the provider when every attempt drops', async () => {
    const run = await runUnread(
      Array.from({ length: 6 }, () => drop(text('PARTIAL'))),
    );

    expect(run.error).toBeInstanceOf(TurnError);
    expect(String(run.error)).toMatch(/terminated|closed/);
    expect(run.executed).toEqual([]);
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
        lookUp: {
          description: 'Look up a value.',
          schema: z.object({ key: z.string() }),
          execute: input => {
            executed.push(input);
            return Promise.resolve('42');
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
});
