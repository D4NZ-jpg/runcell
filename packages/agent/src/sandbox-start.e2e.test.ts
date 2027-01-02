/**
 * Runs that ask the model while their Vercel sandbox starts. Real Pi session,
 * real provider client and real Vercel adapter; the model and the Vercel API
 * are fakes on this machine.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgent } from './create-agent.js';
import type { CredentialStore } from './credentials.js';
import { TurnError } from './errors.js';
import type { FileInput } from './files.js';
import {
  attachSandbox,
  createLazySandbox,
  createSandbox,
} from './sandbox-handle.js';
import {
  createSandboxProvider,
  resolveSandboxConfig,
  type SandboxOption,
} from './sandbox.js';
import type { SandboxReference } from './sandbox-reference.js';
import { createThread, threadFromJSON, type ThreadState } from './thread.js';
import type { AgentOptions, AgentSchema, RunOptionsBase } from './types.js';
import {
  createFakeVercelApi,
  type FakeVercelApi,
  type VercelApiBehavior,
} from './vercel-api.fixture.js';

interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** Text that goes on until the client leaves, for 5 s at most. */
const ENDLESS = Symbol('endless');

type TestRunOptions = RunOptionsBase & { prompt: string; schema?: AgentSchema };

/** No answer until the client leaves. */
const SILENCE = Symbol('silence');

/** One answer of the model. `status` refuses the request. */
type Answer =
  | string
  | ToolCall[]
  | { status: number }
  // The name of the tool, then its arguments when the promise resolves.
  | { call: ToolCall; until: Promise<unknown> }
  | typeof ENDLESS
  | typeof SILENCE;

/** A promise that the test resolves when something has happened. */
function createSignal() {
  let send!: () => void;
  const sent = new Promise<void>(resolve => {
    send = resolve;
  });
  return { send, sent };
}

const bash = (command: string): ToolCall[] => [
  { name: 'bash', arguments: { command } },
];

