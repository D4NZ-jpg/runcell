/**
 * Threads on `sandbox: { type: 'vercel' }`, through the real Pi agent loop,
 * `@ai-sdk/sandbox-vercel` and `@vercel/sandbox`. Only the Vercel HTTP API and
 * the model are fake: the API is a loopback server that keeps one in-memory
 * filesystem per sandbox name.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { z } from 'zod';
import { createAgent } from './create-agent.js';
import { createSandbox } from './sandbox-handle.js';
import { createSandboxProvider, type SandboxProvider } from './sandbox.js';
import { shellQuote } from './shell.js';
import { createThread } from './thread.js';
import type { RunOptionsBase } from './types.js';

const SANDBOX_CWD = '/vercel/sandbox';
const SANDBOX_NAME_PREFIX = 'ai-sdk-harness-session-';

type SandboxSession = Awaited<ReturnType<SandboxProvider['createSession']>>;

interface FakeSandbox {
  name: string;
  sessionId: string;
  files: SandboxSession;
  /** Finished commands, by their index in the command id. */
  commands: FinishedCommand[];
}

interface FinishedCommand {
  started: object;
  logs: object[];
  finished: object;
}

/** Regular files of a tar archive, with ustar prefixes and pax paths. */
function readTar(tar: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let paxPath: string | undefined;
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const field = (start: number, end: number) =>
      tar
        .toString('utf8', at + start, at + end)
        .replace(/\0.*$/s, '')
        .trim();
    const size = parseInt(field(124, 136), 8);
    const type = field(156, 157);
    const body = tar.subarray(at + 512, at + 512 + size);
    const prefix = field(345, 500);
    if (type === 'x') {
      paxPath = /\d+ path=(.*)\n/.exec(body.toString('utf8'))?.[1];
    } else {
      const name = field(0, 100);
      if (type === '0' || type === '') {
        files.set(paxPath ?? (prefix ? `${prefix}/${name}` : name), body);
      }
      paxPath = undefined;
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

class FakeVercelApi {
  /** Create, get and delete requests, as `METHOD id`. */
  readonly lifecycle: string[] = [];
  /** Every `Authorization` header that a request carried. */
  readonly authorizations = new Set<string | undefined>();
  readonly live = new Map<string, FakeSandbox>();
  /** Names in use, also while their sandbox is still being created. */
  private readonly names = new Set<string>();
  /** Runs before each lifecycle request; a returned status is the answer. */
  intercept: ((method: string) => Promise<number | undefined>) | undefined;
  /** The status for a name in use, see `nameConflict`. */
  nameConflictStatus = 409;
  private readonly bySessionId = new Map<string, FakeSandbox>();
  private readonly server: Server;

  constructor() {
    this.server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        this.authorizations.add(request.headers.authorization);
        const { pathname } = new URL(request.url ?? '/', 'http://fake');
        const reply = await this.answer(
          request.method ?? 'GET',
          pathname,
          Buffer.concat(chunks),
          String(request.headers['x-cwd'] ?? '/'),
        ).catch((error: unknown) => ({
          status: 400,
          body: { error: { code: 'fake_api', message: String(error) } },
        }));
        const { status = 200, body } = reply;
        response.statusCode = status;
        if (Buffer.isBuffer(body)) {
          response.setHeader('content-type', 'application/octet-stream');
          response.end(body);
        } else if (Array.isArray(body)) {
          response.setHeader('content-type', 'application/x-ndjson');
          response.end(body.map(line => `${JSON.stringify(line)}\n`).join(''));
        } else {
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(body));
        }
      })();
    });
  }

  async start(): Promise<string> {
    await new Promise<void>(resolve => {
      this.server.listen(0, '127.0.0.1', resolve);
    });
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }

  async add(name: string): Promise<FakeSandbox> {
    this.names.add(name);
    const files = await createSandboxProvider({
      type: 'virtual',
    }).createSession();
    await files.run({ command: `mkdir -p ${SANDBOX_CWD}` });
    const sandbox: FakeSandbox = {
      name,
      sessionId: `sess${this.bySessionId.size}`,
      files,
      commands: [],
    };
    this.live.set(name, sandbox);
    this.bySessionId.set(sandbox.sessionId, sandbox);
    return sandbox;
  }

  private async answer(
    method: string,
    route: string,
    payload: Buffer,
    cwd: string,
  ): Promise<{ status?: number; body: unknown }> {
    const json = () => JSON.parse(payload.toString()) as unknown;
    if (method === 'POST' && /^\/v\d\/sandboxes$/.test(route)) {
      const { name } = json() as { name: string };
      this.lifecycle.push(`POST ${name.replace(SANDBOX_NAME_PREFIX, '')}`);
      await this.intercept?.(method);
      if (this.names.has(name)) {
        return nameConflict(this.nameConflictStatus, name);
      }
      return { body: describeSandbox(await this.add(name)) };
    }
    const sessionId = /\/(sess\d+)/.exec(route)?.[1];
    const name = /^\/v\d\/sandboxes\/([^/]+)$/.exec(route)?.[1];
    if (name) {
      this.lifecycle.push(`${method} ${name.replace(SANDBOX_NAME_PREFIX, '')}`);
      const status = await this.intercept?.(method);
      if (status !== undefined) return fakeError(status);
    }
    const sandbox = sessionId
      ? this.bySessionId.get(sessionId)
      : this.live.get(name ?? '');
    if (!sandbox) {
      return {
        status: 404,
        body: { error: { code: 'not_found', message: 'Sandbox not found' } },
      };
    }
    // The SDK reads a detached command and its logs with separate requests.
    const [, commandIndex, logs] =
      /\/cmd\/cmd(\d+)(\/logs)?$/.exec(route) ?? [];
    const command = sandbox.commands[Number(commandIndex)];
    if (command) {
      return { body: logs ? command.logs : command.finished };
    }
    if (method === 'DELETE') {
      this.live.delete(sandbox.name);
      this.names.delete(sandbox.name);
    } else if (route.endsWith('/cmd')) {
      return { body: await runCommand(sandbox, json() as CommandRequest) };
    } else if (route.endsWith('/fs/write')) {
      for (const [path, content] of readTar(gunzipSync(payload))) {
        await sandbox.files.writeBinaryFile({
          path: `${cwd.replace(/\/$/, '')}/${path}`,
          content: new Uint8Array(content),
        });
      }
      return { body: {} };
    } else if (route.endsWith('/fs/read')) {
      const { path } = json() as { path: string };
      const bytes = await sandbox.files.readBinaryFile({ path });
      return bytes
        ? { body: Buffer.from(bytes) }
        : {
            status: 404,
            body: { error: { code: 'not_found', message: 'File not found' } },
          };
    }
    return { body: describeSandbox(sandbox) };
  }
}

