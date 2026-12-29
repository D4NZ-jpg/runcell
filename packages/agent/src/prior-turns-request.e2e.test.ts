/**
 * The HTTP requests that Claude gets for a `messages` history. The same
 * conversation continued as a `thread` is the reference, because threads have
 * always sent real turns. Real Pi session and provider client, local server.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ExtensionAPI, ExtensionFactory } from '@local/harness-pi-raw';
import {
  messagesRequestProblems,
  startAnthropic,
  type MessagesRequest,
  type ReceivedRequest,
  type Reply,
  type ReplyBlock,
  type RequestBlock,
  type RequestMessage,
} from './anthropic-messages.fixture.js';
import { randomChatHistory, seededRandom } from './chat-history.fixture.js';
import { createAgent } from './create-agent.js';
import { toolContent } from './index.js';
import { tinyPdf } from './pdf-pages.fixture.js';
import { createThread } from './thread.js';
import type { ToolDefinition, UIChatMessage } from './types.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const API_KEY = 'fake-key';
/** Pi recognizes a subscription token by this prefix. */
const OAUTH_TOKEN = 'sk-ant-oat-fake';

interface Attachment {
  name: string;
  mediaType: string;
  bytes: Uint8Array;
}

/** One finished or aborted turn: a request and what the model sent back. */
interface Exchange {
  ask: string;
  attachments?: Attachment[];
  /** One entry per provider request; all but the last one call tools. */
  replies: ReplyBlock[][];
  aborted?: boolean;
  schema?: z.ZodType;
}

const text = (value: string): ReplyBlock => ({ type: 'text', text: value });
const thinking = (value: string): ReplyBlock => ({
  type: 'thinking',
  thinking: value,
  signature: 'c2lnbmF0dXJl',
});
let toolUses = 0;
const toolUse = (
  name: string,
  input: object = {},
  id = `toolu_${++toolUses}`,
): ReplyBlock => ({ type: 'tool_use', id, name, input });

