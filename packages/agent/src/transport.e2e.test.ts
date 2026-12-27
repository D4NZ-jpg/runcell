/**
 * Transport tests through the real harness agent and Pi agent loop.
 */
import { describe, expect, it } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createConcurrencyLimiter } from './concurrency-limiter.js';
import { createAgent } from './create-agent.js';
import type {
  AuthBlob,
  CredentialPool,
  CredentialStore,
} from './credentials.js';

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

/** Register `fake/model`, recording the options of each request. */
function recordingProvider(
  requests: Record<string, unknown>[],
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
      streamSimple: (_model, _context, options) => {
        requests.push({ ...options });
        const stream = createAssistantMessageEventStream();
        const message = {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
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
          recordingProvider([]),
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
        transport: 'sse',
        httpIdleTimeoutMs: 120_000,
      }),
    ]);
  });
});
