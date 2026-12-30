/**
 * Long threads through the real Pi agent loop, compaction and Anthropic
 * client, against a scripted provider on the loopback interface. Each test
 * compares threads whose old tool results are shortened after a compaction
 * with the same thread run with `keepCompactedToolResults`.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { createSandbox } from './sandbox-handle.js';
import { createThread, threadFromJSON, type Thread } from './thread.js';
import type { RunUsage } from './types.js';

const RESULT_CHARS = 30_000;

interface ProviderRequest {
  model: string;
  max_tokens: number;
  system?: unknown;
  tools?: unknown[];
  messages: { role: string; content: unknown }[];
}

/** Request bodies by conversation, the first part of the request path. */
const bodies = new Map<string, string[]>();
let server: Server;
let origin: string;

const isToolResultMessage = (message: ProviderRequest['messages'][number]) =>
  Array.isArray(message.content) &&
  message.content.some(
    (block: { type?: string }) => block.type === 'tool_result',
  );

/** Per turn: write a file, read an older one, call `big`, then answer. */
function nextBlock(request: ProviderRequest): Record<string, unknown> {
  if (!request.tools?.length) return { text: 'SUMMARY '.repeat(100).trim() };
  let turn = 0;
  let step = 0;
  for (const message of request.messages) {
    if (isToolResultMessage(message)) {
      step += 1;
      continue;
    }
    const prompt =
      message.role === 'user'
        ? /.*turn (\d+)/s.exec(JSON.stringify(message.content))
        : null;
    if (prompt) {
      turn = Number(prompt[1]);
      step = 0;
    }
  }
  const calls = [
    {
      name: 'write',
      input: { file_path: `f${turn}.txt`, content: `file ${turn}` },
    },
    { name: 'read', input: { file_path: `f${Math.max(1, turn - 3)}.txt` } },
    { name: 'big', input: { turn } },
  ];
  return calls[step] ?? { text: `answer ${turn}` };
}