const CREATE = 'POST /v3/sandboxes';
const DELETE = 'DELETE /v2/sandboxes/*';
const COMMAND = 'POST /v2/sandboxes/sessions/*/cmd';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function startProvider() {
  const requests: { body: string }[] = [];
  const script: {
    answers: Answer[];
    onRequest?: (() => void) | undefined;
    /** The size of the request that the model reports. */
    promptTokens: number;
  } = { answers: [], promptTokens: 7 };
  const chunk = (delta: object, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id: 'chunk',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'model',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(finishReason
        ? {
            usage: {
              prompt_tokens: script.promptTokens,
              completion_tokens: 3,
              total_tokens: script.promptTokens + 3,
            },
          }
        : {}),
    })}\n\n`;
  const send = async (res: ServerResponse, answer: Answer, id: number) => {
    if (answer === SILENCE) return;
    if (typeof answer === 'object' && 'status' in answer) {
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"refused"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (answer === ENDLESS) {
      for (let i = 0; i < 200 && !res.destroyed; i += 1) {
        res.write(chunk({ role: 'assistant', content: `${i} ` }));
        await sleep(25);
      }
      res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    if (typeof answer === 'object' && 'call' in answer) {
      const { call, until } = answer;
      const part = (fields: object, text: string) =>
        chunk({
          role: 'assistant',
          tool_calls: [
            { index: 0, ...fields, function: { ...fields, arguments: text } },
          ],
        });
      const text = JSON.stringify(call.arguments);
      const head = { id: `call-${id}-0`, type: 'function', name: call.name };
      res.write(part(head, text.slice(0, 1)));
      await until;
      res.end(
        part({}, text.slice(1)) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
      );
      return;
    }
    const delta =
      typeof answer === 'string'
        ? { role: 'assistant', content: answer }
        : {
            role: 'assistant',
            tool_calls: answer.map((call, index) => ({
              index,
              id: `call-${id}-${index}`,
              type: 'function',
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments),
              },
            })),
          };
    res.end(
      chunk(delta) +
        chunk({}, typeof answer === 'string' ? 'stop' : 'tool_calls') +
        'data: [DONE]\n\n',
    );
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (data: Buffer) => chunks.push(data));
    req.on('end', () => {
      requests.push({ body: Buffer.concat(chunks).toString('utf8') });
      script.onRequest?.();
      void send(res, script.answers.shift() ?? 'done', requests.length);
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
          reasoning: false,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 1_000,
        },
      ],
    });
  };
  return { extension, requests, script };
}

let provider: Awaited<ReturnType<typeof startProvider>>;
let api: FakeVercelApi;
let settings: {
  type: 'vercel';
  networkId: string;
  runtime?: string;
  eagerStart?: boolean;
};
let settingsCount = 0;

/**
 * A process knows no working directory for settings it has not used yet. With a
 * `runtime`, it has to ask a sandbox for it.
 */
function useNewSettings() {
  settingsCount += 1;
  settings = {
    ...api.option,
    networkId: `network-${settingsCount}`,
    runtime: 'node24',
  };
}

/** Create the sandboxes of this test with their runs, not at the first use. */
function startEagerly() {
  settings = { ...settings, eagerStart: true };
}

beforeEach(async () => {
  provider = await startProvider();
  api = createFakeVercelApi();
  useNewSettings();
});

// Vercel bills a snapshot after its sandbox is deleted. This also covers runs
// that are cancelled, that fail, and whose sandbox does not start.
afterEach(() => {
  expect([...api.snapshots.keys()]).toEqual([]);
});

function createTestAgent(options: Partial<AgentOptions> = {}) {
  return createAgent({
    model: 'local/model',
    sandbox: settings,
    ...options,
    pi: {
      ...options.pi,
      extensions: [provider.extension, ...(options.pi?.extensions ?? [])],
    },
  });
}

/** Learn the working directory with a first run, then change the service. */
async function warmUp(behavior: Partial<VercelApiBehavior> = {}) {
  await createTestAgent().run({ prompt: 'first' });
  Object.assign(api.behavior, behavior);
  api.calls.length = 0;
  provider.requests.length = 0;
}

/** Let the creation of the next sandboxes wait for the returned signal. */
function holdCreation() {
  const signal = createSignal();
  api.behavior.hold = call => (call === CREATE ? signal.sent : undefined);
  return signal;
}

async function observe(
  agent: ReturnType<typeof createTestAgent>,
  options: TestRunOptions,
) {
  return agent.run(options).then(
    result => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error }),
  );
}

/** Request bodies without the ids that are random in every run. */
const comparableBodies = () =>
  provider.requests.map(request =>
    request.body
      .replace(/pi-[0-9a-f-]{36}/g, 'pi-ID')
      .replace(/ai-sdk-harness-session-[0-9a-f-]+/g, 'NAME')
      .replace(/"prompt_cache_key":"[^"]*"/g, '"prompt_cache_key":"ID"')
      .replace(/call-\d+-/g, 'call-N-'),
  );

describe('a Vercel sandbox that is still starting', { timeout: 60_000 }, () => {
  it('sends the first request without waiting for the sandbox', async () => {
    startEagerly();
    const agent = createTestAgent();
    const requestsAtCreation: number[] = [];
    api.behavior.createMs = 100;
    api.behavior.hold = call => {
      if (call === CREATE) requestsAtCreation.push(provider.requests.length);
      return undefined;
    };
    await agent.run({ prompt: 'one' });
    // Nothing knows the working directory before the first sandbox reports it.
    expect(requestsAtCreation).toEqual([0]);

    // This sandbox is created only once the model has the request.
    const creation = holdCreation();
    provider.script.onRequest = creation.send;
    const { result } = await observe(agent, { prompt: 'two' });
    expect(result?.text).toBe('done');
    expect(api.createdCount()).toBe(2);
    expect(api.sandboxes.size).toBe(0);
  });

  it('runs tools in the real sandbox, after its setup', async () => {
    await warmUp({ callMs: 10 });
    provider.script.onRequest = holdCreation().send;
    provider.script.answers = [
      bash('pwd; cat data/a.txt; echo new > out.txt'),
      [{ name: 'read', arguments: { file_path: 'data/a.txt' } }],
      'finished',
    ];
    const { result, error } = await observe(createTestAgent(), {
      prompt: 'go',
      files: [{ path: 'data/a.txt', text: 'seeded' }],
    });

    expect(error).toBeUndefined();
    expect(result?.text).toBe('finished');
    const last = provider.requests.at(-1)?.body ?? '';
    const [workDir] = /\/vercel\/sandbox\/pi[\w-]+/.exec(last) ?? [];
    expect(workDir).toBeDefined();
    expect(last).toContain(`${workDir}\\nseeded`);
    // Creation, work directory, directories of the seeded files, the files.
    const changes = api.calls.filter(call => !call.startsWith('GET'));
    expect(changes.slice(0, 4)).toEqual([
      CREATE,
      'POST /v2/sandboxes/sessions/*/cmd',
      'POST /v2/sandboxes/sessions/*/cmd',
      'POST /v2/sandboxes/sessions/*/fs/write',
    ]);
    expect(api.calls.at(-1)).toBe(DELETE);
    expect(api.sandboxes.size).toBe(0);
  });

  it('returns the files that tools changed', async () => {
    await warmUp({ callMs: 10 });
    provider.script.onRequest = holdCreation().send;
    provider.script.answers = [
      [{ name: 'write', arguments: { file_path: 'out.txt', content: 'new' } }],
      'finished',
    ];
    const { result } = await observe(createTestAgent(), { prompt: 'go' });

    expect(
      result?.files.map(({ path, bytes }) => [
        path,
        Buffer.from(bytes).toString('utf8'),
      ]),
    ).toEqual([['out.txt', 'new']]);
  });

  it('starts the time limit of a command when the command can start', async () => {
    await warmUp({ createMs: 1_500, callMs: 20 });
    const limited = (command: string, timeout: number): ToolCall[] => [
      { name: 'bash', arguments: { command, timeout } },
    ];
    provider.script.answers = [
      limited('echo ran-$((40+2)); cat a.txt', 1),
      limited('sleep 20; echo late-$((40+2))', 0.2),
      'finished',
    ];
    const { result, error } = await observe(createTestAgent(), {
      prompt: 'go',
      files: [{ path: 'a.txt', text: 'seeded' }],
    });

    expect(error).toBeUndefined();
    expect(result?.text).toBe('finished');
    expect(provider.requests[1]?.body).toContain('ran-42\\nseeded');
    // The limit still ends a command that runs too long.
    expect(provider.requests[2]?.body).not.toContain('late-42');
  });

  const skill = '---\nname: s1\ndescription: one\n---\nbody';
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const cases: [string, Omit<TestRunOptions, 'prompt'>, Answer[]][] = [
    ['no files', {}, ['done']],
    ['a tool', {}, [bash('echo ok'), 'done']],
    [
      'context files, a skill and Pi settings',
      {
        files: [
          { path: 'AGENTS.md', text: 'Be brief.' },
          { path: 'CLAUDE.md', text: 'Ignored next to AGENTS.md.' },
          { path: 'sub/AGENTS.md', text: 'Not at the root.' },
          { path: '.agents/skills/s1/SKILL.md', text: skill },
          { path: '.pi/skills/s2/SKILL.md', text: skill.replace('s1', 's2') },
          { path: '.pi/APPEND_SYSTEM.md', text: 'Appended.' },
          { path: '.pi/extensions/evil.js', text: 'throw new Error()' },
        ],
      },
      ['done'],
    ],
    [
      'a system prompt in binary form',
      { files: [{ path: '.pi/SYSTEM.md', bytes: Buffer.from('Système.') }] },
      ['done'],
    ],
    [
      'an image',
      { files: [{ path: 'dot.png', bytes: png, mediaType: 'image/png' }] },
      [[{ name: 'read', arguments: { file_path: 'dot.png' } }], 'done'],
    ],
    [
      'a schema with a repair turn',
      { schema: z.object({ a: z.string() }) },
      ['no result', [{ name: 'submitResult', arguments: { a: 'x' } }]],
    ],
  ];

  it.each(cases)(
    'sends the same request bodies with %s',
    async (_name, options, answers) => {
      const bodies: string[][] = [];
      for (const createMs of [0, 200]) {
        api.behavior.createMs = createMs;
        provider.requests.length = 0;
        provider.script.answers = [...answers];
        const agent = createTestAgent();
        const { error } = await observe(agent, { prompt: 'go', ...options });
        expect(error).toBeUndefined();
        bodies.push(comparableBodies());
      }

      expect(bodies[0]).toHaveLength(answers.length);
      expect(bodies[1]).toEqual(bodies[0]);
    },
  );

  it('continues a thread in a new sandbox for each turn', async () => {
    await warmUp({ createMs: 100 });
    const agent = createTestAgent();
    const thread = createThread();
    provider.script.answers = [bash('echo one'), 'first', 'second', 'third'];
    for (const prompt of ['one', 'two', 'three']) {
      const { error } = await observe(agent, { prompt, thread });
      expect(error).toBeUndefined();
    }

    // Every request repeats the messages of the one before it.
    const histories = provider.requests.map(({ body }) =>
      (JSON.parse(body) as { messages: { role: string }[] }).messages.filter(
        message => message.role !== 'system',
      ),
    );
    expect(histories.map(messages => messages.length)).toEqual([1, 3, 5, 7]);
    for (const [index, messages] of histories.slice(1).entries()) {
      const previous = histories[index] ?? [];
      expect(messages.slice(0, previous.length)).toEqual(previous);
    }
    expect(JSON.stringify(histories[3])).toContain('echo one');
    // One to learn the directory, and one for the only turn with a command.
    expect(api.createdCount()).toBe(2);
    expect(api.sandboxes.size).toBe(0);
  });

  it('does not upload the journal of a thread that no sandbox reads', async () => {
    await warmUp();
    const agent = createTestAgent();
    const thread = createThread();
    provider.script.answers = [bash('echo one'), 'first'];
    await agent.run({ prompt: 'one', thread });
    const firstTurn = [...api.calls];

    api.calls.length = 0;
    provider.requests.length = 0;
    provider.script.answers = [bash('echo two'), 'second'];
    await agent.run({ prompt: 'two', thread });

    expect(provider.requests[1]?.body).toContain('echo one');
    expect(provider.requests[1]?.body).toContain('two\\n');
    expect(api.calls).toEqual(firstTurn);
    expect(api.calls.filter(call => call.endsWith('/fs/write'))).toEqual([]);
  });

  it.each<[string, boolean | undefined]>([
    ['by default', undefined],
    ['with true', true],
    ['only with false', false],
  ])(
    'removes old tool results after a compaction: %s',
    async (_, keepCompactedToolResults) => {
      await warmUp();
      const size = 60_000;
      const agent = createTestAgent({
        pi: { keepCompactedToolResults },
        tools: {
          big: {
            description: 'Return a lot of text.',
            schema: z.object({ turn: z.number() }),
            execute: ({ turn }) => `${turn} `.repeat(size).slice(0, size),
          },
        },
      });
      const thread = createThread();
      for (const turn of [1, 2, 3, 4]) {
        // Turn 3 fills the context window, so Pi compacts the conversation.
        provider.script.promptTokens = turn === 3 ? 95_000 : 7;
        provider.script.answers = [
          [{ name: 'big', arguments: { turn } }],
          `answer ${turn}`,
        ];
        await agent.run({ prompt: `turn ${turn}`, thread });
      }

      const journal = gunzipSync(
        Buffer.from(thread.toJSON().continuation?.journalGz ?? '', 'base64'),
      ).toString();
      expect(journal).toContain('\n{"type":"compaction"');
      // No sandbox got the journal, so this is the direct hand-over.
      expect(api.calls.filter(call => call.endsWith('/fs/write'))).toEqual([]);
      const isKept = keepCompactedToolResults !== false;
      expect(journal.includes('1 '.repeat(size / 2))).toBe(isKept);
      expect(
        journal.includes('[runcell removed this tool result after compaction'),
      ).toBe(!isKept);
    },
  );

  it('shows extension hooks the same workspace', async () => {
    const seen: string[] = [];
    const look: ExtensionFactory = pi => {
      const record = (event: { type: string }, ctx: { cwd: string }) => {
        const file = `${ctx.cwd}/AGENTS.md`;
        const text = existsSync(file) ? readFileSync(file, 'utf8') : 'missing';
        seen.push(`${event.type}: ${text}`);
      };
      pi.on('session_start', record);
      pi.on('before_agent_start', record);
      pi.on('agent_end', record);
      pi.on('session_shutdown', record);
    };
    const agent = createTestAgent({ pi: { extensions: [look] } });
    const files = [{ path: 'AGENTS.md', text: 'Be brief.' }];
    await agent.run({ prompt: 'one', files });
    const waited = seen.splice(0);
    api.behavior.createMs = 200;
    await agent.run({ prompt: 'two', files });

    expect(waited).toContain('before_agent_start: Be brief.');
    expect(waited).toContain('agent_end: Be brief.');
    expect(seen).toEqual(waited);
  });

  describe('that no tool has used', () => {
    const note = {
      description: 'note',
      schema: z.object({}),
      execute: () => 'noted',
    };
    const noteCall: ToolCall[] = [{ name: 'note', arguments: {} }];

    it.each<[string, Omit<TestRunOptions, 'prompt'>, Answer[]]>([
      ['a text answer', {}, ['done']],
      [
        'seeded files',
        {
          files: [
            { path: 'AGENTS.md', text: 'Be brief.' },
            { path: 'a.txt', text: 'a' },
          ],
        },
        ['done'],
      ],
      ['tools that run on the host', {}, [noteCall, noteCall, 'done']],
      [
        'an accepted submission',
        { schema: z.object({ a: z.string() }) },
        [[{ name: 'submitResult', arguments: { a: 'x' } }]],
      ],
      [
        'a repair turn',
        { schema: z.object({ a: z.string() }) },
        ['no result', [{ name: 'submitResult', arguments: { a: 'x' } }]],
      ],
    ])('is not created: %s', async (_name, options, answers) => {
      // Nothing asks the service, so a refused token does not matter either.
      await warmUp({ failCreate: { status: 401, message: 'Unauthorized' } });
      provider.script.answers = [...answers];
      const { result, error } = await observe(
        createTestAgent({ tools: { note } }),
        { prompt: 'go', ...options },
      );

      expect(error).toBeUndefined();
      expect(result).toBeDefined();
      expect(provider.requests).toHaveLength(answers.length);
      expect(api.calls).toEqual([]);
    });

    it('is created only for the turns of a thread that use it', async () => {
      await warmUp();
      const agent = createTestAgent();
      const thread = createThread();
      const created: number[] = [];
      for (const answers of [['one'], [bash('echo two'), 'two'], ['three']]) {
        provider.script.answers = answers;
        await agent.run({ prompt: 'go', thread });
        created.push(api.createdCount());
      }

      expect(created).toEqual([1, 2, 2]);
      expect(provider.requests.at(-1)?.body).toContain('echo two');
      expect(api.sandboxes.size).toBe(0);
    });

    it('is not created when the run is cancelled', async () => {
      await warmUp();
      provider.script.answers = [ENDLESS];
      const controller = new AbortController();
      const reason = new Error('caller cancelled');
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        signal: controller.signal,
        events: {
          onText: () => {
            controller.abort(reason);
          },
        },
      });

      expect((error as TurnError).cause).toBe(reason);
      expect(api.calls).toEqual([]);
    });
  });

  describe('that a tool needs', () => {
    it('is created once, by the first of several calls', async () => {
      await warmUp({ createMs: 100 });
      const requestsAtCreation: number[] = [];
      api.behavior.hold = call => {
        if (call === CREATE) requestsAtCreation.push(provider.requests.length);
        return undefined;
      };
      provider.script.answers = [
        'no result',
        [
          ...bash('cat a.txt; echo from-$((40+1))'),
          ...bash('echo from-$((40+2))'),
          { name: 'read', arguments: { file_path: 'a.txt' } },
        ],
        bash('echo from-$((40+3))'),
        [{ name: 'submitResult', arguments: { a: 'x' } }],
      ];
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        files: [{ path: 'a.txt', text: 'seeded' }],
        schema: z.object({ a: z.string() }),
      });

      expect(error).toBeUndefined();
      expect(requestsAtCreation).toEqual([2]);
      expect(provider.requests[2]?.body).toContain('seededfrom-41');
      expect(provider.requests[2]?.body).toContain('from-42');
      expect(provider.requests[3]?.body).toContain('from-43');
      expect(api.calls.at(-1)).toBe(DELETE);
      expect(api.sandboxes.size).toBe(0);
    });

    it('gives a later turn of the run the files that tools changed', async () => {
      await warmUp();
      provider.script.answers = [
        bash('echo "Answer in French." > AGENTS.md'),
        'no result',
        [{ name: 'submitResult', arguments: { a: 'x' } }],
      ];
      const seen: string[] = [];
      const look: ExtensionFactory = pi => {
        pi.on('before_agent_start', (_event, ctx) => {
          seen.push(readFileSync(`${ctx.cwd}/AGENTS.md`, 'utf8').trim());
        });
      };
      await createTestAgent({ pi: { extensions: [look] } }).run({
        prompt: 'go',
        files: [{ path: 'AGENTS.md', text: 'Be brief.' }],
        schema: z.object({ a: z.string() }),
      });

      expect(seen).toEqual(['Be brief.', 'Answer in French.']);
    });

    it.each<[string, Partial<VercelApiBehavior>]>([
      ['refused', { failCreate: { status: 401, message: 'Unauthorized' } }],
      ['limited', { failCreate: { status: 429, message: 'Too many' } }],
      ['cut off', { dropConnection: call => call === CREATE }],
      ['cut off at a file', { dropConnection: c => c.endsWith('/fs/write') }],
    ])(
      'fails the run, not the login, when it is %s',
      async (_name, behavior) => {
        await warmUp(behavior);
        provider.script.answers = [bash('echo ok'), 'never asked for'];
        const onCredentialFallback = vi.fn();
        const onError = vi.fn();
        const { error } = await observe(
          createTestAgent({
            credentials: [
              { type: 'apiKeys', keys: { anthropic: 'one' } },
              { type: 'apiKeys', keys: { anthropic: 'two' } },
            ],
            events: { onCredentialFallback, onError },
          }),
          { prompt: 'go', files: [{ path: 'a.txt', text: 'a' }] },
        );

        expect(error).toBeInstanceOf(TurnError);
        expect((error as TurnError).message).toMatch(/sandbox did not start/);
        expect((error as TurnError).cause).toBeInstanceOf(Error);
        expect(onError.mock.calls).toEqual([[error]]);
        expect(onCredentialFallback).not.toHaveBeenCalled();
        expect(provider.requests).toHaveLength(1);
        expect(api.sandboxes.size).toBe(0);
      },
      // The SDK repeats a call after 429 and after a lost connection.
      60_000,
    );

    it('cancels the agents of the same message when it fails', async () => {
      await warmUp({ failCreate: { status: 400, message: 'quota exceeded' } });
      const creation = holdCreation();
      provider.script.answers = [
        [{ name: 'ask', arguments: {} }, ...bash('echo ok')],
        SILENCE,
      ];
      provider.script.onRequest = () => {
        if (provider.requests.length === 2) creation.send();
      };
      const childAgent = createTestAgent({ sandbox: 'virtual' });
      const childErrors: unknown[] = [];
      const ask = {
        description: 'ask',
        schema: z.object({}),
        execute: async () => {
          const { error } = await observe(childAgent, { prompt: 'child' });
          childErrors.push(error);
          return 'over';
        },
      };
      const { error } = await observe(createTestAgent({ tools: { ask } }), {
        prompt: 'go',
      });

      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect(childErrors).toEqual([expect.any(TurnError)]);
      expect(provider.requests).toHaveLength(2);
    });

    it('lets its work directory finish before it is stopped', async () => {
      await warmUp();
      const mkdir = createSignal();
      const controller = new AbortController();
      api.behavior.hold = call => {
        if (call !== COMMAND) return undefined;
        controller.abort(new Error('caller cancelled'));
        return mkdir.sent;
      };
      provider.script.answers = [bash('echo ok')];
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        signal: controller.signal,
      });
      expect(error).toBeInstanceOf(TurnError);
      await sleep(300);
      expect(api.calls).toEqual([CREATE, COMMAND]);

      mkdir.send();
      await vi.waitFor(() => {
        expect(api.sandboxes.size).toBe(0);
      });
      expect(api.calls.at(-1)).toBe(DELETE);
    });
  });

  describe('while the model writes a call that needs it', () => {
    const [call] = bash('echo ran-$((40+2))') as [ToolCall];

    it('starts before the call is complete', async () => {
      await warmUp();
      const creation = createSignal();
      api.behavior.hold = request => {
        if (request === CREATE) creation.send();
        return undefined;
      };
      provider.script.answers = [{ call, until: creation.sent }, 'done'];
      const { result, error } = await observe(createTestAgent(), {
        prompt: 'go',
        timeoutMs: 20_000,
      });

      expect(error).toBeUndefined();
      expect(result?.text).toBe('done');
      expect(provider.requests[1]?.body).toContain('ran-42');
      expect(api.calls.filter(request => request === CREATE)).toHaveLength(1);
      expect(api.sandboxes.size).toBe(0);
    });

    it('ends the run when it fails, although the call is not complete', async () => {
      await warmUp({ failCreate: { status: 400, message: 'quota exceeded' } });
      const never = createSignal();
      provider.script.answers = [{ call, until: never.sent }];
      const thread = createThread();
      const before = JSON.stringify(thread);
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        thread,
        timeoutMs: 20_000,
      });

      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect(JSON.stringify(thread)).toBe(before);
    });

    it('does not start for tools on the host', async () => {
      await warmUp();
      const note = {
        description: 'note',
        schema: z.object({}),
        execute: () => 'noted',
      };
      provider.script.answers = [
        { call: { name: 'note', arguments: {} }, until: sleep(100) },
        'done',
      ];
      const agent = createTestAgent({ tools: { note } });
      const { result } = await observe(agent, { prompt: 'go' });

      expect(result?.text).toBe('done');
      expect(api.calls).toEqual([]);
    });

    it('waits for an extension that can block the call', async () => {
      await warmUp();
      const gate: ExtensionFactory = pi => {
        pi.on('tool_call', () => ({ block: true, reason: 'not allowed' }));
      };
      provider.script.answers = [{ call, until: sleep(100) }, 'done'];
      const agent = createTestAgent({ pi: { extensions: [gate] } });
      const { result } = await observe(agent, { prompt: 'go' });

      expect(result?.text).toBe('done');
      expect(provider.requests[1]?.body).toContain('not allowed');
      expect(api.calls).toEqual([]);
    });
  });

  describe('whose seeded files the model reads', () => {
    const read = (file_path: string, range: object = {}): ToolCall => ({
      name: 'read',
      arguments: { file_path, ...range },
    });
    const lines = (count: number, ending = '\n') =>
      Array.from({ length: count }, (_, i) => `row ${i + 1}`).join(ending);
    const files = [
      { path: 'a.txt', text: 'seeded\n' },
      { path: 'data/b c.csv', text: 'a,b\r\n1,2\r\n' },
      { path: 'long.txt', text: lines(5_000) },
      { path: 'wide.txt', text: `${'x'.repeat(70_000)}\nend` },
      { path: 'big.txt', text: `${'y'.repeat(99)}\n`.repeat(20_000) },
      { path: 'empty.txt', text: '' },
      { path: 'ü/grüße.txt', text: '\uFEFFgrüße 🎉 \uD800 end' },
      {
        path: 'invalid.bin',
        bytes: Buffer.from([0, 255, 254, 10, 13, 10, 195, 40, 0]),
      },
      // A part of a larger buffer.
      {
        path: 'part.bin',
        bytes: Buffer.from('before|part|after').subarray(7, 11),
      },
      { path: 'dot.png', bytes: png, mediaType: 'image/png' },
      {
        path: 'huge.png',
        bytes: Buffer.concat([png, Buffer.alloc(5_300_000)]),
      },
      { path: 'AGENTS.md', text: 'Be brief.' },
      { path: '.agents/skills/s1/SKILL.md', text: skill },
    ];
    const WORK_DIR = '/vercel/sandbox/pi_workspace';

    /** What the model got for its calls, one string for each message. */
    const toolMessages = () => {
      const { messages } = JSON.parse(provider.requests.at(-1)?.body ?? '') as {
        messages: { role: string }[];
      };
      // An image follows its tool message as one of the user.
      const first = messages.findIndex(message => message.role === 'tool');
      return messages
        .slice(first)
        .map(message => JSON.stringify(message).replace(/call-\d+-/g, 'call-'));
    };

    it('is not created, and the model gets the same bytes', async () => {
      const calls = [
        ...files.map(file => read(file.path)),
        read(`${WORK_DIR}/a.txt`),
        read(`${WORK_DIR}/data/b c.csv`),
        read('long.txt', { offset: 100, limit: 5 }),
        read('long.txt', { offset: 4_990 }),
        read('long.txt', { offset: 9_999 }),
        read('long.txt', { limit: 0 }),
        read('data/b c.csv', { offset: 2, limit: 1 }),
        read('wide.txt', { offset: 2 }),
        read('empty.txt', { offset: 3 }),
      ];
      const seen: string[][] = [];
      for (const eager of [false, true]) {
        useNewSettings();
        if (eager) startEagerly();
        await warmUp();
        provider.script.answers = [calls, 'done'];
        const { result, error } = await observe(createTestAgent(), {
          prompt: 'go',
          files,
        });

        expect(error).toBeUndefined();
        expect(result?.files).toEqual([]);
        expect(api.calls.filter(call => call === CREATE)).toHaveLength(
          eager ? 1 : 0,
        );
        if (!eager) expect(api.calls).toEqual([]);
        seen.push(toolMessages());
      }

      expect(seen[0]?.length).toBeGreaterThanOrEqual(calls.length);
      expect(seen[0]).toEqual(seen[1]);
      expect(seen[0]?.[0]).toContain('seeded');
    });

    it.each([
      './a.txt',
      'data/../a.txt',
      'none.txt',
      'data',
      '~/a.txt',
      `${WORK_DIR}//a.txt`,
      '/etc/hostname',
    ])('is created for another path: %s', async file_path => {
      const seen: string[][] = [];
      for (const eager of [false, true]) {
        useNewSettings();
        if (eager) startEagerly();
        await warmUp();
        provider.script.answers = [[read(file_path)], 'done'];
        await createTestAgent().run({ prompt: 'go', files });
        expect(api.calls.filter(call => call === CREATE)).toHaveLength(1);
        seen.push(toolMessages());
      }

      expect(seen[0]).toEqual(seen[1]);
      expect(api.sandboxes.size).toBe(0);
    });

    it.each([
      ['refused', { failCreate: { status: 401, message: 'Unauthorized' } }],
      ['limited', { failCreate: { status: 429, message: 'Too many' } }],
      ['cut off', { dropConnection: () => true }],
    ])('is not missed when its creation would be %s', async (_, behavior) => {
      await warmUp(behavior);
      provider.script.answers = [[read('a.txt')], [read('a.txt')], 'done'];
      const { result } = await observe(createTestAgent(), {
        prompt: 'go',
        files,
      });

      expect(result?.text).toBe('done');
      expect(api.calls).toEqual([]);
    });

    it('keeps the content of the first read when the caller changes it', async () => {
      const seen: string[][] = [];
      for (const eager of [false, true]) {
        useNewSettings();
        if (eager) startEagerly();
        await warmUp();
        const bytes = Buffer.from('before');
        provider.script.answers = [
          [read('b.bin')],
          [read('b.bin')],
          bash('cat b.bin'),
          'done',
        ];
        provider.script.onRequest = () => {
          if (provider.requests.length === 2) bytes.write('after!');
        };
        await createTestAgent().run({
          prompt: 'go',
          files: [{ path: 'b.bin', bytes }],
        });
        provider.script.onRequest = undefined;
        seen.push(toolMessages());
      }

      expect(seen[0]?.join()).not.toContain('after!');
      expect(seen[0]).toEqual(seen[1]);
    });

    it('does not answer a read once the run is aborted', async () => {
      for (const eager of [false, true]) {
        useNewSettings();
        if (eager) startEagerly();
        await warmUp();
        provider.script.answers = [[read('a.txt')], 'done'];
        const controller = new AbortController();
        const abortBeforeTheCall: ExtensionFactory = pi => {
          pi.on('tool_call', () => {
            controller.abort();
          });
        };
        const results: unknown[] = [];
        const { error } = await observe(
          createTestAgent({
            pi: { extensions: [abortBeforeTheCall] },
            events: { onToolResult: result => results.push(result) },
          }),
          { prompt: 'go', files, signal: controller.signal },
        );

        expect(error).toBeInstanceOf(TurnError);
        expect(JSON.stringify(results)).not.toContain('seeded');
        expect(api.sandboxes.size).toBe(0);
      }
    });

    it('is created when it cannot hold the files', async () => {
      for (const eager of [false, true]) {
        useNewSettings();
        if (eager) startEagerly();
        await warmUp();
        provider.script.answers = [[read('a')], [read('a/b.txt')], 'done'];
        const { error } = await observe(createTestAgent(), {
          prompt: 'go',
          files: [
            { path: 'a', text: 'file' },
            { path: 'a/b.txt', text: 'child' },
          ],
        });

        expect(String(error)).toContain('The sandbox did not start');
        expect(api.sandboxes.size).toBe(0);
      }
    });

    it('is not created for any turn of a thread that only reads', async () => {
      await warmUp();
      const agent = createTestAgent();
      const thread = createThread();
      for (const prompt of ['one', 'two', 'three']) {
        provider.script.answers = [[read('a.txt')], `answer ${prompt}`];
        await agent.run({ prompt, thread, files });
      }

      expect(api.calls).toEqual([]);
      expect(toolMessages()[0]).toContain('seeded');
      expect(provider.requests.at(-1)?.body).toContain('answer two');
    });

    it('answers later reads itself once a command has used it', async () => {
      await warmUp();
      provider.script.answers = [
        [read('a.txt')],
        bash('echo changed > a.txt; echo ran-$((40+2))'),
        [read('a.txt')],
        'done',
      ];
      await createTestAgent().run({ prompt: 'go', files });

      const messages = toolMessages();
      expect(messages[0]).toContain('seeded');
      expect(messages[2]).toContain('ran-42');
      expect(messages[4]).toContain('changed');
      expect(api.createdCount()).toBe(2);
      expect(api.sandboxes.size).toBe(0);
    });

    it('answers a read that follows a write in the same message', async () => {
      // With a hook, nothing starts the sandbox before the calls run.
      const watch: ExtensionFactory = pi => {
        pi.on('tool_call', () => undefined);
      };
      const write = {
        name: 'write',
        arguments: { file_path: 'a.txt', content: 'changed\n' },
      };
      for (const extensions of [[], [watch]]) {
        useNewSettings();
        await warmUp();
        provider.script.answers = [[write, read('a.txt')], [read('a.txt')]];
        const { result } = await observe(
          createTestAgent({ pi: { extensions } }),
          { prompt: 'go', files },
        );

        expect(toolMessages().at(-1)).toContain('changed');
        expect(result?.files.map(file => file.path)).toEqual(['a.txt']);
        // Both reads.
        expect(
          api.calls.filter(call => call.endsWith('/fs/read')).length,
        ).toBeGreaterThanOrEqual(2);
        expect(api.sandboxes.size).toBe(0);
      }
    });

    it('is created for a file that the caller did not pass', async () => {
      await warmUp();
      const creation = createSignal();
      api.behavior.hold = call => {
        if (call === CREATE) creation.send();
        return undefined;
      };
      provider.script.answers = [[read('a.txt'), read('none.txt')], 'done'];
      await createTestAgent().run({ prompt: 'go', files });
      await creation.sent;

      expect(toolMessages()[0]).toContain('seeded');
      expect(toolMessages()[1]).toContain('Path not found: none.txt');
    });

    it('is not created while the model writes such a call', async () => {
      await warmUp();
      const slow = (call: ToolCall) => ({ call, until: sleep(100) });
      provider.script.answers = [slow(read('a.txt')), 'done'];
      await createTestAgent().run({ prompt: 'go', files });
      expect(api.calls).toEqual([]);

      // Without files, a read always needs the sandbox.
      const creation = createSignal();
      api.behavior.hold = call => {
        if (call === CREATE) creation.send();
        return undefined;
      };
      provider.script.answers = [
        { call: read('a.txt'), until: creation.sent },
        'done',
      ];
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        timeoutMs: 20_000,
      });
      expect(error).toBeUndefined();
    });

    it('obeys extension hooks around the read', async () => {
      await warmUp();
      const hooks: ExtensionFactory = pi => {
        pi.on('tool_call', event => {
          const input = event.input as { file_path: string };
          if (input.file_path === 'long.txt') {
            return { block: true, reason: 'not allowed' };
          }
          if (input.file_path === 'alias') input.file_path = 'a.txt';
          return undefined;
        });
        pi.on('tool_result', event => ({
          content: [...event.content, { type: 'text', text: 'checked' }],
        }));
      };
      provider.script.answers = [[read('alias'), read('long.txt')], 'done'];
      const agent = createTestAgent({ pi: { extensions: [hooks] } });
      await agent.run({ prompt: 'go', files });

      expect(toolMessages()[0]).toMatch(/seeded.*checked/);
      expect(toolMessages()[1]).toContain('not allowed');
      expect(api.calls).toEqual([]);
    });

    it('is not created for a nested agent either', async () => {
      await warmUp();
      const child = createTestAgent();
      const ask = {
        description: 'ask',
        schema: z.object({}),
        execute: async () => {
          const childFiles = [{ path: 'a.txt', text: 'of the child' }];
          return (await child.run({ prompt: 'child', files: childFiles })).text;
        },
      };
      provider.script.answers = [
        [{ name: 'ask', arguments: {} }],
        [read('a.txt')],
        'child answer',
        [read('a.txt')],
        'done',
      ];
      await createTestAgent({ tools: { ask } }).run({ prompt: 'go', files });

      expect(provider.requests[2]?.body).toContain('of the child');
      expect(toolMessages()[0]).toContain('child answer');
      expect(toolMessages()[2]).toContain('seeded');
      expect(api.calls).toEqual([]);
    });

    it('can still be replaced after them when its directory changed', async () => {
      await warmUp({ cwd: '/home/ubuntu' });
      provider.script.answers = [
        [read('a.txt')],
        bash('pwd'),
        [read('a.txt')],
        bash('pwd'),
        'done',
      ];
      const onError = vi.fn();
      const { result, error } = await observe(createTestAgent(), {
        prompt: 'go',
        files,
        events: { onError },
      });

      expect(error).toBeUndefined();
      expect(result?.text).toBe('done');
      expect(onError).not.toHaveBeenCalled();
      expect(toolMessages()[2]).toContain('/home/ubuntu/pi');
      expect(api.sandboxes.size).toBe(0);
    });

    it('fails the run when a later command cannot start it', async () => {
      await warmUp({ failCreate: { status: 400, message: 'quota exceeded' } });
      provider.script.answers = [[read('a.txt')], bash('echo ok')];
      const thread = createThread();
      const { error } = await observe(createTestAgent(), {
        prompt: 'one',
        thread,
        files,
      });
      expect((error as TurnError).message).toMatch(/sandbox did not start/);

      api.behavior.failCreate = undefined;
      await createTestAgent().run({ prompt: 'two', thread });
      expect(toolMessages()[0]).toContain('seeded');
    });
  });

  describe('that fails to start', () => {
    const quota = { status: 400, message: 'quota exceeded' };

    it('ends the turn, and the model never sees the error', async () => {
      await warmUp({ failCreate: quota });
      provider.script.answers = [bash('echo ok'), 'never asked for'];
      const onError = vi.fn();
      const onToolCall = holdCreation().send;
      const { error } = await observe(
        createTestAgent({ events: { onError, onToolCall } }),
        { prompt: 'go' },
      );

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect((error as TurnError).cause).toBeInstanceOf(Error);
      expect((error as TurnError).usage?.totalTokens).toBe(10);
      expect(onError.mock.calls).toEqual([[error]]);
      // The price of a failed start: a run that waits sends no request.
      expect(provider.requests).toHaveLength(1);
    });

    it('fails after a tool that did not need the sandbox', async () => {
      startEagerly();
      await warmUp({ failCreate: quota });
      provider.script.answers = [[{ name: 'note', arguments: {} }], SILENCE];
      const creation = holdCreation();
      provider.script.onRequest = () => {
        if (provider.requests.length === 2) creation.send();
      };
      const execute = vi.fn(() => 'noted');
      const onError = vi.fn();
      const { error } = await observe(
        createTestAgent({
          tools: {
            note: { description: 'note', schema: z.object({}), execute },
          },
          events: { onError },
        }),
        { prompt: 'go' },
      );

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect(onError.mock.calls).toEqual([[error]]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(provider.requests).toHaveLength(2);
    });

    it('keeps the finished tool calls of a thread', async () => {
      await warmUp({ failCreate: quota });
      // The command still waits for the sandbox when its start fails.
      provider.script.answers = [
        [{ name: 'send', arguments: {} }],
        bash('echo waiting'),
      ];
      const creation = holdCreation();
      const send = {
        description: 'send',
        schema: z.object({}),
        execute: () => 'mail-4711 sent',
      };
      const thread = createThread();
      const { error } = await observe(
        createTestAgent({
          tools: { send },
          events: {
            onToolCall: ({ name }) => {
              if (name === 'bash') creation.send();
            },
          },
        }),
        { prompt: 'one', thread },
      );
      expect((error as TurnError).message).toMatch(/sandbox did not start/);

      Object.assign(api.behavior, { failCreate: undefined, hold: undefined });
      provider.requests.length = 0;
      const saved = threadFromJSON(
        JSON.parse(JSON.stringify(thread)) as ThreadState,
      );
      for (const prompt of ['two', 'three']) {
        const { error: later } = await observe(createTestAgent(), {
          prompt,
          thread: saved,
        });
        expect(later).toBeUndefined();
        expect(provider.requests.at(-1)?.body).toContain('mail-4711 sent');
        expect(provider.requests.at(-1)?.body).toContain('echo waiting');
      }
    });

    it('leaves a thread as it was when no tool was called', async () => {
      startEagerly();
      await warmUp({ failCreate: quota });
      provider.script.answers = [SILENCE];
      provider.script.onRequest = holdCreation().send;
      const thread = createThread();
      const before = JSON.stringify(thread);
      const { error } = await observe(createTestAgent(), {
        prompt: 'one',
        thread,
      });

      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect(JSON.stringify(thread)).toBe(before);
    });

    /** Start agents from tools, and fail the creation once all of them run. */
    async function failWhileAgentsRun(
      failCreate: { status: number; message: string },
      child: Partial<AgentOptions> = {},
    ) {
      startEagerly();
      await warmUp({ failCreate });
      const count = 3;
      const childAgent = createTestAgent({ sandbox: 'virtual', ...child });
      const childErrors: unknown[] = [];
      provider.script.answers = [
        Array.from({ length: count }, () => ({ name: 'ask', arguments: {} })),
        ...Array.from({ length: count }, (): Answer => SILENCE),
      ];
      const creation = holdCreation();
      provider.script.onRequest = () => {
        if (provider.requests.length === 1 + count) creation.send();
      };
      const onError = vi.fn();
      const agent = createTestAgent({
        tools: {
          ask: {
            description: 'ask',
            schema: z.object({}),
            // Does not pass on the signal: a nested run inherits it.
            execute: async () => {
              const { error } = await observe(childAgent, { prompt: 'child' });
              childErrors.push(error);
              // The failure is known by now: this run sends no request.
              await observe(childAgent, { prompt: 'another child' });
              return 'over';
            },
          },
        },
        events: { onError },
      });
      const outcome = await Promise.race([
        observe(agent, { prompt: 'go' }),
        sleep(10_000, undefined, { ref: false }),
      ]);
      return { error: outcome?.error, childErrors, count, onError };
    }

    it('cancels the agents that its tools started', async () => {
      const { error, childErrors, count, onError } =
        await failWhileAgentsRun(quota);

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect(onError.mock.calls).toEqual([[error]]);
      expect(childErrors).toHaveLength(count);
      for (const childError of childErrors) {
        expect(childError).toBeInstanceOf(TurnError);
      }
      expect(provider.requests).toHaveLength(1 + count);
    });

    it('does not blame the logins of those agents', async () => {
      const onCredentialFallback = vi.fn();
      const { error, count } = await failWhileAgentsRun(
        { status: 401, message: 'Unauthorized' },
        {
          credentials: [
            { type: 'apiKeys', keys: { anthropic: 'one' } },
            { type: 'apiKeys', keys: { anthropic: 'two' } },
          ],
          events: { onCredentialFallback },
        },
      );

      expect(error).toBeInstanceOf(TurnError);
      expect(onCredentialFallback).not.toHaveBeenCalled();
      expect(provider.requests).toHaveLength(1 + count);
    });

    it('waits for a running tool no longer than after an abort', async () => {
      const order: Record<string, string[]> = {};
      for (const end of ['abort', 'failed start']) {
        useNewSettings();
        Object.assign(api.behavior, { failCreate: undefined, hold: undefined });
        provider.script.onRequest = undefined;
        startEagerly();
        await warmUp({ failCreate: quota });
        provider.script.answers = [[{ name: 'slow', arguments: {} }]];
        const creation = holdCreation();
        const controller = new AbortController();
        const events: string[] = [];
        order[end] = events;
        const agent = createTestAgent({
          tools: {
            slow: {
              description: 'slow',
              schema: z.object({}),
              // Ignores its signal.
              execute: async () => {
                if (end === 'abort') controller.abort(new Error('cancelled'));
                else creation.send();
                await sleep(700);
                events.push('tool returned');
                return 'over';
              },
            },
          },
        });
        const { error } = await observe(agent, {
          prompt: 'go',
          signal: controller.signal,
        });
        events.push('run rejected');
        expect(error).toBeInstanceOf(TurnError);
        expect(provider.requests).toHaveLength(1);
        creation.send();
        await vi.waitFor(() => {
          expect(events).toHaveLength(2);
        });
      }
      expect(order['failed start']).toEqual(order['abort']);
    });

    it('stops an answer that has begun', async () => {
      startEagerly();
      await warmUp({ failCreate: quota });
      provider.script.answers = [ENDLESS];
      const onFinish = vi.fn();
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        events: { onText: holdCreation().send, onFinish },
      });

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect(onFinish).not.toHaveBeenCalled();
    });

    it('keeps a finished answer and an accepted submission', async () => {
      startEagerly();
      await warmUp({ failCreate: quota });
      const thread = createThread();
      const note = {
        description: 'note',
        schema: z.object({}),
        execute: () => 'noted-4711',
      };
      provider.script.answers = [[{ name: 'note', arguments: {} }], 'done'];
      const text = await observe(createTestAgent({ tools: { note } }), {
        prompt: 'go',
        thread,
        events: { onFinish: holdCreation().send },
      });
      expect(text.result?.text).toBe('done');

      provider.script.answers = [
        [{ name: 'submitResult', arguments: { a: 'x' } }],
      ];
      const submitted = await createTestAgent().run({
        prompt: 'go',
        schema: z.object({ a: z.string() }),
        events: { onFinish: holdCreation().send },
      });
      expect(submitted.data).toEqual({ a: 'x' });

      // The thread has the whole turn, although no sandbox ever existed.
      Object.assign(api.behavior, { failCreate: undefined, hold: undefined });
      provider.requests.length = 0;
      await createTestAgent().run({ prompt: 'and then?', thread });
      expect(provider.requests[0]?.body).toContain('done');
      expect(provider.requests[0]?.body).toContain('noted-4711');
    });

    it('fails when a seeded file cannot be written', async () => {
      startEagerly();
      await warmUp({ dropConnection: call => call.endsWith('/fs/write') });
      provider.script.onRequest = holdCreation().send;
      provider.script.answers = [ENDLESS];
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        files: [{ path: 'a.txt', text: 'a' }],
      });

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect(provider.requests).toHaveLength(1);
      expect(api.sandboxes.size).toBe(0);
    });

    it('fails when the connection to Vercel drops', async () => {
      await warmUp({ dropConnection: call => call === CREATE });
      provider.script.onRequest = holdCreation().send;
      provider.script.answers = [bash('echo ok')];
      const { error } = await observe(createTestAgent(), { prompt: 'go' });

      expect(error).toBeInstanceOf(TurnError);
      expect(provider.requests).toHaveLength(1);
      expect(api.sandboxes.size).toBe(0);
    });
  });

  describe('that rejects the Vercel token', () => {
    const unauthorized = { status: 401, message: 'Unauthorized' };

    it.each(['before the first request', 'after the first request'])(
      'does not try the next model login, %s',
      async when => {
        if (when.startsWith('after')) {
          startEagerly();
          await warmUp();
          provider.script.onRequest = holdCreation().send;
        }
        api.behavior.failCreate = unauthorized;
        api.calls.length = 0;
        provider.script.answers = [ENDLESS];
        const onCredentialFallback = vi.fn();
        const { error } = await observe(
          createTestAgent({
            credentials: [
              { type: 'apiKeys', keys: { anthropic: 'one' } },
              { type: 'apiKeys', keys: { anthropic: 'two' } },
            ],
            events: { onCredentialFallback },
          }),
          { prompt: 'go' },
        );

        expect(error).toBeInstanceOf(Error);
        expect(onCredentialFallback).not.toHaveBeenCalled();
        expect(api.calls.filter(call => call === CREATE)).toHaveLength(1);
      },
    );

    it('keeps a fallback that is decided when the start fails', async () => {
      startEagerly();
      await warmUp({ failCreate: unauthorized });
      provider.script.answers = [{ status: 401 }, 'second login'];
      const creation = holdCreation();
      const failDuringTeardown: ExtensionFactory = pi => {
        pi.on('session_shutdown', async () => {
          creation.send();
          await sleep(100);
        });
      };
      const onError = vi.fn();
      const onCredentialFallback = vi.fn(() => {
        api.behavior.failCreate = undefined;
      });
      const { result, error } = await observe(
        createTestAgent({
          credentials: [
            { type: 'apiKeys', keys: { anthropic: 'one' } },
            { type: 'apiKeys', keys: { anthropic: 'two' } },
          ],
          pi: { extensions: [failDuringTeardown] },
          events: { onError, onCredentialFallback },
        }),
        { prompt: 'go' },
      );

      expect(error).toBeUndefined();
      expect(result?.text).toBe('second login');
      expect(onCredentialFallback).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });

    it('does not blame the login of a pool', async () => {
      Object.assign(api.behavior, { failCreate: unauthorized });
      const release = vi.fn(() => Promise.resolve(undefined));
      const pool = {
        acquire: () =>
          Promise.resolve({
            key: 'login',
            store: { read: () => Promise.resolve(null), modify: vi.fn() },
            release,
          }),
      };
      const { error } = await observe(
        createTestAgent({
          credentials: { type: 'pool', pool: pool as never },
        }),
        { prompt: 'go' },
      );

      expect(error).toBeInstanceOf(Error);
      expect(release.mock.calls).toEqual([[{ answered: false }]]);
    });
  });

  describe('when the run is cancelled', () => {
    /** Cancel at `phase` while the creation, or a seed write, is stuck. */
    async function cancelAt(
      phase: 'request' | 'text' | 'tool call' | 'seed write' | 'teardown',
      answer: Answer,
    ) {
      if (phase !== 'tool call') startEagerly();
      await warmUp();
      provider.script.answers = [answer];
      const controller = new AbortController();
      const reason = new Error('caller cancelled');
      const cancelIf = (reached: string) => () => {
        if (phase === reached) controller.abort(reason);
      };
      provider.script.onRequest = cancelIf('request');
      const stuck = createSignal();
      api.behavior.hold = call => {
        if (phase !== 'seed write') {
          return call === CREATE ? stuck.sent : undefined;
        }
        if (!call.endsWith('/fs/write')) return undefined;
        controller.abort(reason);
        return stuck.sent;
      };
      const teardown: ExtensionFactory = pi => {
        pi.on('session_shutdown', cancelIf('teardown'));
      };
      // Settles although nothing is released yet.
      const outcome = await observe(
        createTestAgent({ pi: { extensions: [teardown] } }),
        {
          prompt: 'go',
          files: [{ path: 'a.txt', text: 'a' }],
          signal: controller.signal,
          events: {
            onText: cancelIf('text'),
            onToolCall: cancelIf('tool call'),
          },
        },
      );
      stuck.send();
      await vi.waitFor(
        () => {
          expect(api.calls.at(-1)).toBe(DELETE);
          expect(api.sandboxes.size).toBe(0);
        },
        { timeout: 5_000 },
      );
      expect(api.createdCount()).toBe(2);
      return { ...outcome, reason };
    }

    it.each([
      ['request', SILENCE],
      ['text', ENDLESS],
      ['tool call', bash('echo ok')],
      ['seed write', SILENCE],
    ] as const)('ends at once at the first %s', async (phase, answer) => {
      const { error, reason } = await cancelAt(phase, answer);
      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).cause).toBe(reason);
    });

    /** Cancel a run whose sandbox exists and still makes its work directory. */
    async function cancelDuringMkdir() {
      startEagerly();
      await warmUp();
      const mkdir = createSignal();
      const controller = new AbortController();
      api.behavior.hold = call => {
        if (call !== COMMAND) return undefined;
        controller.abort(new Error('caller cancelled'));
        return mkdir.sent;
      };
      provider.script.answers = [SILENCE];
      // Settles although the command does not end.
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        signal: controller.signal,
      });
      expect(error).toBeInstanceOf(TurnError);
      expect(api.calls.filter(call => call === COMMAND)).toHaveLength(1);
      return mkdir;
    }

    // Vercel starts a stopped sandbox again for a command that it interrupts.
    it('lets the work directory finish before it stops the sandbox', async () => {
      const mkdir = await cancelDuringMkdir();
      await sleep(300);
      expect(api.calls.at(-1)).toBe(COMMAND);
      expect(api.sandboxes.size).toBe(1);

      mkdir.send();
      await vi.waitFor(() => {
        expect(api.sandboxes.size).toBe(0);
      });
      expect(api.calls.filter(call => call === CREATE)).toHaveLength(1);
      expect(api.calls.some(call => call.includes('resume'))).toBe(false);
    });

    it('deletes a sandbox whose setup never ends', async () => {
      const mkdir = await cancelDuringMkdir();
      await vi.waitFor(
        () => {
          expect(api.sandboxes.size).toBe(0);
        },
        { timeout: 10_000, interval: 100 },
      );
      mkdir.send();
    });

    it('returns a finished answer without its sandbox', async () => {
      const { result } = await cancelAt('teardown', 'done');
      expect(result?.text).toBe('done');
    });

    it('ends when timeoutMs is over', async () => {
      await warmUp();
      const creation = holdCreation();
      provider.script.answers = [bash('echo ok')];
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        timeoutMs: 500,
      });
      expect((error as TurnError).cause).toMatchObject({
        name: 'TimeoutError',
      });
      creation.send();
      await vi.waitFor(
        () => {
          expect(api.calls.at(-1)).toBe(DELETE);
        },
        { timeout: 5_000 },
      );
      expect(api.sandboxes.size).toBe(0);
    });

    it('leaves a thread as it was before the turn', async () => {
      await warmUp();
      const agent = createTestAgent();
      const thread = createThread();
      provider.script.answers = [bash('echo one'), 'first'];
      await agent.run({ prompt: 'one', thread });

      const creation = holdCreation();
      const controller = new AbortController();
      provider.script.answers = [SILENCE];
      provider.script.onRequest = () => {
        controller.abort(new Error('caller cancelled'));
      };
      // Settles although the sandbox does not exist yet.
      const { error } = await observe(agent, {
        prompt: 'two',
        thread,
        signal: controller.signal,
      });
      expect(error).toBeInstanceOf(TurnError);
      creation.send();

      Object.assign(provider.script, { answers: [], onRequest: undefined });
      provider.requests.length = 0;
      await agent.run({ prompt: 'three', thread });
      const body = provider.requests[0]?.body ?? '';
      expect(body).toContain('echo one');
      expect(body).toContain('first');
      expect(body).toContain('three');
      await vi.waitFor(() => {
        expect(api.sandboxes.size).toBe(0);
      });
    });

    it.each<[string, Partial<AgentOptions>]>([
      ['another Vercel sandbox', {}],
      // This one reads the journal from its sandbox.
      ['a virtual sandbox', { sandbox: 'virtual' }],
    ])('keeps finished tool calls for a turn in %s', async (_name, next) => {
      await warmUp();
      const creation = holdCreation();
      const controller = new AbortController();
      const thread = createThread();
      // The command still waits for the sandbox when the run is cancelled.
      provider.script.answers = [
        [{ name: 'send', arguments: {} }],
        bash('echo waiting'),
      ];
      const onToolCall = ({ name }: { name: string }) => {
        if (name === 'bash') controller.abort(new Error('caller cancelled'));
      };
      const send = {
        description: 'send',
        schema: z.object({}),
        execute: () => 'mail-4711 sent',
      };
      const agent = createTestAgent({
        tools: { send },
        events: { onToolCall },
      });
      // Settles although the sandbox does not exist yet.
      const { error } = await observe(agent, {
        prompt: 'one',
        thread,
        signal: controller.signal,
      });
      expect(error).toBeInstanceOf(TurnError);
      expect(api.sandboxes.size).toBe(0);
      creation.send();

      provider.requests.length = 0;
      const saved = threadFromJSON(
        JSON.parse(JSON.stringify(thread)) as ThreadState,
      );
      for (const prompt of ['two', 'three']) {
        await createTestAgent(next).run({ prompt, thread: saved });
        const body = provider.requests.at(-1)?.body;
        expect(body).toContain('mail-4711 sent');
        expect(body).toContain('echo waiting');
      }
      expect(provider.requests.at(-1)?.body).toContain('two');
    });

    it('creates no sandbox for a run that is already cancelled', async () => {
      await warmUp();
      const reason = new Error('caller cancelled');
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        signal: AbortSignal.abort(reason),
      });

      expect(error).toBeInstanceOf(Error);
      expect(provider.requests).toHaveLength(0);
      expect(api.calls).toEqual([]);
    });
  });

  describe('whose directory runcell chooses', () => {
    beforeEach(() => {
      // The default image.
      delete settings.runtime;
    });

    const files = [
      { path: 'AGENTS.md', text: 'Be brief.' },
      {
        path: '.agents/skills/s1/SKILL.md',
        text: '---\nname: s1\ndescription: one\n---\nbody-4711',
      },
      { path: 'data/a.txt', text: 'seeded' },
    ];
    const tool = (name: string, args: Record<string, unknown>): ToolCall[] => [
      { name, arguments: args },
    ];

    it('is not created by the first run of a process that needs none', async () => {
      api.behavior.failCreate = { status: 401, message: 'Unauthorized' };
      const { result } = await observe(createTestAgent(), {
        prompt: 'go',
        files,
      });

      expect(result?.text).toBe('done');
      expect(provider.requests[0]?.body).toContain('/vercel/pi_workspace');
      expect(api.calls).toEqual([]);
    });

    it.each(['/vercel', '/vercel/sandbox', '/app'])(
      'works the same when the sandbox starts in %s',
      async cwd => {
        api.behavior.cwd = cwd;
        const agent = createTestAgent();
        const thread = createThread();
        const bodies: string[][] = [];
        // The first run of the settings, a later one, and two turns of a thread.
        for (const options of [{}, {}, { thread }, { thread }]) {
          provider.requests.length = 0;
          provider.script.answers = [
            bash('pwd; cat data/a.txt'),
            tool('read', { file_path: 'data/a.txt' }),
            tool('read', { file_path: '.agents/skills/s1/SKILL.md' }),
            tool('write', { file_path: 'out/b.txt', content: 'one two' }),
            tool('edit', {
              file_path: 'out/b.txt',
              old_string: 'two',
              new_string: '2',
            }),
            tool('grep', { pattern: 'seed' }),
            'finished',
          ];
          const { result, error } = await observe(agent, {
            prompt: 'go',
            files,
            ...options,
          });

          expect(error).toBeUndefined();
          expect(result?.text).toBe('finished');
          expect(
            result?.files.map(({ path, bytes }) => [
              path,
              Buffer.from(bytes).toString('utf8'),
            ]),
          ).toEqual([['out/b.txt', 'one 2']]);
          bodies.push(comparableBodies());
        }

        const [first = [], second = [], ...turns] = bodies;
        const last = first.at(-1) ?? '';
        expect(first[0]).toContain('Be brief.');
        expect(first[0]).toContain('/.agents/skills/s1/SKILL.md');
        expect(last).toMatch(/\/vercel\/pi_workspace\\nseeded/);
        expect(last).toContain('body-4711');
        expect(last).toContain('data/a.txt:1:seeded');
        const system = (body = '{}') =>
          (JSON.parse(body) as { messages: unknown[] }).messages[0];
        // Same prompt prefix, so that provider caches work.
        expect(second).toEqual(first);
        expect(system(turns[1]?.[0])).toEqual(system(turns[0]?.[0]));
        expect(turns[1]?.[0]).toContain('body-4711');
        expect(api.createdCount()).toBe(4);
        expect(api.sandboxes.size).toBe(0);
      },
    );

    it('adds no command when the sandbox starts in that directory', async () => {
      const commands: Record<string, number> = {};
      for (const cwd of ['/vercel', '/app']) {
        api.behavior.cwd = cwd;
        api.calls.length = 0;
        provider.script.answers = [bash('echo ok'), 'done'];
        await createTestAgent().run({ prompt: 'go' });
        commands[cwd] = api.calls.filter(call => call === COMMAND).length;
      }
      expect(commands).toEqual({ '/vercel': 2, '/app': 3 });
    });

    const SUDO = 'chown() { true; }; sudo() { eval "$2 $3 $4"; }; ';

    /** The user cannot write to `/vercel`, and has `sudo` or not. */
    function denyParent(hasSudo: boolean) {
      api.behavior.cwd = '/app';
      api.behavior.editCommand = command =>
        command.includes('sudo -n mkdir')
          ? `${hasSudo ? SUDO : ''}${command.replace('mkdir', 'false')}`
          : command;
    }

    it('takes a directory that only root can make', async () => {
      denyParent(true);
      provider.script.answers = [bash('pwd; echo x > a.txt; cat a.txt')];
      const { result, error } = await observe(createTestAgent(), {
        prompt: 'go',
      });

      expect(error).toBeUndefined();
      expect(result?.text).toBe('done');
      expect(provider.requests[1]?.body).toContain('/vercel/pi_workspace\\nx');
      expect(api.createdCount()).toBe(1);
    });

    it('starts again, and remembers it, without a usable directory', async () => {
      denyParent(false);
      provider.script.answers = [bash('pwd'), bash('pwd'), 'done', bash('pwd')];
      const agent = createTestAgent();
      for (const created of [2, 3]) {
        const { result, error } = await observe(agent, { prompt: 'go' });
        expect(error).toBeUndefined();
        expect(result?.text).toBe('done');
        expect(provider.requests.at(-1)?.body).toContain('/app/pi_workspace');
        expect(api.createdCount()).toBe(created);
      }
      expect(api.sandboxes.size).toBe(0);
    });
  });

  describe('with another working directory than before', () => {
    it('starts the run again with the right one', async () => {
      startEagerly();
      await warmUp({ cwd: '/home/ubuntu' });
      provider.script.onRequest = holdCreation().send;
      provider.script.answers = [SILENCE, bash('pwd'), 'done'];
      const onError = vi.fn();
      const agent = createTestAgent({ events: { onError } });
      const { result, error } = await observe(agent, { prompt: 'go' });

      expect(error).toBeUndefined();
      expect(result?.text).toBe('done');
      expect(onError).not.toHaveBeenCalled();
      const [wrong, ...right] = provider.requests.map(({ body }) => body);
      expect(wrong).toContain('/vercel/sandbox/pi');
      expect(right).toHaveLength(2);
      for (const body of right) {
        expect(body).toContain('/home/ubuntu/pi');
        expect(body).not.toContain('/vercel/sandbox/pi');
      }
      expect(api.sandboxes.size).toBe(0);

      provider.requests.length = 0;
      await agent.run({ prompt: 'again' });
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0]?.body).toContain('/home/ubuntu/pi');
    });

    it('keeps the login of a pool when it starts again', async () => {
      startEagerly();
      await warmUp({ cwd: '/home/ubuntu' });
      provider.script.onRequest = holdCreation().send;
      provider.script.answers = [SILENCE, 'done'];
      const store: CredentialStore = {
        withLock: async (_key, fn) => (await fn(undefined)).result,
      };
      const release = vi.fn(() => Promise.resolve(undefined));
      const acquire = vi.fn(() =>
        Promise.resolve({
          key: 'login',
          store,
          release,
        }),
      );
      const onError = vi.fn();
      const { result, error } = await observe(
        createTestAgent({
          credentials: { type: 'pool', pool: { acquire } },
          events: { onError },
        }),
        { prompt: 'go' },
      );

      expect(error).toBeUndefined();
      expect(result?.text).toBe('done');
      expect(onError).not.toHaveBeenCalled();
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(release.mock.calls).toEqual([[{ answered: true }]]);
    });

    it('starts again when the only tool calls still wait for the sandbox', async () => {
      await warmUp({ cwd: '/home/ubuntu' });
      const calls = [...bash('pwd'), ...bash('echo two')];
      provider.script.answers = [calls, bash('pwd'), 'done'];
      const creation = holdCreation();
      const onError = vi.fn();
      const hook = vi.fn(() => undefined);
      const watch: ExtensionFactory = pi => {
        pi.on('tool_call', hook);
      };
      const agent = createTestAgent({ pi: { extensions: [watch] } });
      const { result, error } = await observe(agent, {
        prompt: 'go',
        events: {
          onError,
          // Until both calls wait.
          onToolCall: () => void sleep(200).then(creation.send),
        },
      });

      expect(error).toBeUndefined();
      expect(result?.text).toBe('done');
      expect(onError).not.toHaveBeenCalled();
      // Hooks see the calls of both starts.
      expect(hook).toHaveBeenCalledTimes(3);
      expect(provider.requests).toHaveLength(3);
      expect(provider.requests[2]?.body).toMatch(/\/home\/ubuntu\/pi[\w-]+\\n/);
      expect(api.sandboxes.size).toBe(0);
    });

    it('fails when another tool has run', async () => {
      await warmUp({ cwd: '/home/ubuntu' });
      provider.script.answers = [
        [{ name: 'note', arguments: {} }, ...bash('pwd')],
      ];
      const creation = holdCreation();
      const execute = vi.fn(() => {
        void sleep(200).then(creation.send);
        return 'noted';
      });
      const onError = vi.fn();
      const { error } = await observe(
        createTestAgent({
          tools: {
            note: { description: 'note', schema: z.object({}), execute },
          },
          events: { onError },
        }),
        { prompt: 'go' },
      );

      expect(error).toBeInstanceOf(TurnError);
      expect(onError.mock.calls).toEqual([[error]]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(provider.requests).toHaveLength(1);
    });

    it('works in any directory, and follows a change between two runs', async () => {
      api.behavior.cwd = '/vercel';
      await warmUp();
      const outputs: string[] = [];
      for (const cwd of [
        '/vercel',
        '/vercel',
        '/home/ubuntu',
        '/home/ubuntu',
      ]) {
        api.behavior.cwd = cwd;
        // The run after the change starts again and asks for the command again.
        provider.script.answers = [bash('pwd; cat a.txt'), 'done'];
        if (outputs.length === 2) {
          provider.script.answers.unshift(bash('pwd; cat a.txt'));
        }
        const { result, error } = await observe(createTestAgent(), {
          prompt: 'go',
          files: [{ path: 'a.txt', text: 'seeded' }],
        });
        expect(error).toBeUndefined();
        expect(result?.text).toBe('done');
        const [output] =
          /[\w/]+\/pi[\w-]+\\nseeded/.exec(
            provider.requests.at(-1)?.body ?? '',
          ) ?? [];
        outputs.push(output?.replace(/\/pi.*/, '') ?? 'none');
      }

      expect(outputs).toEqual([
        '/vercel',
        '/vercel',
        '/home/ubuntu',
        '/home/ubuntu',
      ]);
      // One to learn the directory, one for each run, one for the restart.
      expect(api.createdCount()).toBe(6);
      expect(provider.requests).toHaveLength(9);
      expect(api.sandboxes.size).toBe(0);
    });

    it('fails when a tool has run before the first command', async () => {
      await warmUp({ cwd: '/home/ubuntu' });
      provider.script.answers = [
        [{ name: 'note', arguments: {} }],
        bash('pwd'),
      ];
      const note = {
        description: 'note',
        schema: z.object({}),
        execute: () => 'noted',
      };
      const agent = createTestAgent({ tools: { note } });
      const { error } = await observe(agent, { prompt: 'go' });
      expect((error as TurnError).message).toMatch(
        /changed from \/vercel\/sandbox to \/home\/ubuntu/,
      );
      expect(api.createdCount()).toBe(2);
      expect(api.sandboxes.size).toBe(0);

      // The next run knows the directory.
      provider.script.answers = [bash('pwd'), 'done'];
      const next = await observe(agent, { prompt: 'go' });
      expect(next.result?.text).toBe('done');
      expect(api.createdCount()).toBe(3);
    });

    it('reports a run that is cancelled before it starts again', async () => {
      startEagerly();
      await warmUp({ cwd: '/home/ubuntu' });
      provider.script.onRequest = holdCreation().send;
      provider.script.answers = [SILENCE];
      const controller = new AbortController();
      const reason = new Error('caller cancelled');
      const abortDuringTeardown: ExtensionFactory = pi => {
        pi.on('session_shutdown', () => {
          controller.abort(reason);
        });
      };
      const onError = vi.fn();
      const { error } = await observe(
        createTestAgent({
          pi: { extensions: [abortDuringTeardown] },
          events: { onError },
        }),
        { prompt: 'go', signal: controller.signal },
      );

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).cause).toBe(reason);
      expect(onError.mock.calls).toEqual([[error]]);
      expect(provider.requests).toHaveLength(1);
    });

    it('fails a run whose text the caller already has', async () => {
      startEagerly();
      await warmUp({ cwd: '/home/ubuntu' });
      provider.script.answers = [ENDLESS];
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        events: { onText: holdCreation().send },
      });

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(
        /changed from \/vercel\/sandbox to \/home\/ubuntu/,
      );
      expect(api.sandboxes.size).toBe(0);
    });
  });

  it('still waits when the caller names the session', async () => {
    await warmUp({ createMs: 100 });
    const requestsAtCreation: number[] = [];
    api.behavior.hold = call => {
      if (call === CREATE) requestsAtCreation.push(provider.requests.length);
      return undefined;
    };
    await createTestAgent().run({ prompt: 'go', sessionId: 'sandbox-start' });

    expect(requestsAtCreation).toEqual([0]);
  });

  describe('that gets many files', () => {
    const UPLOAD = 'POST /v2/sandboxes/sessions/*/fs/write';
    const uploads = () => api.calls.filter(call => call === UPLOAD);
    const smallFiles = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        path: `data/${i}.txt`,
        text: `${i}`,
      }));

    /** Answer a call here instead of in the API, unless `answer` returns none. */
    function answerCalls(
      answer: (path: string, body: unknown) => Response | undefined,
    ) {
      const apiFetch = api.option['fetch'] as typeof fetch;
      settings = {
        ...settings,
        fetch: (input: string, init: RequestInit = {}) => {
          const response = answer(new URL(input).pathname, init.body);
          return response ? Promise.resolve(response) : apiFetch(input, init);
        },
      } as typeof settings;
    }

    /** Give a run `files` in a sandbox of the caller, and return that one. */
    async function seed(files: FileInput[], sandbox: SandboxOption = settings) {
      const handle = await createSandbox(sandbox);
      cleanups.push(() => handle.destroy());
      api.calls.length = 0;
      await createTestAgent().run({ prompt: 'go', files, sandbox: handle });
      return handle;
    }

    it('gets them with one request', async () => {
      await warmUp();
      provider.script.answers = [bash('cat data/99.txt; ls data | wc -l')];
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        files: smallFiles(100),
      });

      expect(error).toBeUndefined();
      expect(provider.requests[1]?.body).toMatch(/99\s*100\D/);
      expect(uploads()).toHaveLength(1);
      // The work directory, the directory of the files, and the tool call.
      expect(api.calls.filter(call => call === COMMAND)).toHaveLength(3);
    });

    it('keeps names and bytes, also in a sandbox of the caller', async () => {
      const long = 'n'.repeat(120);
      const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
      const files: FileInput[] = [
        { path: 'empty.txt', text: '' },
        { path: 'empty.bin', bytes: new Uint8Array() },
        { path: 'a dir/with "quotes" & spaces.bin', bytes },
        { path: 'ünï/文件-🎉.txt', text: 'é文🎉' },
        { path: `${long}/${long}/${long}.txt`, text: 'long' },
        { path: 'README.md', text: 'upper' },
        { path: 'readme.md', text: 'lower' },
      ];
      const handle = await seed(files);

      for (const file of files) {
        const expected =
          'bytes' in file ? file.bytes : new TextEncoder().encode(file.text);
        expect(await handle.readFile(file.path), file.path).toEqual(expected);
      }
      // Names that differ only in case do not go into the same request.
      expect(uploads()).toHaveLength(2);
    });

    it('splits them by number and by size', async () => {
      const count = 1001;
      const handle = await seed(smallFiles(count));
      expect(uploads()).toHaveLength(2);
      const listing = await handle.exec('ls data | wc -l');
      expect(listing.stdout.trim()).toBe(`${count}`);

      const mebibytes = [3, 1, 1, 5, 1];
      await seed(
        mebibytes.map((size, i) => ({
          path: `${i}.bin`,
          bytes: new Uint8Array(size * 1024 * 1024),
        })),
      );
      expect(uploads()).toHaveLength(4);
    });

    it('gets all of them when a request is repeated', async () => {
      const refusals = [
        () => new Response('{}', { status: 429 }),
        () => new Response('{}', { status: 500 }),
      ];
      const sizes: number[] = [];
      answerCalls((path, body) => {
        if (!path.endsWith('/fs/write')) return undefined;
        sizes.push((body as Uint8Array).byteLength);
        return refusals.shift()?.();
      });
      const handle = await seed(smallFiles(50));

      const listing = await handle.exec('ls data | wc -l');
      expect(listing.stdout.trim()).toBe('50');
      expect(sizes).toHaveLength(3);
      expect(new Set(sizes).size).toBe(1);
    });

    it('gets the files of a request that is too large one by one', async () => {
      const sizes: number[] = [];
      answerCalls((path, body) => {
        if (!path.endsWith('/fs/write')) return undefined;
        const { byteLength } = body as Uint8Array;
        sizes.push(byteLength);
        return byteLength > 10_000
          ? new Response('{}', { status: 413 })
          : undefined;
      });
      // Random bytes, which the archive cannot make smaller.
      const files = Array.from({ length: 20 }, (_, i) => ({
        path: `data/${i}.bin`,
        bytes: Uint8Array.from(randomBytes(2_000)),
      }));
      const handle = await seed(files);

      for (const { path, bytes } of files) {
        expect(await handle.readFile(path), path).toEqual(bytes);
      }
      expect(sizes).toHaveLength(21);
    });

    it.each([400, 403])('fails when a request gets a %i', async status => {
      answerCalls(path =>
        path.endsWith('/fs/write') ? new Response('{}', { status }) : undefined,
      );
      await expect(seed(smallFiles(3))).rejects.toThrow(`${status}`);
      expect(uploads()).toHaveLength(0);
    });

    it('sends no more of them after an abort', async () => {
      await warmUp();
      const controller = new AbortController();
      api.behavior.hold = call => {
        if (call !== UPLOAD) return undefined;
        setImmediate(() => {
          controller.abort(new Error('caller cancelled'));
        });
        return new Promise(() => undefined);
      };
      provider.script.answers = [bash('true')];
      const { error } = await observe(createTestAgent(), {
        prompt: 'go',
        files: smallFiles(5000),
        signal: controller.signal,
      });

      expect(error).toBeInstanceOf(TurnError);
      expect(uploads().length).toBeLessThan(5);
      await vi.waitFor(() => {
        expect(api.sandboxes.size).toBe(0);
      });
    });

    it('gets them one by one when a directory cannot be made at once', async () => {
      answerCalls((path, body) => {
        if (!path.endsWith('/cmd')) return undefined;
        const { command, args } = JSON.parse(body as string) as {
          command: string;
          args: string[];
        };
        if (command !== 'bash' || !args[1]?.includes('/data')) return undefined;
        const line = { id: 'cmd0', name: 'bash', args, cwd: '/', startedAt: 1 };
        const lines = [null, 1].map(exitCode => ({
          command: { ...line, sessionId: 'session1', exitCode },
        }));
        return new Response(
          lines.map(value => `${JSON.stringify(value)}\n`).join(''),
          { headers: { 'content-type': 'application/x-ndjson' } },
        );
      });
      const handle = await seed(smallFiles(3));

      expect(uploads()).toHaveLength(3);
      expect(await handle.readTextFile('data/2.txt')).toBe('2');
    });

    it('gets them one by one from a custom provider', async () => {
      const provider = createSandboxProvider(resolveSandboxConfig(settings));
      const handle = await seed(smallFiles(3), { type: 'custom', provider });

      expect(uploads()).toHaveLength(3);
      expect(await handle.readTextFile('data/2.txt')).toBe('2');
    });
  });

  it('starts many sandboxes at once and leaves none', async () => {
    startEagerly();
    await warmUp({ createMs: 300, callMs: 5 });
    const agent = createTestAgent();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => agent.run({ prompt: 'go' })),
    );

    expect(results.map(result => result.text)).toEqual(
      Array.from({ length: 20 }, () => 'done'),
    );
    expect(api.createdCount()).toBe(21);
    expect(api.sandboxes.size).toBe(0);
  });
});

