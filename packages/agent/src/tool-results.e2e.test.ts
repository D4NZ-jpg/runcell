/**
 * Host tool results through the real Pi agent loop and the real harness
 * submission path. A Pi extension registers a scripted in-process provider,
 * as in `concurrency.e2e.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { readUIMessageStream } from 'ai';
import { z } from 'zod';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { tinyPdf } from './pdf-pages.fixture.js';
import { createThread } from './thread.js';
import type {
  ToolExecuteContext,
  UIChatMessage,
  UIMessageChunk,
  UIMessageStreamOptions,
} from './types.js';
import { uiChatMessagesToRunInput } from './ui-message-stream.js';

interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface ToolResultMessage {
  toolName: string;
  content: { type: string; text?: string }[];
  isError: boolean;
}

function message(content: unknown[], stopReason: string) {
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
 * Register `fake/model`. Each request records the tool results in its
 * transcript; a request with none issues `toolCalls`, later ones say "done".
 */
function fakeProvider(toolCalls: ToolCall[]): ExtensionFactory & {
  transcripts: ToolResultMessage[][];
} {
  const transcripts: ToolResultMessage[][] = [];
  const factory: ExtensionFactory = pi => {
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
      streamSimple: (_model, context) => {
        const toolResults = (context.messages as { role: string }[]).filter(
          (m): m is ToolResultMessage & { role: string } =>
            m.role === 'toolResult',
        );
        transcripts.push(toolResults);
        const stream = createAssistantMessageEventStream();
        setTimeout(() => {
          if (toolResults.length === 0) {
            stream.push({
              type: 'done',
              reason: 'toolUse',
              message: message(
                toolCalls.map(call => ({ type: 'toolCall', ...call })),
                'toolUse',
              ),
            } as never);
            return;
          }
          const partial = message([{ type: 'text', text: '' }], 'stop');
          stream.push({ type: 'start', partial } as never);
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: 'done',
            partial,
          } as never);
          stream.push({
            type: 'done',
            reason: 'stop',
            message: message([{ type: 'text', text: 'done' }], 'stop'),
          } as never);
        }, 15);
        return stream;
      },
    });
  };
  return Object.assign(factory, { transcripts });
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

const credentials = { type: 'apiKeys', keys: { fake: 'x' } } as const;