function fakeError(status: number) {
  return {
    status,
    body: { error: { code: 'fake_api', message: `Fake error ${status}` } },
  };
}

/**
 * The answer for a name in use, in the form that `isSandboxNameConflictError`
 * of `@ai-sdk/sandbox-vercel` expects: status 400 or 409 with such a message.
 */
function nameConflict(status: number, name: string) {
  const message = `Sandbox with name "${name}" already exists`;
  return { status, body: { error: { code: 'name_conflict', message } } };
}

function describeSandbox({ name, sessionId }: FakeSandbox) {
  const times = { createdAt: Date.now(), updatedAt: Date.now() };
  return {
    sandbox: {
      name,
      persistent: false,
      currentSessionId: sessionId,
      status: 'running',
      ...times,
    },
    session: {
      id: sessionId,
      memory: 1,
      vcpus: 1,
      region: 'iad1',
      timeout: 1_000_000,
      status: 'running',
      requestedAt: 1,
      startedAt: 1,
      cwd: SANDBOX_CWD,
      ...times,
    },
    routes: [],
  };
}

interface CommandRequest {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  wait?: boolean;
}

async function runCommand(
  { files, sessionId, commands }: FakeSandbox,
  { command, args, cwd = SANDBOX_CWD, env, wait }: CommandRequest,
) {
  const result = await files.run({
    command:
      command === 'bash' && args[0] === '-c'
        ? (args[1] ?? '')
        : [command, ...args].map(shellQuote).join(' '),
    workingDirectory: cwd,
    ...(env ? { env } : {}),
  });
  const command_ = {
    id: `cmd${commands.length}`,
    name: command,
    args,
    cwd,
    sessionId,
    exitCode: null,
    startedAt: 1,
  };
  const entry: FinishedCommand = {
    started: { command: command_ },
    logs: [
      { stream: 'stdout', data: result.stdout },
      { stream: 'stderr', data: result.stderr },
    ],
    finished: { command: { ...command_, exitCode: result.exitCode } },
  };
  commands.push(entry);
  return wait ? [entry.started, ...entry.logs, entry.finished] : entry.started;
}

