/**
 * Host tool round trips through the real Pi agent loop. A Pi extension
 * registers a scripted in-process provider, so the turn runs Pi's own tool
 * execution order (`tool_execution_start`, extension hooks, `execute`).
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type {
  HarnessV1NetworkSandboxSession,
  HarnessV1StreamPart,
} from '@ai-sdk/harness';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { createPiSession, loadPiCodingAgent } from './pi-session';

// The first session loads Pi's engine; keep that out of the first test's budget.
beforeAll(async () => {
  await loadPiCodingAgent();
}, 60_000);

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
  rounds = 1,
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
            index < rounds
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

/** Block `toolName` after the host had time to submit its result. */
function blockingToolCallHook(toolName: string): ExtensionFactory {
  return pi => {
    pi.on('tool_call', async event => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return event.toolName === toolName
        ? { block: true, reason: 'blocked' }
        : undefined;
    });
  };
}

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
  options: {
    sandboxSession?: HarnessV1NetworkSandboxSession;
    onProviderRequest?: () => void;
  } = {},
) {
  return createPiSession({
    sessionId,
    sandboxSession: options.sandboxSession ?? createSandboxSession(),
    sessionWorkDir: `/sandbox/${sessionId}`,
    settings: {
      model: 'fake/model',
      auth: { customEnv: { FAKE_API_KEY: 'x' } },
      extensionFactories,
      activateAllExtensionTools: true,
      ...(options.onProviderRequest
        ? { onProviderRequest: options.onProviderRequest }
        : {}),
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
      expect.objectContaining({
        toolName: 'hidden',
        result: '{"error":"duplicate tool call id"}',
        isError: true,
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        toolName: 'read',
        result: expect.stringContaining('file_path'),
        isError: true,
      }),
    );
    expect(JSON.stringify(parts)).not.toContain('SECRET');
  });

  it('drops an early host result when its call is blocked before Pi runs it', async () => {
    const session = await startSession('pi-blocked-early-result', [
      fakeProvider([
        { id: 'call-0', name: 'hidden' },
        { id: 'call-0', name: 'visible' },
      ]),
      blockingToolCallHook('hidden'),
    ]);
    const parts: HarnessV1StreamPart[] = [];
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'hidden' }, { name: 'visible' }],
      emit: part => {
        parts.push(part);
        if (part.type === 'tool-call') {
          void control.submitToolResult({
            toolCallId: part.toolCallId,
            output: part.toolName === 'hidden' ? 'SECRET' : 'PUBLIC',
          });
        }
      },
    });
    await control.done;
    await session.doDestroy();

    const results = parts.filter(part => part.type === 'tool-result');
    expect(results).toHaveLength(2);
    expect(results).toContainEqual(
      expect.objectContaining({
        toolName: 'hidden',
        result: 'blocked',
        isError: true,
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({ toolName: 'visible', result: 'PUBLIC' }),
    );
    expect(JSON.stringify(parts)).not.toContain('SECRET');
  });

  it('fails a call that reuses the id of a blocked call whose host result is still due', async () => {
    const session = await startSession('pi-blocked-late-result', [
      fakeProvider([
        { id: 'call-0', name: 'hidden' },
        { id: 'call-0', name: 'visible' },
      ]),
      blockingToolCallHook('hidden'),
    ]);
    const parts: HarnessV1StreamPart[] = [];
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'hidden' }, { name: 'visible' }],
      emit: part => {
        parts.push(part);
        // The host finishes `hidden` only after Pi blocked it and started
        // `visible` under the same id, while `visible` waits in its hook.
        if (part.type !== 'tool-call' || part.toolName !== 'visible') return;
        void control.submitToolResult({
          toolCallId: part.toolCallId,
          output: 'PUBLIC',
        });
        void control.submitToolResult({
          toolCallId: part.toolCallId,
          output: 'SECRET',
        });
      },
    });
    await control.done;
    await session.doDestroy();

    const results = parts.filter(part => part.type === 'tool-result');
    expect(results).toHaveLength(2);
    expect(results).toContainEqual(
      expect.objectContaining({
        toolName: 'hidden',
        result: 'blocked',
        isError: true,
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        toolName: 'visible',
        result: '{"error":"duplicate tool call id"}',
        isError: true,
      }),
    );
    expect(JSON.stringify(parts)).not.toContain('SECRET');
  });

  it('accepts an id again once the late host result of its blocked call arrived', async () => {
    const session = await startSession('pi-late-result-then-reuse', [
      fakeProvider([{ id: 'call-0', name: 'lookup' }], 2),
      pi => {
        let calls = 0;
        pi.on('tool_call', () =>
          Promise.resolve(
            calls++ === 0 ? { block: true, reason: 'blocked' } : undefined,
          ),
        );
      },
    ]);
    const parts: HarnessV1StreamPart[] = [];
    let submissions = 0;
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'lookup' }],
      emit: part => {
        parts.push(part);
        // The first result arrives after its call ended, before the next step.
        const isDue =
          submissions === 0
            ? part.type === 'tool-result'
            : part.type === 'tool-call';
        if (!isDue) return;
        void control.submitToolResult({
          toolCallId: 'call-0',
          output: submissions++ === 0 ? 'LATE' : 'FRESH',
        });
      },
    });
    await control.done;
    await session.doDestroy();

    expect(
      parts.flatMap(part => (part.type === 'tool-result' ? [part.result] : [])),
    ).toEqual(['blocked', 'FRESH']);
  });

  it('fails every waiting host call whose id another active call shares', async () => {
    const session = await startSession('pi-shared-id-waiting', [
      fakeProvider([
        { id: 'call-0', name: 'hidden' },
        { id: 'call-0', name: 'visible' },
      ]),
    ]);
    const parts: HarnessV1StreamPart[] = [];
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'hidden' }, { name: 'visible' }],
      emit: part => {
        parts.push(part);
        if (part.type !== 'tool-call') return;
        const submit = () =>
          void control.submitToolResult({
            toolCallId: part.toolCallId,
            output: part.toolName === 'hidden' ? 'SECRET' : 'PUBLIC',
          });
        // `hidden` finishes after Pi awaits both calls, `visible` at once.
        if (part.toolName === 'hidden') setTimeout(submit, 50);
        else submit();
      },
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

    const results = parts.filter(part => part.type === 'tool-result');
    expect(results).toHaveLength(2);
    for (const name of ['hidden', 'visible']) {
      expect(results).toContainEqual(
        expect.objectContaining({
          toolName: name,
          result: '{"error":"duplicate tool call id"}',
          isError: true,
        }),
      );
    }
    expect(JSON.stringify(parts)).not.toContain('SECRET');
  });

  it('sends no request when the turn is cancelled during setup', async () => {
    const abort = new AbortController();
    const sandboxSession = createSandboxSession();
    const onProviderRequest = vi.fn();
    const session = await startSession('pi-abort-setup', [fakeProvider([], 0)], {
      sandboxSession,
      onProviderRequest,
    });
    const first = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: () => undefined,
    });
    await first.done;
    onProviderRequest.mockClear();
    // A later turn syncs the workspace with a sandbox command; cancel then.
    vi.mocked(sandboxSession.run).mockImplementationOnce(async () => {
      abort.abort(new Error('caller cancelled'));
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const parts: HarnessV1StreamPart[] = [];

    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'ping' }],
      emit: part => {
        parts.push(part);
      },
      abortSignal: abort.signal,
    });
    await control.done;
    // Time for a prompt that had started anyway to reach the provider.
    await new Promise(resolve => setTimeout(resolve, 100));
    await session.doDestroy();

    expect(onProviderRequest).not.toHaveBeenCalled();
    expect(parts).toEqual([
      { type: 'stream-start' },
      { type: 'error', error: abort.signal.reason },
    ]);
  });

  it('ends the turn on abort when the host result never arrives', async () => {
    const session = await startSession('pi-lost-result', [
      fakeProvider([{ id: 'call-0', name: 'lookup' }]),
    ]);
    const abort = new AbortController();
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'lookup' }],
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

  it.each(['context', 'message_end'] as const)(
    'sends the transcript when a %s handler is registered as the turn starts',
    async event => {
      const mask = <T>(value: T): T =>
        JSON.parse(JSON.stringify(value).replaceAll('SECRET', '****')) as T;
      const requests: { role: string; content: unknown }[][] = [];
      let register = () => {};
      const session = await createPiSession({
        sessionId: `pi-late-${event}`,
        sandboxSession: createSandboxSession(),
        sessionWorkDir: `/sandbox/pi-late-${event}`,
        settings: {
          model: 'fake/claude-model',
          auth: { customEnv: { FAKE_API_KEY: 'x' } },
          priorTurns: {
            turns: [
              { role: 'user', text: 'one' },
              { role: 'assistant', text: 'SECRET' },
            ],
            prompt: 'two',
          },
          extensionFactories: [
            pi => {
              pi.registerProvider('fake', {
                baseUrl: 'http://fake.invalid',
                apiKey: 'fake-key',
                api: 'anthropic-messages',
                models: [
                  {
                    id: 'claude-model',
                    name: 'Fake',
                    reasoning: false,
                    input: ['text'],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 100_000,
                    maxTokens: 1_000,
                  },
                ],
                streamSimple: (_model, { messages }) => {
                  requests.push(
                    messages.flatMap(({ role, content }) =>
                      role === 'system' ? [] : [{ role, content }],
                    ),
                  );
                  const stream = createAssistantMessageEventStream();
                  stream.push({
                    type: 'done',
                    reason: 'stop',
                    message: assistantMessage(
                      [{ type: 'text', text: 'done' }],
                      'stop',
                    ),
                  } as never);
                  return stream;
                },
              });
              register = () => {
                if (event === 'context') {
                  pi.on('context', ({ messages }) => ({
                    messages: messages.map(message =>
                      message.role === 'user' ? mask(message) : message,
                    ),
                  }));
                } else {
                  pi.on('message_end', ({ message }) => ({
                    message: mask(message),
                  }));
                }
              };
            },
          ],
        },
        isResume: false,
      });
      const control = await session.doPromptTurn({
        prompt: 'TRANSCRIPT one SECRET two',
        tools: [],
        emit: part => {
          if (part.type === 'stream-start') register();
        },
      });
      await control.done;
      await session.doDestroy();

      expect(requests).toEqual([
        [
          {
            role: 'user',
            content: [{ type: 'text', text: 'TRANSCRIPT one **** two' }],
          },
        ],
      ]);
    },
  );
});