describe('host tool results (end to end)', { timeout: 30_000 }, () => {
  it('delivers a host result that finishes during a tool_call hook', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'ping', arguments: {} },
    ]);
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        ping: {
          description: 'Ping.',
          schema: z.object({}),
          execute: () => 'pong',
        },
      },
      pi: { extensions: [provider, slowToolCallHook] },
    });

    const result = await agent.run({ prompt: 'go', timeoutMs: 10_000 });

    expect(result.text).toBe('done');
    expect(provider.transcripts[1]).toEqual([
      expect.objectContaining({
        toolName: 'ping',
        content: [{ type: 'text', text: 'pong' }],
        isError: false,
      }),
    ]);
  });

  it('records a structured result as a successful call in the thread journal', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'submitResult', arguments: { answer: 42 } },
    ]);
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      pi: { extensions: [provider] },
    });
    const thread = createThread();

    const first = await agent.run({
      prompt: 'go',
      schema: z.object({ answer: z.number() }),
      thread,
      timeoutMs: 10_000,
    });
    expect(first.data).toEqual({ answer: 42 });

    // The next turn resumes the journal the first run captured.
    await agent.run({ prompt: 'again', thread, timeoutMs: 10_000 });
    expect(provider.transcripts[1]).toEqual([
      expect.objectContaining({
        toolName: 'submitResult',
        content: [{ type: 'text', text: '{"ok":true}' }],
        isError: false,
      }),
    ]);
  });

  it.each([
    ['before', ['grep', 'submitResult']],
    ['after', ['submitResult', 'grep']],
  ])(
    'stores and reports the matches of a grep called %s submitResult in one message',
    async (_, names) => {
      const calls: Record<string, Record<string, unknown>> = {
        grep: { pattern: 'const', limit: 2 },
        submitResult: { answer: 42 },
      };
      const provider = fakeProvider(
        names.map((name, index) => ({
          id: `call-${index}`,
          name,
          arguments: calls[name] ?? {},
        })),
      );
      const results: { name: string; output: unknown }[] = [];
      const agent = createAgent({
        model: 'fake/model',
        credentials,
        pi: { extensions: [provider] },
      });
      const thread = createThread();

      const first = await agent.run({
        prompt: 'go',
        schema: z.object({ answer: z.number() }),
        thread,
        // Enough files for the virtual sandbox to stop the search early.
        files: Array.from({ length: 120 }, (_file, index) => ({
          path: `src/f${String(index).padStart(3, '0')}.ts`,
          text: 'const value = 1;\n',
        })),
        events: {
          onToolResult: ({ name, output }) => results.push({ name, output }),
        },
        timeoutMs: 10_000,
      });
      expect(first.data).toEqual({ answer: 42 });
      const matches =
        'src/f000.ts:1:const value = 1;\nsrc/f001.ts:1:const value = 1;';
      expect(results).toEqual([{ name: 'grep', output: matches }]);

      // The next turn resumes the journal the first run captured.
      await agent.run({ prompt: 'again', thread, timeoutMs: 10_000 });
      expect(
        provider.transcripts[1]?.find(({ toolName }) => toolName === 'grep'),
      ).toMatchObject({
        content: [{ type: 'text', text: matches }],
        isError: false,
      });
    },
  );

  it('shows the model an image the built-in read tool reads, and only its summary to callbacks', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('rest-of-the-image'),
    ]);
    const base64 = png.toString('base64');
    const provider = fakeProvider([
      { id: 'call-0', name: 'read', arguments: { file_path: 'pic.png' } },
    ]);
    const results: { name: string; output: unknown }[] = [];
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      pi: { extensions: [provider] },
      events: {
        onToolResult: ({ name, output }) => results.push({ name, output }),
      },
    });

    const run = agent.stream({
      prompt: 'go',
      files: [{ path: 'pic.png', bytes: png }],
      timeoutMs: 10_000,
    });
    const chunks: unknown[] = [];
    for await (const chunk of run.toUIMessageStream()) {
      chunks.push(chunk);
    }
    await run.result;

    const summary = `Read image file [image/png] (${png.byteLength} bytes)`;
    expect(provider.transcripts[1]).toEqual([
      expect.objectContaining({
        toolName: 'read',
        content: [
          { type: 'text', text: summary },
          { type: 'image', data: base64, mimeType: 'image/png' },
        ],
        isError: false,
      }),
    ]);
    expect(results).toEqual([{ name: 'read', output: summary }]);
    expect(JSON.stringify(chunks)).toContain(summary);
    expect(JSON.stringify([results, chunks])).not.toContain(base64);
  });

  describe('page images of the built-in readPdfPages tool', () => {
    const userMessage: UIChatMessage = {
      role: 'user',
      parts: [
        { type: 'text', text: 'read it' },
        {
          type: 'file',
          mediaType: 'application/pdf',
          filename: 'a.pdf',
          url: `data:application/pdf;base64,${Buffer.from(tinyPdf()).toString('base64')}`,
        },
      ],
    };

    /** One chat turn that renders page 1, as the AI SDK client stores it. */
    async function readPageInChat(options?: UIMessageStreamOptions) {
      const provider = fakeProvider([
        {
          id: 'call-0',
          name: 'readPdfPages',
          arguments: { path: 'attachments/a.pdf', pages: [1] },
        },
      ]);
      const results: unknown[] = [];
      const agent = createAgent({
        model: 'fake/model',
        credentials,
        pi: { extensions: [provider] },
        events: { onToolResult: ({ output }) => results.push(output) },
      });
      const run = agent.stream({ messages: [userMessage], timeoutMs: 20_000 });
      const chunks: UIMessageChunk[] = [];
      for await (const chunk of run.toUIMessageStream(options)) {
        chunks.push(chunk);
      }
      await run.result;
      let assistantMessage;
      for await (const message of readUIMessageStream({
        stream: ReadableStream.from(chunks),
      })) {
        assistantMessage = message;
      }
      const image = provider.transcripts[1]?.[0]?.content[1] as
        { type: string; data: string; mimeType: string } | undefined;
      return { assistantMessage, image, results };
    }

    const summary = {
      type: 'text',
      text: 'attachments/a.pdf: rendered page(s) 1 of 1.',
    };

    it('reach the model and callbacks, but the browser gets their type and size', async () => {
      const { assistantMessage, image, results } = await readPageInChat();

      expect(image).toMatchObject({ type: 'image', mimeType: 'image/png' });
      const data = image?.data ?? '';
      const bytes = Buffer.from(data, 'base64').byteLength;
      expect(bytes).toBeGreaterThan(100);
      expect(results).toEqual([
        [summary, { type: 'image', data, mediaType: 'image/png' }],
      ]);
      expect(assistantMessage?.parts).toContainEqual(
        expect.objectContaining({
          type: 'tool-readPdfPages',
          state: 'output-available',
          output: [
            summary,
            {
              type: 'text',
              text: `Page image not sent [image/png] (${bytes} bytes)`,
            },
          ],
        }),
      );
      expect(JSON.stringify(assistantMessage)).not.toContain(data);
    });

    it('reach the browser with sendTools: { readPdfPages: true }', async () => {
      const { assistantMessage, image } = await readPageInChat({
        sendTools: { readPdfPages: true },
      });

      expect(assistantMessage?.parts).toContainEqual(
        expect.objectContaining({
          type: 'tool-readPdfPages',
          output: [
            summary,
            { type: 'image', data: image?.data, mediaType: 'image/png' },
          ],
        }),
      );
    });

    it('are not read from messages that an older client posts back', async () => {
      const withImages = await readPageInChat({
        sendTools: { readPdfPages: true },
      });
      const withoutImages = await readPageInChat();
      const nextTurn = (assistantMessage: unknown) =>
        uiChatMessagesToRunInput([
          userMessage,
          assistantMessage as UIChatMessage,
          { role: 'user', parts: [{ type: 'text', text: 'next' }] },
        ]);

      const input = nextTurn(withImages.assistantMessage);
      expect(input).toEqual(nextTurn(withoutImages.assistantMessage));
      expect(input.prompt).toContain('Assistant: done');
      expect(input.files.map(file => file.path)).toEqual(['attachments/a.pdf']);
    });
  });

  it('fails a hidden host call whose id another running call shares', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'hidden', arguments: {} },
      // Built-in `read` without `file_path` fails validation at once, so its
      // result arrives while `hidden` is still running.
      { id: 'call-0', name: 'read', arguments: {} },
    ]);
    const results: { name: string; output: unknown }[] = [];
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        hidden: {
          description: 'Secret.',
          schema: z.object({}),
          execute: () => 'SECRET',
        },
      },
      pi: { extensions: [provider, slowToolCallHook] },
      events: {
        onToolResult: ({ name, output }) => results.push({ name, output }),
      },
    });

    const run = agent.stream({ prompt: 'go', timeoutMs: 10_000 });
    const chunks: unknown[] = [];
    for await (const chunk of run.toUIMessageStream({
      sendTools: { hidden: false },
    })) {
      chunks.push(chunk);
    }
    await run.result;

    const read = results.find(result => result.name === 'read');
    expect(read?.output).toContain('file_path');
    expect(provider.transcripts[1]).toContainEqual(
      expect.objectContaining({
        toolName: 'hidden',
        content: [{ type: 'text', text: '{"error":"duplicate tool call id"}' }],
        isError: true,
      }),
    );
    expect(
      JSON.stringify([results, chunks, provider.transcripts]),
    ).not.toContain('SECRET');
  });

  it('never hands a hidden result to another host call that reuses its id', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'hidden', arguments: {} },
      { id: 'call-0', name: 'visible', arguments: {} },
    ]);
    const results: { name: string; output: unknown }[] = [];
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        hidden: {
          description: 'Secret.',
          schema: z.object({}),
          execute: () => 'SECRET',
        },
        visible: {
          description: 'Public.',
          schema: z.object({}),
          execute: () => 'PUBLIC',
        },
      },
      // `hidden` is blocked after the host submitted its result; Pi then
      // runs `visible` under the same id.
      pi: { extensions: [provider, blockingToolCallHook('hidden')] },
      events: {
        onToolResult: ({ name, output }) => results.push({ name, output }),
      },
    });

    const run = agent.stream({ prompt: 'go', timeoutMs: 10_000 });
    const chunks: unknown[] = [];
    for await (const chunk of run.toUIMessageStream({
      sendTools: { hidden: false },
    })) {
      chunks.push(chunk);
    }
    await run.result;

    expect(results).toContainEqual({ name: 'hidden', output: 'blocked' });
    expect(results).toContainEqual({ name: 'visible', output: 'PUBLIC' });
    expect(provider.transcripts[1]).toEqual([
      expect.objectContaining({
        toolName: 'hidden',
        content: [{ type: 'text', text: 'blocked' }],
        isError: true,
      }),
      expect.objectContaining({
        toolName: 'visible',
        content: [{ type: 'text', text: 'PUBLIC' }],
        isError: false,
      }),
    ]);
    expect(
      JSON.stringify([results, chunks, provider.transcripts]),
    ).not.toContain('SECRET');
  });

  it('fails a host call that reuses the id of a blocked call whose result is still due', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'hidden', arguments: {} },
      { id: 'call-0', name: 'visible', arguments: {} },
    ]);
    const results: { name: string; output: unknown }[] = [];
    let releaseHidden: (() => void) | undefined;
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        hidden: {
          description: 'Secret.',
          schema: z.object({}),
          // Finishes only after Pi blocked the call and started `visible`
          // under the same id, while `visible` waits in its hook.
          execute: () =>
            new Promise<string>(resolve => {
              releaseHidden = () => {
                setTimeout(() => {
                  resolve('SECRET');
                }, 5);
              };
            }),
        },
        visible: {
          description: 'Public.',
          schema: z.object({}),
          execute: () => 'PUBLIC',
        },
      },
      pi: { extensions: [provider, blockingToolCallHook('hidden')] },
      events: {
        onToolCall: ({ name }) => {
          if (name === 'visible') releaseHidden?.();
        },
        onToolResult: ({ name, output }) => results.push({ name, output }),
      },
    });

    const run = agent.stream({ prompt: 'go', timeoutMs: 10_000 });
    const chunks: unknown[] = [];
    for await (const chunk of run.toUIMessageStream({
      sendTools: { hidden: false },
    })) {
      chunks.push(chunk);
    }
    await run.result;

    // The harness keys its own tool state by id as well and reports no
    // result for this batch to callbacks or the UI stream; the model must
    // still see each call fail under its own name.
    expect(provider.transcripts[1]).toEqual([
      expect.objectContaining({
        toolName: 'hidden',
        content: [{ type: 'text', text: 'blocked' }],
        isError: true,
      }),
      expect.objectContaining({
        toolName: 'visible',
        content: [{ type: 'text', text: '{"error":"duplicate tool call id"}' }],
        isError: true,
      }),
    ]);
    expect(
      JSON.stringify([results, chunks, provider.transcripts]),
    ).not.toContain('SECRET');
  });
});