type Reply =
  | { text: string }
  | { tool: string; arguments: Record<string, unknown> }
  | { error: string };

interface ModelRequest {
  /** Text of every user and assistant message, oldest first. */
  history: string[];
  prompt: string;
  /** Text of the tool result this request answers, if it follows one. */
  toolResult: string | undefined;
}

/** Register `fake/model`, recording each request and answering with `script`. */
function fakeProvider(
  requests: ModelRequest[],
  script: (request: ModelRequest) => Reply,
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
      streamSimple: (_model, context) => {
        const messages = (
          context.messages as { role: string; content: unknown }[]
        ).map(({ role, content }) => ({
          role,
          text:
            typeof content === 'string'
              ? content
              : (content as { text?: string }[])
                  .map(part => part.text ?? '')
                  .join(''),
        }));
        const latest = messages.at(-1);
        const request: ModelRequest = {
          history: messages
            .filter(m => m.role !== 'toolResult' && m.text !== '')
            .map(m => m.text),
          prompt: messages.filter(m => m.role === 'user').at(-1)?.text ?? '',
          toolResult: latest?.role === 'toolResult' ? latest.text : undefined,
        };
        requests.push(request);
        const reply = script(request);
        const reason =
          'error' in reply ? 'error' : 'tool' in reply ? 'toolUse' : 'stop';
        const message = {
          role: 'assistant',
          content:
            'text' in reply
              ? [{ type: 'text', text: reply.text }]
              : 'tool' in reply
                ? [
                    {
                      type: 'toolCall',
                      id: `call-${requests.length}`,
                      name: reply.tool,
                      arguments: reply.arguments,
                    },
                  ]
                : [],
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
          stopReason: reason,
          ...('error' in reply ? { errorMessage: reply.error } : {}),
          timestamp: Date.now(),
        };
        const stream = createAssistantMessageEventStream();
        const push = (event: unknown) => {
          stream.push(event as never);
        };
        if ('text' in reply) {
          push({ type: 'start', partial: message });
          push({
            type: 'text_delta',
            contentIndex: 0,
            delta: reply.text,
            partial: message,
          });
        }
        push(
          reason === 'error'
            ? { type: 'error', reason, error: message }
            : { type: 'done', reason, message },
        );
        return stream;
      },
    });
  };
}

const VERCEL_SANDBOX = {
  type: 'vercel',
  token: 'fake-token',
  teamId: 'team',
  projectId: 'project',
} as const;
/** Creates a sandbox for every run, also when its model calls no tool. */
const EAGER_SANDBOX = { ...VERCEL_SANDBOX, eagerStart: true } as const;

/** Settings whose working directory this process does not know yet. */
const newSettings = () => ({
  ...VERCEL_SANDBOX,
  runtime: 'node24',
  networkId: randomUUID(),
});

const echo = ({ prompt }: ModelRequest): Reply => ({ text: `re: ${prompt}` });

/** Run a prompt `$ command` in the sandbox and answer with its output. */
const shell = (request: ModelRequest): Reply =>
  request.toolResult !== undefined
    ? { text: request.toolResult }
    : request.prompt.startsWith('$ ')
      ? { tool: 'bash', arguments: { command: request.prompt.slice(2) } }
      : echo(request);

