/**
 * Runtime tests through the real harness agent and Pi agent loop. A Pi
 * extension registers a scripted in-process provider, so usage accounting
 * and stream normalization follow the same path production uses.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';

type Reply =
  | { text: string }
  | { toolCall: { name: string; arguments: Record<string, unknown> } }
  | { error: string };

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

/** Register `fake/model`, answering request `index` with `script(index)`. */
function fakeProvider(script: (index: number) => Reply): ExtensionFactory {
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
      streamSimple: () => {
        const index = calls++;
        const reply = script(index);
        const stream = createAssistantMessageEventStream();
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

describe('runtime through the real harness agent', { timeout: 30_000 }, () => {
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
});
