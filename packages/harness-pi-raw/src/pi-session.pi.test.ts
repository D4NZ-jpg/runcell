/**
 * Host tool round trips through the real Pi agent loop. A Pi extension
 * registers a scripted in-process provider, so the turn runs Pi's own tool
 * execution order (`tool_execution_start`, extension hooks, `execute`).
 */
import { describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type {
  HarnessV1NetworkSandboxSession,
  HarnessV1StreamPart,
} from '@ai-sdk/harness';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { createPiSession } from './pi-session';

function assistantMessage(content: unknown[], stopReason: string) {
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
    timestamp: Date.now(),
  };
}

/**
 * Register `fake/model`: the first request issues `toolCalls` in one batch,
 * the next one stops.
 */
function fakeProvider(
  toolCalls: { id: string; name: string }[],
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
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 1_000,
        },
      ],
      streamSimple: () => {
        const index = calls++;
        const stream = createAssistantMessageEventStream();
        setTimeout(() => {
          stream.push(
            index === 0
              ? ({
                  type: 'done',
                  reason: 'toolUse',
                  message: assistantMessage(
                    toolCalls.map(call => ({
                      type: 'toolCall',
                      ...call,
                      arguments: {},
                    })),
                    'toolUse',
                  ),
                } as never)
              : ({
                  type: 'done',
                  reason: 'stop',
                  message: assistantMessage(
                    [{ type: 'text', text: 'done' }],
                    'stop',
                  ),
                } as never),
          );
        }, 15);
        return stream;
      },
    });
  };
}

const slowToolCallHook: ExtensionFactory = pi => {
  pi.on('tool_call', async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return undefined;
  });
};

function createSandboxSession(): HarnessV1NetworkSandboxSession {
  const sandbox = {
    defaultWorkingDirectory: '/sandbox',
    destroy: vi.fn(async () => {}),
    getPortUrl: vi.fn(),
    readBinaryFile: vi.fn(async () => undefined),
    restricted: vi.fn(() => sandbox),
    run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    stop: vi.fn(async () => {}),
    writeBinaryFile: vi.fn(async () => {}),
    writeTextFile: vi.fn(async () => {}),
  };
  return sandbox as unknown as HarnessV1NetworkSandboxSession;
}

async function startSession(
  sessionId: string,
  extensionFactories: ExtensionFactory[],
) {
  return createPiSession({
    sessionId,
    sandboxSession: createSandboxSession(),
    sessionWorkDir: `/sandbox/${sessionId}`,
    skills: [],
    settings: {
      model: 'fake/model',
      auth: { customEnv: { FAKE_API_KEY: 'x' } },
      extensionFactories,
      activateAllExtensionTools: true,
    },
    isResume: false,
  });
}

describe('createPiSession with the real Pi loop', { timeout: 15_000 }, () => {
  it('delivers a host result submitted during a tool_call hook', async () => {
    const session = await startSession('pi-early-result', [
      fakeProvider([{ id: 'call-0', name: 'ping' }]),
      slowToolCallHook,
    ]);
    const parts: HarnessV1StreamPart[] = [];
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'ping' }],
      skills: [],
      emit: part => {
        parts.push(part);
        if (part.type === 'tool-call') {
          void control.submitToolResult({
            toolCallId: part.toolCallId,
            output: 'pong',
          });
        }
      },
    });
    await control.done;
    await session.doDestroy();

    expect(parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-result',
        toolName: 'ping',
        result: 'pong',
      }),
    );
    expect(parts.at(-1)).toMatchObject({ type: 'finish' });
  });

  it('never projects a host result under another call that shares its id', async () => {
    const session = await startSession('pi-shared-id', [
      fakeProvider([
        { id: 'call-0', name: 'hidden' },
        // Built-in `read` without `file_path` fails validation at once, so
        // its result event arrives while `hidden` is still running.
        { id: 'call-0', name: 'read' },
      ]),
      slowToolCallHook,
    ]);
    const parts: HarnessV1StreamPart[] = [];
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'hidden' }],
      skills: [],
      emit: part => {
        parts.push(part);
        if (part.type === 'tool-call' && part.toolName === 'hidden') {
          void control.submitToolResult({
            toolCallId: part.toolCallId,
            output: 'SECRET',
          });
        }
      },
    });
    await control.done;
    await session.doDestroy();

    const results = parts.filter(part => part.type === 'tool-result');
    expect(results).toHaveLength(2);
    expect(results).toContainEqual(
      expect.objectContaining({ toolName: 'hidden', result: 'SECRET' }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        toolName: 'read',
        result: expect.stringContaining('file_path'),
        isError: true,
      }),
    );
  });

  it('ends the turn on abort when the host result never arrives', async () => {
    const session = await startSession('pi-lost-result', [
      fakeProvider([{ id: 'call-0', name: 'lookup' }]),
    ]);
    const abort = new AbortController();
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'lookup' }],
      skills: [],
      emit: part => {
        if (part.type === 'tool-call') {
          // Give Pi time to await the tool before the time budget ends.
          setTimeout(() => {
            abort.abort(new DOMException('time budget', 'TimeoutError'));
          }, 100);
        }
      },
      abortSignal: abort.signal,
    });
    await expect(
      Promise.race([
        control.done,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('turn still pending')), 5_000),
        ),
      ]),
    ).resolves.toBeUndefined();
    await session.doDestroy();
  });
});