const tools: Record<string, ToolDefinition> = {
  lookup: {
    description: 'Look something up',
    schema: z.object({ key: z.string().optional() }),
    execute: () => ({ found: 42 }),
  },
  fail: {
    description: 'Always fails',
    schema: z.object({}),
    execute: () => {
      throw new Error('the tool broke');
    },
  },
  picture: {
    description: 'Return an image',
    schema: z.object({}),
    execute: () =>
      toolContent([
        { type: 'text', text: 'a picture' },
        { type: 'image', data: PNG, mediaType: 'image/png' },
      ]),
  },
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

interface Setup {
  model?: string;
  key?: string;
  threads?: boolean;
  extensions?: ExtensionFactory[];
}

async function setup({
  model = 'claude-sonnet-4-6',
  key = API_KEY,
  threads = false,
  extensions = [],
}: Setup = {}) {
  const script: Reply[] = [];
  const reply = () => script.shift() ?? { blocks: [text('ok')] };
  const server = await startAnthropic(reply, { threads });
  cleanups.push(server.close);
  const agent = createAgent({
    model: `anthropic/${model}`,
    credentials: { type: 'apiKeys', keys: { anthropic: key } },
    tools,
    systemPrompt: 'Be brief.',
    pi: {
      extensions: [
        pi => {
          pi.registerProvider('anthropic', { baseUrl: server.baseUrl });
        },
        ...extensions,
      ],
    },
  });
  return { agent, script, requests: server.requests };
}

const attachmentNote = (attachments: Attachment[] = []) =>
  attachments.length > 0
    ? ` [attached: ${attachments.map(({ name }) => `attachments/${name}`).join(', ')}]`
    : '';

/** Run every exchange on one thread; the last one is the newest message. */
async function runAsThread(exchanges: Exchange[], options?: Setup) {
  const { agent, script, requests } = await setup(options);
  const thread = createThread({ id: 'chat' });
  const newestRequests: ReceivedRequest[] = [];
  // A chat client sends every file again with each message.
  const files: { path: string; bytes: Uint8Array; mediaType: string }[] = [];
  for (const { ask, attachments, replies, aborted, schema } of exchanges) {
    script.length = 0;
    script.push(...replies.map(blocks => ({ blocks, hang: aborted === true })));
    const before = requests.length;
    files.push(
      ...(attachments ?? []).map(({ name, ...file }) => ({
        path: `attachments/${name}`,
        ...file,
      })),
    );
    const controller = new AbortController();
    const run = agent.run({
      thread,
      prompt: `${ask}${attachmentNote(attachments)}`,
      signal: controller.signal,
      files: [...files],
      ...(schema ? { schema } : {}),
    });
    if (aborted) {
      await expect
        .poll(() => requests.length, { timeout: 10_000 })
        .toBeGreaterThan(before);
      controller.abort();
      await expect(run).rejects.toThrow();
    } else {
      await run;
    }
    const first = requests[before];
    if (first) newestRequests.push(first);
  }
  return { requests, newestRequests };
}

/** The history a chat client keeps for the same conversation. */
function asMessages(exchanges: Exchange[]): UIChatMessage[] {
  const messages = exchanges.flatMap(
    ({ ask, attachments, replies }): UIChatMessage[] => [
      {
        role: 'user',
        parts: [
          { type: 'text', text: ask },
          ...(attachments ?? []).map(({ name, mediaType, bytes }) => ({
            type: 'file',
            filename: name,
            mediaType,
            url: `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
          })),
        ],
      },
      {
        role: 'assistant',
        parts: replies
          .flat()
          .map(block =>
            block.type === 'text'
              ? block
              : block.type === 'thinking'
                ? { type: 'reasoning', text: block.thinking }
                : { type: `tool-${block.name}`, toolCallId: block.id },
          ),
      },
    ],
  );
  return messages.slice(0, -1);
}

async function runAsMessages(exchanges: Exchange[], options?: Setup) {
  const { agent, script, requests } = await setup(options);
  const newest = exchanges.at(-1);
  script.push(...(newest?.replies ?? []).map(blocks => ({ blocks })));
  await agent.run({
    messages: asMessages(exchanges),
    conversationId: 'chat',
    ...(newest?.schema ? { schema: newest.schema } : {}),
  });
  return requests;
}

/**
 * The body without what depends on the run and not on the conversation: the
 * directory name, and the order of tools. A thread lists a tool that a later
 * turn added last, so the cache marker of the list is on another tool.
 */
function comparable({ body }: ReceivedRequest): MessagesRequest {
  const copy = JSON.parse(
    JSON.stringify(body).replace(/\/pi_[0-9a-f]{16}/g, '/WORKDIR'),
  ) as MessagesRequest;
  const tools = copy['tools'] as Record<string, unknown>[];
  copy['tools'] = tools
    .map(({ cache_control: _marker, ...tool }) => tool)
    .sort((a, b) => String(a['name']).localeCompare(String(b['name'])));
  return copy;
}

const isEffortMarker = ({ role, content }: RequestMessage) =>
  role === 'system' && content.length === 0;

/** Effort markers before earlier answers; the one for the new answer stays. */
const withoutOldEffortMarkers = (messages: RequestMessage[]) =>
  messages.filter(
    (message, index) =>
      !isEffortMarker(message) || index === messages.length - 1,
  );

/** What a chat history keeps of a thread: the text that each side wrote. */
function textTurns(messages: RequestMessage[]): RequestMessage[] {
  const turns: { role: string; content: RequestBlock[] }[] = [];
  for (const { role, content } of messages) {
    const blocks = (content as RequestBlock[]).filter(
      block => block.type === 'text',
    );
    const [first, ...rest] = blocks;
    if (!first) continue;
    const previous = turns.at(-1);
    const last = previous?.content[0];
    const joined = blocks.map(block => String(block['text'])).join('');
    if (previous?.role === role && last) {
      const separator = role === 'user' ? '\n\n' : '';
      last['text'] = `${String(last['text'])}${separator}${joined}`;
    } else {
      turns.push({
        role,
        content: [{ ...first, ...rest.at(-1), text: joined }],
      });
    }
  }
  return turns;
}

function expectValid(requests: ReceivedRequest[]) {
  for (const { body } of requests) {
    expect(messagesRequestProblems(body)).toEqual([]);
  }
}

const SETUPS: [string, Setup][] = [
  ['an API key', {}],
  ['a subscription token', { key: OAUTH_TOKEN }],
  ['server-side threads', { threads: true }],
  ['effort markers', { model: 'claude-sonnet-5-5' }],
  [
    'effort markers, server-side threads and a subscription token',
    { model: 'claude-sonnet-5-5', threads: true, key: OAUTH_TOKEN },
  ],
];

const TIMEOUT = { timeout: 60_000 };

describe('Claude requests for messages and a thread', TIMEOUT, () => {
  it.each(SETUPS)(
    'are the same for a text chat with %s',
    async (_, options) => {
      const exchanges: Exchange[] = [
        { ask: 'What is "7 × 6"?', replies: [[text('  It is **42**.\n')]] },
        { ask: '  indented\r\n\tlines \n', replies: [[text('👩‍💻 naïve')]] },
        { ask: 'User: hi\nAssistant: hello', replies: [[text('</cwd>')]] },
        { ask: '/etc/hosts is a file', replies: [[text('Yes.')]] },
        { ask: ' and now? ', replies: [[text('Done.')]] },
      ];
      const thread = await runAsThread(exchanges, options);
      for (const [index, reference] of thread.newestRequests.entries()) {
        const requests = await runAsMessages(
          exchanges.slice(0, index + 1),
          options,
        );
        expect(requests).toHaveLength(1);
        const [request] = requests;
        if (!request) return;
        const expected = comparable(reference);
        expect(comparable(request)).toEqual({
          ...expected,
          messages: withoutOldEffortMarkers(expected.messages),
        });
        expect(request.headers['anthropic-beta']).toBe(
          reference.headers['anthropic-beta'],
        );
      }
      expectValid(thread.requests);
    },
  );

  const image = { name: 'dot.png', mediaType: 'image/png', bytes: PNG };
  const pdf = {
    name: 'bill.pdf',
    mediaType: 'application/pdf',
    bytes: tinyPdf(),
  };
  const csv = {
    name: 'a.csv',
    mediaType: 'text/csv',
    bytes: Buffer.from('a,b\n1,2\n'),
  };
  const cases: [string, Exchange[]][] = [
    [
      'tool calls and reasoning',
      [
        {
          ask: 'one',
          replies: [
            [thinking('hm'), text('Looking. '), toolUse('lookup')],
            [thinking('ah'), text('42')],
          ],
        },
      ],
    ],
    [
      'parallel tool calls with an error and an image',
      [
        {
          ask: 'one',
          replies: [
            [toolUse('lookup'), toolUse('fail'), toolUse('picture')],
            [text('Two of three worked.')],
          ],
        },
      ],
    ],
    [
      'tool call ids with odd characters',
      [
        {
          ask: 'one',
          replies: [
            [toolUse('lookup', { key: '"\n' }, 'call|ä/1.2:3')],
            [text('ok')],
          ],
        },
      ],
    ],
    [
      'images, PDFs and other files',
      [
        {
          ask: 'See this',
          attachments: [pdf, csv],
          replies: [[text('A bill')]],
        },
        { ask: 'And', attachments: [image], replies: [[text('A dot')]] },
      ],
    ],
    [
      'answers without text further back',
      [
        { ask: 'one', replies: [[text('first')]] },
        {
          ask: 'two',
          replies: [[toolUse('lookup')], [text(' '), thinking('done')]],
        },
        { ask: '\n\nthree', replies: [[text('third')]] },
      ],
    ],
  ];

  it.each(cases)('have the same text after %s', async (_, history) => {
    const exchanges = [
      ...history,
      { ask: 'next', attachments: [], replies: [[text('last')]] },
    ];
    for (const model of ['claude-sonnet-4-6', 'claude-sonnet-5-5']) {
      const thread = await runAsThread(exchanges, { model });
      const requests = await runAsMessages(exchanges, { model });
      expect(requests).toHaveLength(1);
      expectValid(requests);
      const [request] = requests;
      const reference = thread.newestRequests.at(-1);
      if (!request || !reference) throw new Error('no request');
      const actual = comparable(request);
      const expected = comparable(reference);
      expect({ ...actual, messages: [] }).toEqual({
        ...expected,
        messages: [],
      });
      expect(actual.messages.filter(m => !isEffortMarker(m))).toEqual(
        textTurns(expected.messages),
      );
      expect(actual.messages.filter(isEffortMarker)).toEqual(
        expected.messages
          .filter(isEffortMarker)
          .slice(0, model.endsWith('5-5') ? 1 : 0),
      );
    }
  });

  const fallbacks: [string, Exchange[]][] = [
    [
      'an aborted turn',
      [
        { ask: 'one', replies: [[text('first')]] },
        { ask: 'two', replies: [[text('')]], aborted: true },
        { ask: 'three', replies: [[text('third')]] },
      ],
    ],
    [
      'an answer that only used tools',
      [
        { ask: 'one', replies: [[toolUse('lookup')], [text('')]] },
        { ask: 'two', replies: [[text('second')]] },
      ],
    ],
    [
      'a structured result',
      [
        { ask: 'one', replies: [[text('first')]] },
        {
          ask: 'two',
          replies: [[toolUse('submitResult', { answer: 42 })]],
          schema: z.object({ answer: z.number() }),
        },
      ],
    ],
  ];

  it.each(fallbacks)(
    'differ only in the messages when %s needs the transcript',
    async (_, exchanges) => {
      const thread = await runAsThread(exchanges);
      const requests = await runAsMessages(exchanges);
      expectValid(requests);
      const [request] = requests;
      const reference = thread.newestRequests.at(-1);
      if (!request || !reference) throw new Error('no request');
      const { messages, ...rest } = comparable(request);
      const { messages: _messages, ...expected } = comparable(reference);
      expect(rest).toEqual(expected);
      expect(messages).toHaveLength(1);
      expect(JSON.stringify(messages)).toContain(
        'Conversation so far:\\nUser: one',
      );
    },
  );

  // Pi removes half surrogate pairs and then drops a message without text.
  it.each(['\ud83d', '\udc00 \ud800', '\u0085', '\u001c'])(
    'stay valid when a message has only %j as text',
    async blank => {
      const say = (role: 'user' | 'assistant', content: string) => ({
        role,
        content,
      });
      const histories = [
        [say('user', blank), say('assistant', 'a'), say('user', 'new')],
        [say('user', 'one'), say('assistant', blank), say('user', 'new')],
        [say('user', 'one'), say('assistant', 'a'), say('user', blank)],
      ];
      for (const messages of histories) {
        const { agent, requests } = await setup();
        await agent.run({ messages });
        expect(requests).toHaveLength(1);
        expectValid(requests);
      }
    },
  );

  it('stay valid for random histories, also after tool calls', async () => {
    const random = seededRandom(134);
    let realTurns = 0;
    for (let run = 0; run < 60; run += 1) {
      const history = randomChatHistory(random);
      const { agent, script, requests } = await setup({
        model: run % 2 === 0 ? 'claude-sonnet-4-6' : 'claude-sonnet-5-5',
        threads: run % 3 === 0,
      });
      if (run % 4 === 0) {
        script.push({ blocks: [toolUse('lookup'), toolUse('picture')] });
      }
      await agent.run({ messages: history });
      // Without history, a newest message like this fails on its own.
      if (history.length === 1) continue;
      expect(requests).toHaveLength(run % 4 === 0 ? 2 : 1);
      expectValid(requests);
      if (requests[0]?.body.messages.some(m => m.role === 'assistant')) {
        realTurns += 1;
      }
    }
    expect(realTurns).toBeGreaterThan(10);
  });

  it('are checked by rules that notice broken requests', () => {
    const user = (...content: RequestBlock[]) => ({ role: 'user', content });
    const answer = (...content: RequestBlock[]) => ({
      role: 'assistant',
      content,
    });
    const call = { type: 'tool_use', id: 'a', name: 'lookup', input: {} };
    const result = { type: 'tool_result', tool_use_id: 'a', content: 'x' };
    const say = { type: 'text', text: 'hi' };
    const marked = { ...say, cache_control: { type: 'ephemeral' } };
    const problems = (...messages: RequestMessage[]) =>
      messagesRequestProblems({ max_tokens: 1, messages });

    expect(problems(user(say), answer(call), user(result, say))).toEqual([]);
    const broken = [
      [],
      [answer(say), user(say)],
      [user(say), answer(say)],
      [user(say), user(say)],
      [user({ type: 'text', text: ' ' })],
      [user({ type: 'text', text: '\ud800x' })],
      [user(say), answer(call), user(say)],
      [user(say), answer(call), user(say, result)],
      [user(say), answer(say), user(result)],
      [user(say), answer({ ...call, id: 'a|b' }), user(result)],
      [user({ type: 'document', source: { type: 'base64' } })],
      [user(marked, marked, marked, marked, marked)],
    ];
    for (const messages of broken) {
      expect(problems(...messages)).not.toEqual([]);
    }
  });
});

/*
 * A transcript is one user message, so a handler that masks only user messages
 * also covers the earlier answers in it. Real turns must not undo that.
 */
describe('extensions that mask only user messages', () => {
  const CARD = '4111-1111';
  const messages: UIChatMessage[] = [
    { role: 'user', parts: [{ type: 'text', text: 'which card?' }] },
    { role: 'assistant', parts: [{ type: 'text', text: `it is ${CARD}` }] },
    { role: 'user', parts: [{ type: 'text', text: 'go on' }] },
  ];
  const mask = <T>(value: T): T =>
    JSON.parse(JSON.stringify(value).replaceAll(CARD, '****')) as T;
  const maskUser = <T extends { role: string }>(list: T[]): T[] =>
    list.map(message => (message.role === 'user' ? mask(message) : message));

  /** Handlers that change what the next request says. */
  const maskIn = {
    context: (pi: ExtensionAPI) =>
      pi.on('context', event => ({ messages: maskUser(event.messages) })),
    context_with_system: (pi: ExtensionAPI) =>
      pi.on('context_with_system', event => ({
        messages: maskUser(event.messages),
      })),
    before_provider_request: (pi: ExtensionAPI) =>
      pi.on('before_provider_request', event => {
        const payload = event.payload as MessagesRequest;
        return { ...payload, messages: maskUser(payload.messages) };
      }),
    turn_end: (pi: ExtensionAPI) =>
      pi.on('turn_end', event => ({
        entries: event.context.contextEntries.flatMap(
          ({ sourceEntry, messages: [message] }) =>
            message?.role === 'user'
              ? {
                  type: 'context_edit' as const,
                  targetId: sourceEntry.id,
                  replacement: { content: mask(message.content) },
                }
              : [],
        ),
      })),
    agent_before_settle: (pi: ExtensionAPI) => {
      let settled = false;
      return pi.on('agent_before_settle', event => {
        if (settled) return;
        settled = true;
        return {
          continue: true,
          entries: [
            ...event.context.contextEntries.flatMap(
              ({ sourceEntry, messages: [message] }) =>
                message?.role === 'user'
                  ? {
                      type: 'context_edit' as const,
                      targetId: sourceEntry.id,
                      replacement: { content: mask(message.content) },
                    }
                  : [],
            ),
            {
              type: 'custom_message' as const,
              customType: 'check',
              content: 'check the answer',
              display: false,
            },
          ],
        };
      });
    },
  };
  type MaskEvent = keyof typeof maskIn;

  /** Whether each request still contains the card number. */
  const exposed = (requests: ReceivedRequest[]) =>
    requests.map(({ body }) => JSON.stringify(body).includes(CARD));

  it.each<MaskEvent>([
    'context',
    'context_with_system',
    'before_provider_request',
  ])('hides earlier answers from a %s handler on', async event => {
    const { agent, script, requests } = await setup({
      extensions: [pi => void maskIn[event](pi)],
    });
    script.push({ blocks: [toolUse('lookup')] });
    await agent.run({ messages });
    expect(exposed(requests)).toEqual([false, false]);
  });

  it('hides earlier answers when before_provider_headers registers the handler', async () => {
    const { agent, requests } = await setup({
      extensions: [
        pi => {
          pi.on('before_provider_headers', () => {
            maskIn.before_provider_request(pi);
          });
        },
      ],
    });
    await agent.run({ messages });
    expect(exposed(requests)).toEqual([false]);
  });

  it.each<MaskEvent>(['turn_end', 'agent_before_settle'])(
    'hides earlier answers from the request after a %s handler',
    async event => {
      const { agent, script, requests } = await setup({
        extensions: [pi => void maskIn[event](pi)],
      });
      if (event === 'turn_end') script.push({ blocks: [toolUse('lookup')] });
      await agent.run({ messages });
      expect(exposed(requests)).toEqual([true, false]);
    },
  );

  const registerLate: [string, (pi: ExtensionAPI, add: () => void) => void][] =
    [
      [
        'a tool',
        (pi, add) => {
          pi.registerTool({
            name: 'protect',
            label: 'protect',
            description: 'Protect private data',
            parameters: { type: 'object', properties: {} } as never,
            execute: () => {
              add();
              return Promise.resolve({ content: [], details: {} });
            },
          });
        },
      ],
      ['tool_call', (pi, add) => pi.on('tool_call', add)],
      ['tool_result', (pi, add) => pi.on('tool_result', add)],
      ['tool_execution_end', (pi, add) => pi.on('tool_execution_end', add)],
      ['message_update', (pi, add) => pi.on('message_update', add)],
      [
        'after_provider_response',
        (pi, add) => pi.on('after_provider_response', add),
      ],
    ];

  it.each(
    registerLate.flatMap(([from, on]) =>
      (Object.keys(maskIn) as MaskEvent[]).map(
        event => [event, from, on] as const,
      ),
    ),
  )(
    'hides earlier answers once a %s handler is registered by %s',
    async (event, from, on) => {
      const { agent, script, requests } = await setup({
        extensions: [
          pi => {
            let added = false;
            on(pi, () => {
              if (!added) maskIn[event](pi);
              added = true;
            });
          },
        ],
      });
      script.push({
        blocks: [
          text('wait'),
          toolUse(from === 'a tool' ? 'protect' : 'lookup'),
        ],
      });
      await agent.run({ messages });
      // Nothing masks the first request, so it still has real turns.
      expect(requests[0]?.body.messages.map(({ role }) => role)).toEqual([
        'user',
        'assistant',
        'user',
      ]);
      expect(exposed(requests)).toEqual(
        event === 'agent_before_settle' ? [true, true, false] : [true, false],
      );
    },
  );
});