function eventStream(request: ProviderRequest, id: number, bytes: number) {
  const block = nextBlock(request);
  const isText = 'text' in block;
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        model: request.model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: Math.ceil(bytes / 4), output_tokens: 1 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: isText
        ? { type: 'text', text: '' }
        : {
            type: 'tool_use',
            id: `toolu_${id}`,
            name: block['name'],
            input: {},
          },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: isText
        ? { type: 'text_delta', text: block['text'] }
        : {
            type: 'input_json_delta',
            partial_json: JSON.stringify(block['input']),
          },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: isText ? 'end_turn' : 'tool_use' },
      usage: { output_tokens: 10 },
    },
    { type: 'message_stop' },
  ];
  return events
    .map(
      event =>
        `event: ${event['type'] as string}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join('');
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const parsed = JSON.parse(body) as ProviderRequest;
      const conversation = request.url?.split('/')[1] ?? '';
      const recorded = bodies.get(conversation) ?? [];
      bodies.set(conversation, recorded);
      // Every sandbox has its own random directory name.
      recorded.push(body.replaceAll(/pi-[0-9a-f-]{36}/g, 'pi-ID'));
      const id = recorded.filter(entry => !isWarming(entry)).length;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(eventStream(parsed, id, body.length));
    });
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
});

/** Pi repeats the last request with one output token to keep a cache warm. */
const isWarming = (body: string) =>
  (JSON.parse(body) as ProviderRequest).max_tokens === 1;

function provider(
  conversation: string,
  cacheSeconds?: number,
): ExtensionFactory {
  return pi => {
    pi.registerProvider('fake', {
      baseUrl: `${origin}/${conversation}`,
      apiKey: 'fake-key',
      api: 'anthropic-messages',
      models: ['one', 'two'].map(id => ({
        id,
        name: id,
        reasoning: false,
        input: ['text' as const],
        cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
        contextWindow: 60_000,
        maxTokens: 1_000,
        ...(cacheSeconds === undefined
          ? {}
          : { promptCache: { short: cacheSeconds } }),
      })),
    });
  };
}

/** Adds a message to every request, computed from the messages Pi sends. */
const contextHandler: ExtensionFactory = pi => {
  pi.on('context', ({ messages }) => {
    const contents = messages.map(message =>
      'content' in message ? message.content : '',
    );
    const characters = JSON.stringify(contents).length;
    return {
      messages: [
        ...messages,
        {
          role: 'user' as const,
          content: `${messages.length} messages, ${characters} characters`,
          timestamp: 1,
        },
      ],
    };
  });
};

interface Conversation {
  keep: boolean | undefined;
  model?: string;
  extensions?: ExtensionFactory[];
  cacheSeconds?: number;
  toolMs?: number;
}

function createConversation(name: string) {
  const toolResults: unknown[] = [];
  const results: { text: string; usage: RunUsage }[] = [];
  const sandbox = createSandbox();
  return {
    toolResults,
    results,
    bodies: () => bodies.get(name) ?? [],
    async run(
      thread: Thread,
      [from, to]: [number, number],
      {
        keep,
        model = 'one',
        extensions = [],
        cacheSeconds,
        toolMs,
      }: Conversation,
    ) {
      const agent = createAgent({
        model: `fake/${model}`,
        credentials: { type: 'apiKeys', keys: { fake: 'x' } },
        tools: {
          big: {
            description: 'Return a lot of text.',
            schema: z.object({ turn: z.number() }),
            execute: async ({ turn }) => {
              if (toolMs) await new Promise(done => setTimeout(done, toolMs));
              return `${turn} `.repeat(RESULT_CHARS).slice(0, RESULT_CHARS);
            },
          },
        },
        events: {
          onToolResult: ({ name: toolName, output }) => {
            toolResults.push([toolName, output]);
          },
        },
        pi: {
          extensions: [provider(name, cacheSeconds), ...extensions],
          keepCompactedToolResults: keep,
        },
      });
      for (let turn = from; turn <= to; turn += 1) {
        const { text, usage } = await agent.run({
          prompt: `turn ${turn}`,
          thread,
          sandbox: await sandbox,
        });
        results.push({ text, usage });
      }
    },
  };
}

function journalOf(thread: Thread): string {
  return gunzipSync(
    Buffer.from(thread.toJSON().continuation?.journalGz ?? '', 'base64'),
  ).toString();
}

const count = (text: string, part: string) => text.split(part).length - 1;
const COMPACTION = '\n{"type":"compaction"';
const MARKER = '[runcell removed this tool result after compaction';
const turnsOf = (thread: Thread) =>
  thread.messages.map(({ role, content, data }) => ({ role, content, data }));

describe('threads after a compaction', { timeout: 60_000 }, () => {
  it('sends the same requests and records the same turns with a smaller journal', async () => {
    const run = async (name: string, keep: boolean) => {
      const conversation = createConversation(name);
      const thread = createThread({ id: 'thread' });
      const extensions = [contextHandler];
      await conversation.run(thread, [1, 12], { keep, extensions });
      // A stored copy goes its own way, and the thread changes its model.
      const fork = threadFromJSON(
        JSON.parse(JSON.stringify(thread.clone())) as ReturnType<
          Thread['toJSON']
        >,
      );
      await conversation.run(fork, [21, 26], { keep, extensions });
      await conversation.run(thread, [13, 18], {
        keep,
        extensions,
        model: 'two',
      });
      return { ...conversation, thread, fork };
    };

    const full = await run('full', true);
    const trimmed = await run('trimmed', false);

    expect(trimmed.bodies()).toEqual(full.bodies());
    expect(trimmed.results).toEqual(full.results);
    expect(trimmed.toolResults).toEqual(full.toolResults);
    for (const key of ['thread', 'fork'] as const) {
      expect(turnsOf(trimmed[key])).toEqual(turnsOf(full[key]));
      const fullJournal = journalOf(full[key]);
      const journal = journalOf(trimmed[key]);
      expect(count(fullJournal, COMPACTION)).toBeGreaterThanOrEqual(3);
      expect(count(journal, COMPACTION)).toBe(count(fullJournal, COMPACTION));
      expect(count(journal, '\n')).toBe(count(fullJournal, '\n'));
      expect(count(fullJournal, MARKER)).toBe(0);
      expect(count(journal, MARKER)).toBeGreaterThanOrEqual(10);
      expect(journal.length).toBeLessThan(fullJournal.length / 2);
    }
  });

  it('shrinks a stored thread at its first turn and can go back to full results', async () => {
    const run = async (name: string, keepLater: boolean) => {
      const conversation = createConversation(name);
      const thread = createThread({ id: 'thread' });
      await conversation.run(thread, [1, 10], { keep: true });
      const before = journalOf(thread);
      await conversation.run(thread, [11, 11], { keep: keepLater });
      const after = journalOf(thread);
      await conversation.run(thread, [12, 16], { keep: true });
      return { ...conversation, before, after };
    };

    const full = await run('old-full', true);
    const shrunk = await run('old-trimmed', false);

    expect(shrunk.bodies()).toEqual(full.bodies());
    expect(count(shrunk.before, MARKER)).toBe(0);
    expect(count(shrunk.after, MARKER)).toBeGreaterThan(0);
    expect(shrunk.after.length).toBeLessThan(shrunk.before.length);
    expect(full.after.length).toBeGreaterThan(full.before.length);
  });

  it('sends the same requests while Pi keeps the prompt cache warm', async () => {
    const run = async (name: string, keep: boolean) => {
      const conversation = createConversation(name);
      const thread = createThread({ id: 'thread' });
      await conversation.run(thread, [1, 12], {
        keep,
        extensions: [
          pi => {
            pi.on('cache_warming_decision', () => ({
              action: 'warm' as const,
            }));
          },
        ],
        // Pi refreshes ten seconds before the end, so after 50 ms.
        cacheSeconds: 10.05,
        toolMs: 120,
      });
      const all = conversation.bodies();
      return {
        journal: journalOf(thread),
        requests: all.filter(body => !isWarming(body)),
        warming: all.filter(isWarming),
      };
    };

    const full = await run('warm-full', true);
    const trimmed = await run('warm-trimmed', false);

    expect(trimmed.requests).toEqual(full.requests);
    expect(count(trimmed.journal, MARKER)).toBeGreaterThan(0);
    // How often Pi refreshes depends on time; what it sends does not.
    expect(trimmed.warming.length).toBeGreaterThan(0);
    const messagesOf = (body: string) =>
      JSON.stringify((JSON.parse(body) as ProviderRequest).messages);
    const sent = full.requests.map(messagesOf);
    for (const body of trimmed.warming) {
      expect(sent.includes(messagesOf(body))).toBe(true);
    }
  });

  it.each<[boolean | undefined, string]>([
    [undefined, 'the full text by default'],
    [false, 'the marker'],
    [true, 'the full text'],
  ])('shows extensions every old entry (keep: %s, %s)', async keep => {
    const conversation = createConversation(`extension-${keep}`);
    const thread = createThread();
    const views: { ids: string[]; first: string }[] = [];
    await conversation.run(thread, [1, 10], {
      keep,
      extensions: [
        pi => {
          pi.on('agent_start', (_event, ctx) => {
            const branch = ctx.sessionManager.getBranch();
            const big = branch.find(
              entry =>
                entry.type === 'message' &&
                entry.message.role === 'toolResult' &&
                entry.message.toolName === 'big',
            );
            views.push({
              ids: branch.map(entry => entry.id),
              first: JSON.stringify(big),
            });
          });
        },
      ],
    });

    const last = views.at(-1) ?? { ids: [], first: '' };
    expect(last.ids).toEqual(
      expect.arrayContaining(views.flatMap(view => view.ids)),
    );
    const kept = keep ?? true;
    expect(last.first.includes(MARKER)).toBe(!kept);
    expect(last.first.length > RESULT_CHARS).toBe(kept);
  });
});
