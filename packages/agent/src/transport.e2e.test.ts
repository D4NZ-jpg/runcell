/**
 * Transport tests through the real harness agent, Pi agent loop and Pi's
 * OpenAI Codex provider, with `fetch` and `WebSocket` replaced in-process.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createConcurrencyLimiter } from './concurrency-limiter.js';
import { createAgent } from './create-agent.js';
import { createThread } from './thread.js';
import type {
  AuthBlob,
  CredentialLease,
  CredentialPool,
  CredentialStore,
  ProviderResponseInfo,
} from './credentials.js';
import type { EngineEvent } from './types.js';

const RESPONSES = 'https://chatgpt.com/backend-api/codex/responses';
/** Longer than the 20k tokens Pi keeps out of a compaction. */
const LONG_PROMPT = 'x'.repeat(100_000);

function jwt(accountId: string): string {
  const payload = {
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: 'pro',
    },
  };
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(payload)}.signature`;
}

function memoryStore(initial: AuthBlob): CredentialStore {
  let blob = initial;
  return {
    async withLock(_key, fn) {
      const { result, next } = await fn(blob);
      if (next) blob = next;
      return result;
    },
  };
}

const codexEvents = (text: string, inputTokens = 1) =>
  [
    { type: 'response.created', response: { id: 'r' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: 'm', role: 'assistant', content: [] },
    },
    {
      type: 'response.content_part.added',
      output_index: 0,
      content_index: 0,
      item_id: 'm',
      part: { type: 'output_text', text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      item_id: 'm',
      delta: text,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'message',
        id: 'm',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      },
    },
    {
      type: 'response.completed',
      response: {
        id: 'r',
        status: 'completed',
        usage: {
          input_tokens: inputTokens,
          output_tokens: 1,
          total_tokens: inputTokens + 1,
        },
      },
    },
  ]
    .map(event => `data: ${JSON.stringify(event)}\n\n`)
    .join('');

/**
 * Register `fake/model`, recording the options of each request. The provider
 * reports `inputTokens` and calls `onResponse` like Pi's HTTP providers.
 */
function recordingProvider(
  requests: Record<string, unknown>[],
  inputTokens = 1,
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
      streamSimple: (model, _context, options) => {
        requests.push({ ...options });
        void options?.onResponse?.({ status: 200, headers: {} }, model);
        const stream = createAssistantMessageEventStream();
        const message = {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          api: 'fake-api',
          provider: 'fake',
          model: 'model',
          usage: {
            input: inputTokens,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: inputTokens + 1,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        };
        setTimeout(() => {
          stream.push({ type: 'start', partial: message } as never);
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: 'ok',
            partial: message,
          } as never);
          stream.push({ type: 'done', reason: 'stop', message } as never);
        }, 5);
        return stream;
      },
    });
  };
}

describe('provider transport', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports Codex responses to a pool over SSE and never opens a WebSocket', async () => {
    const webSocket = vi.fn(() => {
      throw new Error('no WebSocket in this test');
    });
    vi.stubGlobal('WebSocket', webSocket);
    const requests: string[] = [];
    vi.stubGlobal('fetch', (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push(url);
      if (url !== RESPONSES) {
        return Promise.reject(new Error(`Unexpected request to ${url}`));
      }
      return Promise.resolve(
        new Response(codexEvents('hello'), {
          headers: {
            'content-type': 'text/event-stream',
            'x-codex-primary-used-percent': '42',
          },
        }),
      );
    });
    const responses: ProviderResponseInfo[] = [];
    const pool: CredentialPool = {
      acquire: () =>
        Promise.resolve({
          key: 'login',
          store: memoryStore({
            'openai-codex': {
              type: 'oauth',
              access: jwt('acct'),
              refresh: 'refresh',
              expires: Date.now() + 864_000_000,
              accountId: 'acct',
            },
          }),
          onResponse: response => {
            responses.push(response);
          },
          release: () => Promise.resolve(undefined),
        }),
    };
    const agent = createAgent({
      model: 'openai-codex/gpt-5.6-luna',
      credentials: { type: 'pool', pool },
    });

    const { text } = await agent.run({ prompt: 'hi', timeoutMs: 20_000 });

    expect(text).toBe('hello');
    expect(webSocket).not.toHaveBeenCalled();
    expect(requests).toEqual([RESPONSES]);
    expect(responses).toHaveLength(1);
    expect(responses[0]?.status).toBe(200);
    expect(responses[0]?.headers).toMatchObject({
      'x-codex-primary-used-percent': '42',
    });
  });

  it('sends an explicit transport and HTTP idle timeout with every request', async () => {
    const requests: Record<string, unknown>[] = [];
    const agent = createAgent({
      model: 'fake/model',
      pi: {
        extensions: [recordingProvider(requests)],
        transport: 'websocket',
        httpIdleTimeoutMs: 120_000,
      },
    });

    const { text } = await agent.run({ prompt: 'hi', timeoutMs: 20_000 });

    expect(text).toBe('ok');
    expect(requests).toEqual([
      expect.objectContaining({ transport: 'websocket', timeoutMs: 120_000 }),
    ]);
  });

  it('keeps cache warming off under a lease limit when the transport and idle timeout are set', async () => {
    const settings: Record<string, unknown>[] = [];
    const requests: Record<string, unknown>[] = [];
    const pool: CredentialPool = {
      acquire: () =>
        Promise.resolve({
          key: 'login',
          store: memoryStore({}),
          concurrency: {
            limiter: createConcurrencyLimiter({ maxConcurrent: 1 }),
          },
          release: () => Promise.resolve(undefined),
        }),
    };
    const agent = createAgent({
      model: 'fake/model',
      credentials: { type: 'pool', pool },
      pi: {
        extensions: [
          recordingProvider(requests),
          pi => {
            pi.on('turn_start', () => {
              settings.push({ ...pi.getSettings() });
            });
          },
        ],
        transport: 'sse',
        httpIdleTimeoutMs: 120_000,
      },
    });

    const { text } = await agent.run({ prompt: 'hi', timeoutMs: 20_000 });

    expect(text).toBe('ok');
    expect(settings).toEqual([
      expect.objectContaining({
        cacheWarming: 'off',
        httpIdleTimeoutMs: 120_000,
      }),
    ]);
    expect(requests).toEqual([
      expect.objectContaining({ transport: 'sse', timeoutMs: 120_000 }),
    ]);
  });

  it('reports the compaction summary of a Codex thread to the pool over SSE', async () => {
    const webSocket = vi.fn(() => {
      throw new Error('no WebSocket in this test');
    });
    vi.stubGlobal('WebSocket', webSocket);
    // Two turns fill the context window, so Pi compacts after the second one.
    const CODEX_CONTEXT_WINDOW = 272_000;
    let fetches = 0;
    vi.stubGlobal('fetch', (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== RESPONSES) {
        return Promise.reject(new Error(`Unexpected request to ${url}`));
      }
      fetches += 1;
      return Promise.resolve(
        new Response(
          codexEvents('hello', fetches <= 2 ? CODEX_CONTEXT_WINDOW - 1 : 1),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      );
    });
    const responses: { lease: number; status: number }[] = [];
    let leases = 0;
    const pool: CredentialPool = {
      acquire: () => {
        const lease = ++leases;
        return Promise.resolve<CredentialLease>({
          key: 'login',
          store: memoryStore({
            'openai-codex': {
              type: 'oauth',
              access: jwt('acct'),
              refresh: 'refresh',
              expires: Date.now() + 864_000_000,
              accountId: 'acct',
            },
          }),
          onResponse: ({ status }) => {
            responses.push({ lease, status });
          },
          release: () => Promise.resolve(undefined),
        });
      },
    };
    const compactions: EngineEvent[] = [];
    const agent = createAgent({
      model: 'openai-codex/gpt-5.6-luna',
      credentials: { type: 'pool', pool },
      events: {
        onEngineEvent: event => {
          if (event.type === 'compaction') compactions.push(event);
        },
      },
    });
    const thread = createThread();

    await agent.run({ prompt: LONG_PROMPT, thread, timeoutMs: 20_000 });
    await agent.run({ prompt: LONG_PROMPT, thread, timeoutMs: 20_000 });

    expect(compactions).toEqual([
      expect.objectContaining({ phase: 'start', reason: 'threshold' }),
      expect.objectContaining({ phase: 'end', reason: 'threshold' }),
    ]);
    expect(webSocket).not.toHaveBeenCalled();
    expect(fetches).toBe(3);
    expect(responses).toEqual([
      { lease: 1, status: 200 },
      { lease: 2, status: 200 },
      { lease: 2, status: 200 },
    ]);
  });

  it('sends the explicit transport with the compaction summary request', async () => {
    const requests: Record<string, unknown>[] = [];
    const compactions: EngineEvent[] = [];
    const agent = createAgent({
      model: 'fake/model',
      events: {
        onEngineEvent: event => {
          if (event.type === 'compaction') compactions.push(event);
        },
      },
      pi: {
        extensions: [recordingProvider(requests, 99_000)],
        transport: 'websocket',
        httpIdleTimeoutMs: 120_000,
      },
    });
    const thread = createThread();

    await agent.run({ prompt: LONG_PROMPT, thread, timeoutMs: 20_000 });
    await agent.run({ prompt: LONG_PROMPT, thread, timeoutMs: 20_000 });

    expect(compactions.map(event => event.phase)).toEqual(['start', 'end']);
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).toMatchObject({
        transport: 'websocket',
        timeoutMs: 120_000,
      });
    }
  });
});