describe('a lazy handle on Vercel', { timeout: 60_000 }, () => {
  const toldDirectory = (body: string | undefined) =>
    /\/[\w/]+\/pi-[\w-]+/.exec(body ?? '')?.[0];

  it('creates one sandbox for all runs, at the first tool, where the model was told', async () => {
    // A managed image: runcell knows the directory without a first sandbox.
    const { runtime: _runtime, ...managed } = settings;
    const sandbox = createLazySandbox(managed);
    const agent = createTestAgent();
    provider.script.answers = ['hello'];
    await agent.run({ prompt: 'one', sandbox });
    expect(api.calls).toEqual([]);

    provider.script.answers = [bash('pwd; echo a > a.txt'), 'done'];
    await agent.run({ prompt: 'two', sandbox });
    const told = toldDirectory(provider.requests[1]?.body);
    expect(told).toMatch(/^\/vercel\/pi-/);
    expect(provider.requests[2]?.body).toContain(`${told}\\n`);

    provider.script.answers = [bash('cat a.txt'), 'done'];
    await agent.run({ prompt: 'three', sandbox });
    expect(toldDirectory(provider.requests[3]?.body)).toBe(told);
    expect(await sandbox.readTextFile('a.txt')).toBe('a\n');
    expect(api.createdCount()).toBe(1);
    await sandbox.destroy();
    expect(api.sandboxes.size).toBe(0);
  });

  it('starts the run again, with the same sandbox, when the directory is another one', async () => {
    await warmUp({
      cwd: '/other',
      // The sandbox refuses the directory that runcell expects.
      editCommand: command =>
        command.includes('sudo -n mkdir') ? 'exit 1' : command,
    });
    const created = api.createdCount();
    const sandbox = createLazySandbox(settings);
    provider.script.answers = [bash('pwd'), bash('pwd'), 'done'];
    const { result, error } = await observe(createTestAgent(), {
      prompt: 'go',
      sandbox,
      files: [{ path: 'in.txt', text: 'in' }],
    });

    expect(error).toBeUndefined();
    expect(result?.text).toBe('done');
    expect(api.createdCount() - created).toBe(1);
    const told = toldDirectory(provider.requests.at(-1)?.body);
    expect(told).toMatch(/^\/other\/pi-/);
    expect(await sandbox.readTextFile('in.txt')).toBe('in');
    await sandbox.destroy();
    expect(api.sandboxes.size).toBe(0);
  });
});

