/**
 * Runs that ask the model while their Vercel sandbox starts. Real Pi session,
 * real provider client and real Vercel adapter; the model and the Vercel API
 * are fakes on this machine.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';
import { createThread } from './thread.js';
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

/** One answer of the model. */
type Answer = string | ToolCall[] | typeof ENDLESS;

const bash = (command: string): ToolCall[] => [
  { name: 'bash', arguments: { command } },
];

const CREATE = 'POST /v3/sandboxes';
const DELETE = 'DELETE /v2/sandboxes/*';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function startProvider() {
  const requests: { at: number; body: string }[] = [];
  const script: { answers: Answer[]; delayMs: number } = {
    answers: [],
    delayMs: 0,
  };
  const chunk = (delta: object, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id: 'chunk',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'model',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(finishReason
        ? {
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          }
        : {}),
    })}\n\n`;
  const send = async (res: ServerResponse, answer: Answer, id: number) => {
    await sleep(script.delayMs);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (answer === ENDLESS) {
      for (let i = 0; i < 200 && !res.destroyed; i += 1) {
        res.write(chunk({ role: 'assistant', content: `${i} ` }));
        await sleep(25);
      }
      res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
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
      requests.push({
        at: performance.now(),
        body: Buffer.concat(chunks).toString('utf8'),
      });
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
let settings: { type: 'vercel'; networkId: string };
let settingsCount = 0;

/** A process knows no working directory for settings it has not used yet. */
function useNewSettings() {
  settingsCount += 1;
  settings = { ...api.option, networkId: `network-${settingsCount}` };
}

beforeEach(async () => {
  provider = await startProvider();
  api = createFakeVercelApi();
  useNewSettings();
});

function createTestAgent(options: Partial<AgentOptions> = {}) {
  return createAgent({
    model: 'local/model',
    sandbox: settings,
    ...options,
    pi: {
      extensions: [provider.extension, ...(options.pi?.extensions ?? [])],
    },
  });
}

/** Learn the working directory with a first run, then slow the service down. */
async function warmUp(behavior: Partial<VercelApiBehavior> = {}) {
  await createTestAgent().run({ prompt: 'first' });
  Object.assign(api.behavior, behavior);
  api.calls.length = 0;
  provider.requests.length = 0;
}

/** Run and report what the caller and the services saw. */
async function observe(
  agent: ReturnType<typeof createTestAgent>,
  options: TestRunOptions,
) {
  const start = performance.now();
  const outcome = await agent.run(options).then(
    result => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error }),
  );
  return {
    ...outcome,
    ms: performance.now() - start,
    firstRequestMs: (provider.requests[0]?.at ?? Infinity) - start,
  };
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
    const agent = createTestAgent();
    api.behavior.createMs = 1_000;
    const first = await observe(agent, { prompt: 'one' });
    provider.requests.length = 0;
    const second = await observe(agent, { prompt: 'two' });

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    // Nothing knows the working directory before the first sandbox reports it.
    expect(first.firstRequestMs).toBeGreaterThan(950);
    expect(second.firstRequestMs).toBeLessThan(700);
    expect(api.sandboxes.size).toBe(0);
  });

  it('runs tools in the real sandbox, after its setup', async () => {
    await warmUp({ createMs: 400, callMs: 10 });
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
    const [workDir] = /\/vercel\/sandbox\/pi-[0-9a-f-]+/.exec(last) ?? [];
    expect(workDir).toBeDefined();
    expect(last).toContain(`${workDir}\\nseeded`);
    // Creation, work directory, directories of the seeded files, then the
    // file, for which the adapter makes the directory once more.
    const changes = api.calls.filter(call => !call.startsWith('GET'));
    expect(changes.slice(0, 5)).toEqual([
      CREATE,
      'POST /v2/sandboxes/sessions/*/cmd',
      'POST /v2/sandboxes/sessions/*/cmd',
      'POST /v2/sandboxes/sessions/*/cmd',
      'POST /v2/sandboxes/sessions/*/fs/write',
    ]);
    expect(api.calls.at(-1)).toBe(DELETE);
    expect(api.sandboxes.size).toBe(0);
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

  it('resumes a thread with the same request bodies', async () => {
    const agent = createTestAgent();
    await warmUp({ createMs: 100 });
    const bodies: string[][] = [];
    // The virtual sandbox gives the reference: it never starts late.
    for (const sandbox of ['virtual', settings] as const) {
      const thread = createThread();
      provider.requests.length = 0;
      provider.script.answers = [bash('echo one'), 'first', 'second', 'third'];
      await agent.run({ prompt: 'one', thread, sandbox });
      await agent.run({ prompt: 'two', thread, sandbox });
      await agent.run({ prompt: 'three', thread, sandbox });
      bodies.push(
        comparableBodies().map(body =>
          JSON.stringify(
            (
              JSON.parse(body) as { messages: { role: string }[] }
            ).messages.filter(message => message.role !== 'system'),
          ),
        ),
      );
    }

    expect(bodies[1]).toHaveLength(4);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1]?.[3]).toContain('echo one');
    expect(api.sandboxes.size).toBe(0);
  });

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
    };
    const agent = createTestAgent({ pi: { extensions: [look] } });
    const files = [{ path: 'AGENTS.md', text: 'Be brief.' }];
    await agent.run({ prompt: 'one', files });
    const waited = seen.splice(0);
    api.behavior.createMs = 200;
    await agent.run({ prompt: 'two', files });

    expect(waited).toContain('before_agent_start: Be brief.');
    expect(seen).toEqual(waited);
  });

  describe('that fails to start', () => {
    const quota = { status: 400, message: 'quota exceeded' };

    it('ends the turn, and the model never sees the error', async () => {
      await warmUp({ createMs: 300, failCreate: quota });
      provider.script.answers = [bash('echo ok'), 'never asked for'];
      const onError = vi.fn();
      const { error } = await observe(
        createTestAgent({ events: { onError } }),
        { prompt: 'go' },
      );

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect((error as TurnError).cause).toBeInstanceOf(Error);
      expect((error as TurnError).usage?.totalTokens).toBe(10);
      expect(onError.mock.calls).toEqual([[error]]);
      // The price of a failed start: one request that today is not sent.
      expect(provider.requests).toHaveLength(1);
    });

    it('stops an answer that has begun', async () => {
      await warmUp({ createMs: 400, failCreate: quota });
      provider.script.answers = [ENDLESS];
      const texts: string[] = [];
      const { error, ms } = await observe(createTestAgent(), {
        prompt: 'go',
        events: { onText: text => texts.push(text) },
      });

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(/sandbox did not start/);
      expect(texts.length).toBeGreaterThan(0);
      expect(ms).toBeLessThan(3_000);
    });

    it('keeps a finished answer and an accepted submission', async () => {
      await warmUp({ createMs: 800, failCreate: quota });
      const thread = createThread();
      const text = await observe(createTestAgent(), { prompt: 'go', thread });
      expect(text.result?.text).toBe('done');

      provider.script.answers = [
        [{ name: 'submitResult', arguments: { a: 'x' } }],
      ];
      const schema = z.object({ a: z.string() });
      const submitted = await createTestAgent().run({ prompt: 'go', schema });
      expect(submitted.data).toEqual({ a: 'x' });

      // The journal had no sandbox to go through, so the messages are replayed.
      api.behavior.failCreate = undefined;
      provider.requests.length = 0;
      await createTestAgent().run({ prompt: 'and then?', thread });
      expect(provider.requests[0]?.body).toContain('done');
    });

    it('fails when a seeded file cannot be written', async () => {
      await warmUp({
        createMs: 50,
        dropConnection: call => call.endsWith('/fs/write'),
      });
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
      await warmUp({ createMs: 50, dropConnection: call => call === CREATE });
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
        if (when.startsWith('after')) await warmUp();
        Object.assign(api.behavior, {
          createMs: 200,
          failCreate: unauthorized,
        });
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
    const phases: [string, number, Partial<VercelApiBehavior>, Answer][] = [
      ['before the answer', 50, { createMs: 1_500 }, ENDLESS],
      ['during the answer', 400, { createMs: 1_500 }, ENDLESS],
      ['while a tool waits', 600, { createMs: 1_500 }, bash('echo ok')],
      ['during the setup', 500, { createMs: 200, callMs: 200 }, ENDLESS],
      ['after the answer', 700, { createMs: 1_500 }, 'done'],
    ];

    it.each(phases)('ends on time %s', async (when, ms, behavior, answer) => {
      await warmUp(behavior);
      provider.script.answers = [answer];
      const files = Array.from({ length: 10 }, (_, i) => ({
        path: `f${i}.txt`,
        text: 'x',
      }));
      const { error, result, ...observed } = await observe(createTestAgent(), {
        prompt: 'go',
        files,
        timeoutMs: ms,
      });

      if (when === 'after the answer') {
        expect(result?.text).toBe('done');
      } else {
        expect(error).toBeInstanceOf(TurnError);
        expect((error as TurnError).cause).toMatchObject({
          name: 'TimeoutError',
        });
      }
      expect(observed.ms).toBeGreaterThan(ms - 20);
      expect(observed.ms).toBeLessThan(ms + 700);
      // A creation that was still running is cleaned up when it is done.
      await vi.waitFor(
        () => {
          expect(api.calls.at(-1)).toBe(DELETE);
          expect(api.sandboxes.size).toBe(0);
        },
        { timeout: 3_000 },
      );
      expect(api.createdCount()).toBe(2);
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

  describe('with another working directory than before', () => {
    it('starts the run again with the right one', async () => {
      await warmUp({ createMs: 200, cwd: '/home/ubuntu' });
      provider.script.delayMs = 400;
      provider.script.answers = ['never delivered', bash('pwd'), 'done'];
      const onError = vi.fn();
      const agent = createTestAgent({ events: { onError } });
      const { result, error } = await observe(agent, { prompt: 'go' });

      expect(error).toBeUndefined();
      expect(result?.text).toBe('done');
      expect(onError).not.toHaveBeenCalled();
      const [wrong, ...right] = provider.requests.map(({ body }) => body);
      expect(wrong).toContain('/vercel/sandbox/pi-');
      expect(right).toHaveLength(2);
      for (const body of right) {
        expect(body).toContain('/home/ubuntu/pi-');
        expect(body).not.toContain('/vercel/sandbox/pi-');
      }
      expect(api.sandboxes.size).toBe(0);

      provider.requests.length = 0;
      await agent.run({ prompt: 'again' });
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0]?.body).toContain('/home/ubuntu/pi-');
    });

    it('fails a run whose text the caller already has', async () => {
      await warmUp({ createMs: 400, cwd: '/home/ubuntu' });
      provider.script.answers = [ENDLESS];
      const { error } = await observe(createTestAgent(), { prompt: 'go' });

      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).message).toMatch(
        /changed from \/vercel\/sandbox to \/home\/ubuntu/,
      );
      expect(api.sandboxes.size).toBe(0);
    });
  });

  it('still waits when the caller names the session', async () => {
    await warmUp({ createMs: 600 });
    const { error, firstRequestMs } = await observe(createTestAgent(), {
      prompt: 'go',
      sessionId: 'mine',
    });

    expect(error).toBeUndefined();
    expect(firstRequestMs).toBeGreaterThan(550);
  });

  it('starts many sandboxes at once and leaves none', async () => {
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