describe('threads on Vercel sandboxes', { timeout: 30_000 }, () => {
  let api: FakeVercelApi;

  beforeEach(async () => {
    api = new FakeVercelApi();
    vi.stubEnv('VERCEL_SANDBOX_API_URL', await api.start());
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await api.stop();
  });

  function setup(
    script: (request: ModelRequest) => Reply,
    options: Partial<Parameters<typeof createAgent>[0]> = {},
  ) {
    const requests: ModelRequest[] = [];
    const agent = createAgent({
      model: 'fake/model',
      sandbox: VERCEL_SANDBOX,
      pi: { extensions: [fakeProvider(requests, script)] },
      ...options,
    });
    return { agent, requests };
  }

  it('creates a new sandbox for each turn and keeps the conversation', async () => {
    const { agent, requests } = setup(echo, { sandbox: EAGER_SANDBOX });
    const thread = createThread();
    const ids: string[] = [];
    for (const prompt of ['one', 'two', 'three']) {
      ids.push((await agent.run({ prompt, thread })).sessionId);
    }
    expect(requests.at(-1)?.history).toEqual([
      'one',
      're: one',
      'two',
      're: two',
      'three',
    ]);
    expect(new Set(ids).size).toBe(3);
    expect(api.lifecycle).toEqual(
      ids.flatMap(id => [`POST ${id}`, `DELETE ${id}`]),
    );
    expect(api.live.size).toBe(0);
  });

  it('starts each turn without the files of the turn before', async () => {
    const { agent } = setup(shell);
    const thread = createThread();
    await agent.run({ prompt: '$ echo kept > note.txt', thread });
    const { text } = await agent.run({
      prompt: '$ cat note.txt || echo gone',
      thread,
    });
    expect(text).toContain('gone');
    expect(text).not.toContain('kept');
  });

  it("resumes the sandbox that the caller's sessionId names, then deletes it", async () => {
    const { agent, requests } = setup(shell);
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    const { files } = await api.add(`${SANDBOX_NAME_PREFIX}mine`);
    await files.run({ command: `echo from-caller > ${SANDBOX_CWD}/note.txt` });
    api.lifecycle.length = 0;

    const { text, sessionId } = await agent.run({
      prompt: `$ cat ${SANDBOX_CWD}/note.txt`,
      thread,
      sessionId: 'mine',
    });
    expect(text).toContain('from-caller');
    expect(sessionId).toBe('mine');
    expect(api.lifecycle).toEqual(['GET mine', 'DELETE mine']);
    expect(api.live.size).toBe(0);
    expect(requests.at(-1)?.history.slice(0, 2)).toEqual(['one', 're: one']);
  });

  it('creates the sandbox again when each turn uses the same sessionId', async () => {
    const { agent, requests } = setup(shell);
    const thread = createThread();
    const sessionId = 'mine';
    await agent.run({ prompt: 'one', thread, sessionId });
    await agent.run({ prompt: '$ echo kept > note.txt', thread, sessionId });
    const result = await agent.run({
      prompt: '$ cat note.txt || echo gone',
      thread,
      sessionId,
    });
    expect(result.text).toContain('gone');
    expect(result.sessionId).toBe('mine');
    expect(requests.at(-1)?.history.slice(0, 3)).toEqual([
      'one',
      're: one',
      '$ echo kept > note.txt',
    ]);
    expect(api.lifecycle).toEqual([
      'POST mine',
      'DELETE mine',
      'GET mine',
      'POST mine',
      'DELETE mine',
      'GET mine',
      'POST mine',
      'DELETE mine',
    ]);
    expect(api.live.size).toBe(0);
  });

  it.each([
    [403, 'authentication failed'],
    [409, '409'],
    [410, '410'],
  ])(
    'fails without a new sandbox when the lookup answers %i',
    async (status, message) => {
      const { agent } = setup(echo);
      const thread = createThread();
      await agent.run({ prompt: 'one', thread });
      api.lifecycle.length = 0;
      api.intercept = method =>
        Promise.resolve(method === 'GET' ? status : undefined);
      await expect(
        agent.run({ prompt: 'two', thread, sessionId: 'mine' }),
      ).rejects.toThrow(message);
      expect(api.lifecycle).toEqual(['GET mine']);
    },
  );

  it('looks up and creates the sandbox at a custom endpoint', async () => {
    const custom = new FakeVercelApi();
    onTestFinished(() => custom.stop());
    const { agent } = setup(echo, {
      sandbox: {
        ...VERCEL_SANDBOX,
        baseUrl: await custom.start(),
        getAuthHeaders: () => ({ authorization: 'Custom key' }),
      },
    });
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    await custom.add(`${SANDBOX_NAME_PREFIX}mine`);
    custom.lifecycle.length = 0;

    await agent.run({ prompt: 'two', thread, sessionId: 'mine' });
    expect(custom.lifecycle).toEqual(['GET mine', 'DELETE mine']);
    await agent.run({ prompt: 'three', thread, sessionId: 'mine' });
    expect(custom.lifecycle.slice(2)).toEqual([
      'GET mine',
      'POST mine',
      'DELETE mine',
    ]);
    expect([...custom.authorizations]).toEqual(['Custom key']);
    expect(api.lifecycle).toEqual([]);
  });

  it('creates no sandbox when the run is aborted after the lookup', async () => {
    const controller = new AbortController();
    const { agent } = setup(echo, {
      sandbox: {
        ...VERCEL_SANDBOX,
        // Abort when the 404 has arrived, so that the lookup itself completes.
        fetch: async (...request: Parameters<typeof fetch>) => {
          const response = await fetch(...request);
          if (response.status !== 404) return response;
          const body = await response.text();
          controller.abort();
          return new Response(body, response);
        },
      },
    });
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    api.lifecycle.length = 0;
    await expect(
      agent.run({
        prompt: 'two',
        thread,
        sessionId: 'mine',
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted');
    expect(controller.signal.aborted).toBe(true);
    expect(api.lifecycle).toEqual(['GET mine']);
  });

  describe('when a run is cancelled while it waits for its sandbox', () => {
    const reason = new Error('caller cancelled');

    /**
     * Cancel a run when Vercel has the first `method` request, which stays
     * unanswered until `release`. The run ends before that.
     */
    async function cancelDuring(
      method: 'POST' | 'GET',
      agent: ReturnType<typeof createAgent>,
      options: Partial<RunOptionsBase>,
    ) {
      const controller = new AbortController();
      let release!: () => void;
      const held = new Promise<undefined>(resolve => {
        release = () => {
          resolve(undefined);
        };
      });
      api.intercept = received => {
        if (received !== method) return Promise.resolve(undefined);
        api.intercept = undefined;
        controller.abort(reason);
        return held;
      };
      await expect(
        agent.run({ prompt: 'go', signal: controller.signal, ...options }),
      ).rejects.toMatchObject({ name: 'TurnError', cause: reason });
      return release;
    }

    it('ends at once and deletes the sandbox later', async () => {
      const { agent } = setup(echo, { sandbox: newSettings() });
      const release = await cancelDuring('POST', agent, {});
      expect(api.live.size).toBe(0);

      release();
      await vi.waitFor(() => {
        expect(api.lifecycle).toHaveLength(2);
        expect(api.live.size).toBe(0);
      });
      const id = api.lifecycle[0]?.replace('POST ', '');
      expect(api.lifecycle).toEqual([`POST ${id}`, `DELETE ${id}`]);
    });

    it('deletes the sandbox after timeoutMs too', async () => {
      const { agent } = setup(echo, { sandbox: newSettings() });
      let release!: () => void;
      api.intercept = method =>
        method === 'POST'
          ? new Promise(resolve => {
              release = () => {
                resolve(undefined);
              };
            })
          : Promise.resolve(undefined);
      await expect(
        agent.run({ prompt: 'go', timeoutMs: 500 }),
      ).rejects.toMatchObject({
        name: 'TurnError',
        cause: { name: 'TimeoutError' },
      });

      release();
      await vi.waitFor(() => {
        expect(api.lifecycle).toHaveLength(2);
        expect(api.live.size).toBe(0);
      });
    });

    it('leaves a sandbox with a sessionId, which others can use', async () => {
      const { agent } = setup(echo);
      const release = await cancelDuring('POST', agent, { sessionId: 'mine' });

      release();
      await sleep(300);
      expect(api.lifecycle).toEqual(['POST mine']);
    });

    it.each([
      ['its lookup finds', 'GET', true],
      ['its creation collides with', 'POST', false],
    ] as const)(
      'never deletes a sandbox that %s',
      async (_, method, isThread) => {
        const { agent } = setup(echo);
        const thread = createThread();
        if (isThread) await agent.run({ prompt: 'one', thread });
        await api.add(`${SANDBOX_NAME_PREFIX}mine`);
        api.lifecycle.length = 0;
        const release = await cancelDuring(method, agent, {
          sessionId: 'mine',
          ...(isThread ? { thread } : {}),
        });

        release();
        await sleep(300);
        expect(api.lifecycle).toEqual([`${method} mine`]);
        expect(api.live.size).toBe(1);
      },
    );
  });

  it.each([400, 409])(
    'keeps the sandbox of one run when a second run creates the same name and gets %i',
    async status => {
      api.nameConflictStatus = status;
      const { agent } = setup(echo);
      const thread = createThread();
      await agent.run({ prompt: 'one', thread });
      api.lifecycle.length = 0;
      // Hold each request until both runs have sent it, so that neither run sees
      // the sandbox of the other one in its lookup.
      const waiting = new Map<string, (() => void)[]>();
      api.intercept = async method => {
        if (method === 'DELETE') return undefined;
        const held = waiting.get(method) ?? [];
        waiting.set(method, held);
        await new Promise<void>(resolve => {
          held.push(resolve);
          if (held.length === 2) {
            for (const release of held) release();
          }
        });
        return undefined;
      };
      const results = await Promise.allSettled(
        [thread, thread.clone()].map(copy =>
          agent.run({ prompt: 'two', thread: copy, sessionId: 'mine' }),
        ),
      );
      const failed = results.filter(result => result.status === 'rejected');
      expect(failed).toHaveLength(1);
      expect(String(failed[0]?.reason)).toContain(String(status));
      expect(
        results.find(result => result.status === 'fulfilled')?.value.text,
      ).toBe('re: two');
      expect(api.lifecycle).toEqual([
        'GET mine',
        'GET mine',
        'POST mine',
        'POST mine',
        'DELETE mine',
      ]);
      expect(api.live.size).toBe(0);
    },
  );

  it('keeps using one caller-owned sandbox for every turn', async () => {
    const { agent, requests } = setup(shell);
    const thread = createThread();
    const sandbox = await createSandbox(VERCEL_SANDBOX);
    await agent.run({ prompt: '$ echo kept > note.txt', thread, sandbox });
    const { text } = await agent.run({
      prompt: '$ cat note.txt',
      thread,
      sandbox,
    });
    expect(text).toContain('kept');
    expect(requests.at(-1)?.history[0]).toBe('$ echo kept > note.txt');
    expect(api.lifecycle).toHaveLength(1);
    expect(api.live.size).toBe(1);
    await sandbox.destroy();
    expect(api.live.size).toBe(0);
  });

  it('repairs a later turn in the sandbox of that turn', async () => {
    const { agent, requests } = setup(
      request =>
        request.prompt.startsWith('Call submitResult now')
          ? { tool: 'submitResult', arguments: { ok: true } }
          : echo(request),
      { sandbox: EAGER_SANDBOX },
    );
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    api.lifecycle.length = 0;
    const { data, sessionId } = await agent.run({
      prompt: 'two',
      thread,
      schema: z.object({ ok: z.boolean() }),
    });
    expect(data).toEqual({ ok: true });
    expect(requests.at(-1)?.history.slice(0, 4)).toEqual([
      'one',
      're: one',
      'two',
      're: two',
    ]);
    expect(api.lifecycle).toEqual([`POST ${sessionId}`, `DELETE ${sessionId}`]);
  });

  it('creates another sandbox when a later turn falls back to the next credentials', async () => {
    let rejectNext = false;
    const { agent, requests } = setup(
      request => {
        if (!rejectNext) return echo(request);
        rejectNext = false;
        return { error: '401 Unauthorized' };
      },
      {
        sandbox: EAGER_SANDBOX,
        credentials: [
          { type: 'apiKeys', keys: { anthropic: 'first' } },
          { type: 'apiKeys', keys: { anthropic: 'second' } },
        ],
      },
    );
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    api.lifecycle.length = 0;
    rejectNext = true;
    const { text } = await agent.run({ prompt: 'two', thread });
    expect(text).toBe('re: two');
    expect(requests.at(-1)?.history).toEqual(['one', 're: one', 'two']);
    expect(api.lifecycle.map(entry => entry.split(' ')[0])).toEqual([
      'POST',
      'DELETE',
      'POST',
      'DELETE',
    ]);
    expect(api.live.size).toBe(0);
  });

  it('creates the sandbox of a pinned sessionId again for the next credentials', async () => {
    let rejectNext = false;
    const { agent, requests } = setup(
      request => {
        if (!rejectNext) return echo(request);
        rejectNext = false;
        return { error: '401 Unauthorized' };
      },
      {
        credentials: [
          { type: 'apiKeys', keys: { anthropic: 'first' } },
          { type: 'apiKeys', keys: { anthropic: 'second' } },
        ],
      },
    );
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    await api.add(`${SANDBOX_NAME_PREFIX}mine`);
    api.lifecycle.length = 0;
    rejectNext = true;
    const { text } = await agent.run({
      prompt: 'two',
      thread,
      sessionId: 'mine',
    });
    expect(text).toBe('re: two');
    expect(requests.at(-1)?.history).toEqual(['one', 're: one', 'two']);
    expect(api.lifecycle).toEqual([
      'GET mine',
      'DELETE mine',
      'GET mine',
      'POST mine',
      'DELETE mine',
    ]);
    expect(api.live.size).toBe(0);
  });
});
