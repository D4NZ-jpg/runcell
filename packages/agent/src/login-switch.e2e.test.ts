/**
 * End-to-end tests for a run whose login is rate-limited. A real HTTP server
 * plays the provider and knows each login by its key, so the provider client,
 * Pi's retries and the credential pool all run unmocked.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createConcurrencyLimiter } from './concurrency-limiter.js';
import { createAgent } from './create-agent.js';
import type {
  CredentialLease,
  CredentialLeaseRequest,
  CredentialPool,
  CredentialStore,
} from './credentials.js';
import { createThread } from './thread.js';
import type { AgentOptions } from './types.js';

type Reply =
  | { text: string }
  | { tool: string; input?: object }
  | { status: number; headers?: Record<string, string> };

const ERROR_TYPES: Record<number, string> = {
  401: 'authentication_error',
  429: 'rate_limit_error',
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

function send(res: ServerResponse, reply: Reply) {
  if ('status' in reply) {
    res.writeHead(reply.status, {
      'content-type': 'application/json',
      ...reply.headers,
    });
    // Pi reads from this text whether to repeat the request.
    const type = ERROR_TYPES[reply.status] ?? 'api_error';
    res.end(JSON.stringify({ type: 'error', error: { type, message: type } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { input_tokens: 10, output_tokens: 1 };
  event('message_start', {
    message: {
      id: 'm',
      type: 'message',
      role: 'assistant',
      content: [],
      usage,
    },
  });
  const [block, delta] =
    'text' in reply
      ? [
          { type: 'text', text: '' },
          { type: 'text_delta', text: reply.text },
        ]
      : [
          { type: 'tool_use', id: 'call-1', name: reply.tool, input: {} },
          {
            type: 'input_json_delta',
            partial_json: JSON.stringify(reply.input ?? {}),
          },
        ];
  event('content_block_start', { index: 0, content_block: block });
  event('content_block_delta', { index: 0, delta });
  event('content_block_stop', { index: 0 });
  event('message_delta', {
    delta: { stop_reason: 'text' in reply ? 'end_turn' : 'tool_use' },
    usage: { output_tokens: 2 },
  });
  event('message_stop', {});
  res.end();
}

/** `reply` gets the login's key and how many requests it sent before. */
async function startProvider(reply: (key: string, count: number) => Reply) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const key = String(req.headers['x-api-key']);
      const count = requests.filter(seen => seen === key).length;
      requests.push(key);
      send(res, reply(key, count));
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
  return { requests, baseUrl: `http://127.0.0.1:${port}` };
}

/** Lends `keys` in order, one per attempt of a run. */
function createPool(
  keys: string[],
  {
    canReplace = true,
    isFree = () => true,
    isFreeAgain = () => false,
    beforeReplace,
    lease: extra = {},
  }: {
    canReplace?: boolean;
    /** Whether `replace` can lend another login now. */
    isFree?: () => boolean;
    /** Whether `replace` can lend a login again that the run left. */
    isFreeAgain?: (key: string) => boolean;
    beforeReplace?: () => Promise<unknown>;
    lease?: Partial<CredentialLease>;
  } = {},
) {
  const released: [key: string, error: string | undefined][] = [];
  const acquired: CredentialLeaseRequest[] = [];
  const asked: string[] = [];
  const lend = (
    request: CredentialLeaseRequest,
    key = keys.find(candidate => !request.triedKeys.includes(candidate)),
  ) => {
    if (key === undefined) return undefined;
    acquired.push(request);
    const store: CredentialStore = {
      withLock: async (_key, fn) =>
        (await fn({ anthropic: { type: 'api_key', key } })).result,
    };
    const lease: CredentialLease = {
      key,
      store,
      account: { id: key },
      ...extra,
      ...(canReplace
        ? {
            replace: async ({ error }, next) => {
              asked.push(key);
              await beforeReplace?.();
              return error.message.includes('429') && isFree()
                ? lend(next, next.leftKeys?.find(isFreeAgain))
                : undefined;
            },
          }
        : {}),
      release: ({ error }) => {
        released.push([
          key,
          error instanceof Error ? error.message.slice(0, 3) : undefined,
        ]);
        return Promise.resolve({ retry: error !== undefined });
      },
    };
    return lease;
  };
  const pool: CredentialPool = {
    acquire: request => {
      const lease = lend(request);
      return lease
        ? Promise.resolve(lease)
        : Promise.reject(new Error('no login left'));
    },
  };
  return { pool, released, acquired, asked };
}