/** Resolve with the signal's reason once it aborts. */
function abortReason(signal: AbortSignal): Promise<unknown> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve(signal.reason);
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        resolve(signal.reason);
      },
      { once: true },
    );
  });
}

describe('host tool execute context (end to end)', { timeout: 30_000 }, () => {
  it('passes the reported tool call id and a live abort signal to execute', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'ping', arguments: {} },
    ]);
    const ids: string[] = [];
    let context: ToolExecuteContext | undefined;
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        ping: {
          description: 'Ping.',
          schema: z.object({}),
          execute: (_input, executeContext) => {
            context = executeContext;
            return 'pong';
          },
        },
      },
      pi: { extensions: [provider] },
      events: {
        onToolCall: ({ id }) => ids.push(id),
        onToolResult: ({ id }) => ids.push(id),
      },
    });

    const result = await agent.run({ prompt: 'go', timeoutMs: 10_000 });

    expect(result.text).toBe('done');
    expect(context?.toolCallId).toBe('call-0');
    expect(ids).toEqual(['call-0', 'call-0']);
    expect(context?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(context?.abortSignal.aborted).toBe(false);
  });

  it('aborts the tool signal when the caller aborts', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'wait', arguments: {} },
    ]);
    const controller = new AbortController();
    const reason = new Error('caller stopped');
    let toolReason: unknown;
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        wait: {
          description: 'Wait.',
          schema: z.object({}),
          execute: async (_input, { abortSignal }: ToolExecuteContext) => {
            toolReason = await abortReason(abortSignal);
            return 'stopped';
          },
        },
      },
      pi: { extensions: [provider] },
      events: {
        onToolCall: () => {
          controller.abort(reason);
        },
      },
    });

    await expect(
      agent.run({ prompt: 'go', timeoutMs: 10_000, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'TurnError', cause: reason });
    expect(toolReason).toBe(reason);
  });

  it('aborts the tool signal when the run exceeds its time budget', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'wait', arguments: {} },
    ]);
    let toolReason: unknown;
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        wait: {
          description: 'Wait.',
          schema: z.object({}),
          execute: async (_input, { abortSignal }: ToolExecuteContext) => {
            toolReason = await abortReason(abortSignal);
            return 'stopped';
          },
        },
      },
      pi: { extensions: [provider] },
    });

    // The budget also covers the start of the session on a busy machine.
    await expect(agent.run({ prompt: 'go', timeoutMs: 3_000 })).rejects.toThrow(
      'time budget',
    );
    expect(toolReason).toBeInstanceOf(DOMException);
    expect((toolReason as DOMException).name).toBe('TimeoutError');
  });

  it('aborts a child run tool signal when the parent run aborts', async () => {
    const childProvider = fakeProvider([
      { id: 'call-0', name: 'wait', arguments: {} },
    ]);
    const controller = new AbortController();
    const reason = new Error('parent stopped');
    let toolReason: unknown;
    const child = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        wait: {
          description: 'Wait.',
          schema: z.object({}),
          execute: async (_input, { abortSignal }: ToolExecuteContext) => {
            toolReason = await abortReason(abortSignal);
            return 'stopped';
          },
        },
      },
      pi: { extensions: [childProvider] },
      events: {
        onToolCall: () => {
          controller.abort(reason);
        },
      },
    });
    const parentProvider = fakeProvider([
      { id: 'call-0', name: 'delegate', arguments: {} },
    ]);
    const parent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        delegate: {
          description: 'Run the child.',
          schema: z.object({}),
          execute: () => child.run({ prompt: 'go', timeoutMs: 10_000 }),
        },
      },
      pi: { extensions: [parentProvider] },
    });

    await expect(
      parent.run({
        prompt: 'go',
        timeoutMs: 10_000,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'TurnError', cause: reason });
    expect(toolReason).toBe(reason);
  });

  it('aborts the tool signal with an AbortError when submitResult ends the turn', async () => {
    const provider = fakeProvider([
      { id: 'call-0', name: 'submitResult', arguments: { answer: 42 } },
      { id: 'call-1', name: 'wait', arguments: {} },
    ]);
    let toolReason: unknown;
    const agent = createAgent({
      model: 'fake/model',
      credentials,
      tools: {
        wait: {
          description: 'Wait.',
          schema: z.object({}),
          execute: async (_input, { abortSignal }: ToolExecuteContext) => {
            toolReason = await abortReason(abortSignal);
            return 'stopped';
          },
        },
      },
      pi: { extensions: [provider] },
    });

    const result = await agent.run({
      prompt: 'go',
      schema: z.object({ answer: z.number() }),
      timeoutMs: 10_000,
    });

    expect(result.data).toEqual({ answer: 42 });
    expect(toolReason).toBeInstanceOf(DOMException);
    expect((toolReason as DOMException).name).toBe('AbortError');
  });
});