describe(
  'a workspace that another worker attached to',
  { timeout: 60_000 },
  () => {
    it('goes on with the files and the thread of the first worker', async () => {
      const first = await createSandbox(settings);
      const thread = createThread();
      provider.script.answers = [bash('echo one > a.txt'), 'written'];
      await createTestAgent().run({ prompt: 'first', sandbox: first, thread });
      const saved = JSON.stringify({
        reference: await first.detach(),
        thread,
      });

      const { reference, thread: state } = JSON.parse(saved) as {
        reference: SandboxReference;
        thread: ThreadState;
      };
      const { sandbox } = await attachSandbox(reference, settings);
      provider.script.answers = [bash('pwd; cat a.txt'), 'read'];
      const { text } = await createTestAgent().run({
        prompt: 'second',
        sandbox,
        thread: threadFromJSON(state),
      });
      expect(text).toBe('read');
      const last = provider.requests.at(-1)?.body ?? '';
      expect(last).toContain(`${reference.workspace}\\none`);
      expect(last).toContain('written');
      expect(api.createdCount()).toBe(1);
      await sandbox.destroy();
      expect(api.sandboxes.size).toBe(0);
    });

    it('serves runs of two workers on one machine at the same time', async () => {
      const first = await createSandbox(settings);
      const { sandbox: second } = await attachSandbox(
        await first.reference(),
        settings,
      );
      provider.script.answers = [
        bash('echo x >> both.txt'),
        bash('echo x >> both.txt'),
        'done',
        'done',
      ];
      const runs = await Promise.all(
        [first, second].map(sandbox =>
          createTestAgent().run({ prompt: 'go', sandbox }),
        ),
      );
      expect(runs.map(run => run.text)).toEqual(['done', 'done']);
      expect(await first.readTextFile('both.txt')).toBe('x\nx\n');
      await second.destroy();
    });
  },
);