function createPoolAgent(
  pool: CredentialPool,
  baseUrl: string,
  options: Partial<AgentOptions> = {},
) {
  return createAgent({
    model: 'anthropic/claude-sonnet-4-6',
    credentials: { type: 'pool', pool },
    pi: {
      extensions: [
        pi => {
          pi.registerProvider('anthropic', { baseUrl });
        },
      ],
    },
    ...options,
  });
}

const limitedFor = (seconds: number): Reply => ({
  status: 429,
  headers: { 'retry-after': String(seconds) },
});
const answer: Reply = { text: 'done' };

describe('a rate-limited login', { timeout: 30_000 }, () => {
  it.each([1, 20, 300])(
    'gives the run to a free login at once, with Retry-After %i',
    async seconds => {
      const provider = await startProvider(key =>
        key === 'a' ? limitedFor(seconds) : answer,
      );
      const { pool, released, acquired } = createPool(['a', 'b']);
      const selected: unknown[] = [];
      const fallbacks: unknown[] = [];
      const errors: unknown[] = [];

      const result = await createPoolAgent(pool, provider.baseUrl, {
        events: {
          onCredentialSelected: ({ attempt, account, previous }) => {
            selected.push([attempt, account?.id, previous?.account?.id]);
          },
          onCredentialFallback: ({ from, to }) => fallbacks.push([from, to]),
          onError: error => errors.push(error),
        },
      }).run({ prompt: 'hi' });

      expect(result.text).toBe('done');
      expect(result.account).toEqual({ id: 'b' });
      expect(result.usage.outputTokens).toBe(2);
      expect(provider.requests).toEqual(['a', 'b']);
      expect(released).toEqual([
        ['a', '429'],
        ['b', undefined],
      ]);
      expect(acquired.map(({ attempt }) => attempt)).toEqual([1, 2]);
      expect(acquired[1]?.triedKeys).toEqual(['a']);
      expect(selected).toEqual([
        [1, 'a', undefined],
        [2, 'b', 'a'],
      ]);
      expect(fallbacks).toEqual([['pool', 'pool']]);
      expect(errors).toEqual([]);
    },
  );

  it.each([
    ['the only login', ['a'], true],
    ['a pool that cannot replace a login', ['a', 'b'], false],
  ])('waits on %s', async (_name, keys, canReplace) => {
    const provider = await startProvider((_key, count) =>
      count === 0 ? limitedFor(1) : answer,
    );
    const { pool, released } = createPool(keys, { canReplace });
    const startedAt = performance.now();

    const result = await createPoolAgent(pool, provider.baseUrl).run({
      prompt: 'hi',
    });

    expect(performance.now() - startedAt).toBeGreaterThan(1000);
    expect(result.text).toBe('done');
    expect(provider.requests).toEqual(['a', 'a']);
    expect(released).toEqual([['a', undefined]]);
  });

  it('waits on the last login when all are limited', async () => {
    const provider = await startProvider((_key, count) =>
      count === 0 ? limitedFor(1) : answer,
    );
    const { pool, released } = createPool(['a', 'b']);

    await createPoolAgent(pool, provider.baseUrl).run({ prompt: 'hi' });

    expect(provider.requests).toEqual(['a', 'b', 'b']);
    expect(released).toEqual([
      ['a', '429'],
      ['b', undefined],
    ]);
  });

  it('leaves the limited login after 14 s when the pool cannot replace it', async () => {
    const provider = await startProvider(key =>
      key === 'a' ? limitedFor(50) : answer,
    );
    const { pool } = createPool(['a', 'b'], { canReplace: false });
    const startedAt = performance.now();

    await createPoolAgent(pool, provider.baseUrl).run({ prompt: 'hi' });

    expect(performance.now() - startedAt).toBeLessThan(25_000);
    expect(provider.requests).toEqual(['a', 'a', 'a', 'a', 'b']);
  });

  it('moves when the other login becomes free during the waits', async () => {
    const provider = await startProvider(key =>
      key === 'a' ? limitedFor(50) : answer,
    );
    let freeAt: number | undefined;
    const { pool } = createPool(['a', 'b'], {
      isFree: () => performance.now() >= (freeAt ??= performance.now() + 1000),
    });
    const startedAt = performance.now();

    await createPoolAgent(pool, provider.baseUrl).run({ prompt: 'hi' });

    expect(performance.now() - startedAt).toBeLessThan(10_000);
    expect(provider.requests.at(-1)).toBe('b');
  });

  it('comes back once to a login it left, when the next one fails', async () => {
    let freeAt: number | undefined;
    const provider = await startProvider(key => {
      if (key === 'b') return { status: 401 };
      freeAt ??= performance.now() + 3000;
      return performance.now() < freeAt ? limitedFor(3) : answer;
    });
    const { pool, acquired, released } = createPool(['a', 'b']);

    const result = await createPoolAgent(pool, provider.baseUrl).run({
      prompt: 'hi',
    });

    expect(result.account).toEqual({ id: 'a' });
    expect(acquired.map(({ triedKeys }) => triedKeys)).toEqual([
      [],
      ['a'],
      ['b'],
    ]);
    expect(released.map(([key]) => key)).toEqual(['a', 'b', 'a']);
    expect(provider.requests.filter(key => key === 'b')).toHaveLength(1);
  });

  it('gives up when a login it came back to fails again', async () => {
    const provider = await startProvider(key =>
      key === 'b' ? { status: 401 } : limitedFor(1),
    );
    const { pool, acquired } = createPool(['a', 'b']);

    await expect(
      createPoolAgent(pool, provider.baseUrl).run({ prompt: 'hi' }),
    ).rejects.toThrow('no login left');

    expect(acquired).toHaveLength(3);
    expect(provider.requests).toEqual(['a', 'b', 'a', 'a', 'a', 'a']);
  });

  it('goes back to a login it left when that one is free first', async () => {
    let freeAt = Infinity;
    const isFreeAgain = () => performance.now() >= freeAt;
    const provider = await startProvider(key => {
      if (key === 'b') return limitedFor(60);
      if (freeAt === Infinity) freeAt = performance.now() + 3000;
      return isFreeAgain() ? answer : limitedFor(3);
    });
    const { pool, acquired, released } = createPool(['a', 'b'], {
      isFreeAgain,
    });
    const startedAt = performance.now();

    const result = await createPoolAgent(pool, provider.baseUrl).run({
      prompt: 'hi',
    });

    // On one login the run would also end after the waits of 2 and 4 s.
    expect(performance.now() - startedAt).toBeLessThan(10_000);
    expect(result.account).toEqual({ id: 'a' });
    expect(provider.requests).toEqual(['a', 'b', 'b', 'b', 'a']);
    expect(acquired.map(({ triedKeys }) => triedKeys)).toEqual([
      [],
      ['a'],
      ['a', 'b'],
    ]);
    expect(released).toEqual([
      ['a', '429'],
      ['b', '429'],
      ['a', undefined],
    ]);
  });

  it('goes back once to each login, and then waits', async () => {
    const provider = await startProvider(() => limitedFor(60));
    const { pool, acquired } = createPool(['a', 'b'], {
      isFreeAgain: () => true,
    });

    await expect(
      createPoolAgent(pool, provider.baseUrl).run({ prompt: 'hi' }),
    ).rejects.toThrow('no login left');

    expect(provider.requests).toEqual(['a', 'b', 'a', 'b', 'b', 'b', 'b']);
    expect(acquired.map(({ leftKeys }) => leftKeys)).toEqual([
      undefined,
      [],
      ['a'],
      ['b'],
    ]);
  });

  it('keeps the login for an error that another login would get too', async () => {
    const provider = await startProvider((_key, count) =>
      count === 0 ? { status: 500 } : answer,
    );
    const { pool, asked } = createPool(['a', 'b']);

    await createPoolAgent(pool, provider.baseUrl).run({ prompt: 'hi' });

    expect(asked).toEqual(['a']);
    expect(provider.requests).toEqual(['a', 'a']);
  });

  it('sends nothing more to the login it leaves, not even a queued message', async () => {
    const provider = await startProvider((key, count) =>
      key === 'a' && count === 0 ? limitedFor(20) : { text: `from ${key}` },
    );
    const { pool, released } = createPool(['a', 'b']);
    let isQueued = false;

    const result = await createPoolAgent(pool, provider.baseUrl, {
      pi: {
        extensions: [
          pi => {
            pi.registerProvider('anthropic', { baseUrl: provider.baseUrl });
            pi.on('agent_end', () => {
              if (isQueued) return;
              isQueued = true;
              pi.sendUserMessage('one more thing', { deliverAs: 'followUp' });
            });
          },
        ],
      },
    }).run({ prompt: 'hi' });

    expect(provider.requests).toEqual(['a', 'b']);
    expect(result.text).toBe('from b');
    expect(released.map(([key]) => key)).toEqual(['a', 'b']);
  });

  it('returns a lease that comes after the wait, and goes on', async () => {
    const provider = await startProvider((_key, count) =>
      count === 0 ? limitedFor(0) : { text: 'from a' },
    );
    let arrive: () => void = () => undefined;
    const { pool, released } = createPool(['a', 'b'], {
      beforeReplace: () => new Promise<void>(resolve => (arrive = resolve)),
    });

    const result = await createPoolAgent(pool, provider.baseUrl).run({
      prompt: 'hi',
    });
    arrive();
    await sleep(20);

    expect(result.text).toBe('from a');
    expect(provider.requests).toEqual(['a', 'a']);
    expect(released).toEqual([
      ['a', undefined],
      ['b', undefined],
    ]);
  });

  it('gives both logins back when the run is aborted during the switch', async () => {
    const provider = await startProvider(() => limitedFor(20));
    const controller = new AbortController();
    const { pool, released } = createPool(['a', 'b'], {
      beforeReplace: () => {
        controller.abort(new Error('stop'));
        return sleep(20);
      },
    });

    await expect(
      createPoolAgent(pool, provider.baseUrl).run({
        prompt: 'hi',
        signal: controller.signal,
      }),
    ).rejects.toThrow('stop');
    await sleep(50);

    expect(provider.requests).toEqual(['a']);
    expect(released.map(([key]) => key).sort()).toEqual(['a', 'b']);
  });

  it('stays on the login once a tool ran', async () => {
    let calls = 0;
    const provider = await startProvider((_key, count) =>
      count === 0 ? { tool: 'mail' } : count === 1 ? limitedFor(0) : answer,
    );
    const { pool, asked } = createPool(['a', 'b']);

    await createPoolAgent(pool, provider.baseUrl, {
      tools: {
        mail: {
          description: 'Send a mail.',
          schema: z.object({}),
          execute: () => {
            calls += 1;
            return 'sent';
          },
        },
      },
    }).run({ prompt: 'hi' });

    expect(asked).toEqual([]);
    expect(calls).toBe(1);
    expect(provider.requests).toEqual(['a', 'a', 'a']);
  });

  it('continues a thread on the other login, and streams the answer once', async () => {
    let isLimited = false;
    const provider = await startProvider(key =>
      key === 'a' && isLimited ? limitedFor(20) : { text: `from ${key}` },
    );
    const { pool } = createPool(['a', 'b']);
    const agent = createPoolAgent(pool, provider.baseUrl);
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    isLimited = true;

    const run = agent.stream({ prompt: 'two', thread });
    let streamed = '';
    for await (const delta of run.textStream) streamed += delta;
    await run.result;

    expect(streamed).toBe('from b');
    expect(provider.requests).toEqual(['a', 'a', 'b']);
    expect(thread.messages.map(({ content }) => content)).toEqual([
      'one',
      'from a',
      'two',
      'from b',
    ]);
  });

  it('returns the object of a schema run from the other login', async () => {
    const provider = await startProvider(key =>
      key === 'a'
        ? limitedFor(20)
        : { tool: 'submitResult', input: { city: 'Riga' } },
    );
    const { pool } = createPool(['a', 'b']);

    const result = await createPoolAgent(pool, provider.baseUrl).run({
      prompt: 'hi',
      schema: z.object({ city: z.string() }),
    });

    expect(result.data).toEqual({ city: 'Riga' });
    expect(provider.requests.slice(0, 2)).toEqual(['a', 'b']);
    expect(provider.requests.filter(key => key === 'a')).toHaveLength(1);
  });

  it('moves within the pool of a chain, not to the next source', async () => {
    const provider = await startProvider(key =>
      key === 'first' ? { status: 401 } : key === 'a' ? limitedFor(20) : answer,
    );
    const { pool, acquired } = createPool(['a', 'b']);
    const fallbacks: unknown[] = [];

    const result = await createPoolAgent(pool, provider.baseUrl, {
      credentials: [
        { type: 'apiKeys', keys: { anthropic: 'first' } },
        { type: 'pool', pool },
        { type: 'apiKeys', keys: { anthropic: 'last' } },
      ],
      events: {
        onCredentialFallback: ({ from, to }) => fallbacks.push([from, to]),
      },
    }).run({ prompt: 'hi' });

    expect(result.account).toEqual({ id: 'b' });
    expect(provider.requests).toEqual(['first', 'a', 'b']);
    expect(acquired.map(({ attempt }) => attempt)).toEqual([1, 2]);
    expect(fallbacks).toEqual([
      ['apiKeys', 'pool'],
      ['pool', 'pool'],
    ]);
  });

  it('moves a child run while its parent keeps the login', async () => {
    // The parent asks for the tool first; only the child is limited.
    const provider = await startProvider((key, count) => {
      if (key === 'a') {
        return count === 0
          ? { tool: 'ask' }
          : count === 1
            ? limitedFor(20)
            : { text: 'parent done' };
      }
      return { text: 'child done' };
    });
    const { pool, acquired } = createPool(['a', 'b']);
    const child = createPoolAgent(pool, provider.baseUrl);

    const result = await createPoolAgent(pool, provider.baseUrl, {
      tools: {
        ask: {
          description: 'Ask the child.',
          schema: z.object({}),
          execute: async () => (await child.run({ prompt: 'child' })).text,
        },
      },
    }).run({ prompt: 'parent' });

    expect(result.text).toBe('parent done');
    expect(provider.requests).toEqual(['a', 'a', 'b', 'a']);
    expect(acquired.map(({ parent }) => parent?.key)).toEqual([
      undefined,
      'a',
      'a',
    ]);
  });

  it('holds no slot of the limited login afterwards', async () => {
    const provider = await startProvider(key =>
      key === 'a' ? limitedFor(20) : answer,
    );
    const limiter = createConcurrencyLimiter({ maxConcurrent: 1 });
    const { pool } = createPool(['a', 'b'], {
      lease: { concurrency: { limiter } },
    });

    await Promise.all(
      [1, 2, 3].map(() =>
        createPoolAgent(pool, provider.baseUrl).run({ prompt: 'hi' }),
      ),
    );

    expect(provider.requests.filter(key => key === 'a')).toHaveLength(3);
    expect(provider.requests.filter(key => key === 'b')).toHaveLength(3);
    expect(await limiter.stats()).toMatchObject({ active: 0, queued: 0 });
  });
});
