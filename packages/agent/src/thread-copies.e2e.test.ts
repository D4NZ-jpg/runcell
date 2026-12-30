/**
 * Copies of one thread that run at the same time in one workspace. Real Pi
 * sessions and sandboxes, a real provider client and a local HTTP server that
 * records what each request sent to the model.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgent } from './create-agent.js';
import { TurnError } from './errors.js';
import {
  createSandbox,
  createVirtualSandbox,
  type Sandbox,
} from './sandbox-handle.js';
import { createSandboxProvider, type SandboxOption } from './sandbox.js';
import { localProvider, startChatServer } from './thread-copies.fixture.js';
import { createThread, threadFromJSON, type Thread } from './thread.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const server = await startChatServer();
  cleanups.push(server.close);
  const agent = createAgent({
    model: 'local/model',
    pi: { extensions: [localProvider(server.port)] },
  });
  return { server, agent };
}

async function virtualHandle(): Promise<Sandbox> {
  const sandbox = await createVirtualSandbox();
  cleanups.push(() => sandbox.destroy());
  return sandbox;
}

/** Awaited before each journal read and each `rm` command of a sandbox. */
interface JournalDelays {
  read?: (() => Promise<unknown>) | undefined;
  remove?: (() => Promise<unknown>) | undefined;
}

/** A virtual sandbox behind a custom provider that can be slow. */
async function slowHandle(delays: JournalDelays): Promise<Sandbox> {
  const virtual = createSandboxProvider({ type: 'virtual' });
  const slow = <T extends object>(session: T): T =>
    new Proxy(session, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          Reflect.apply(value, target, args) as unknown;
        if (key === 'restricted') return () => slow(call() as object);
        if (key !== 'run' && key !== 'readBinaryFile') return call;
        return async (input: { command?: string; path?: string }) => {
          if (input.command?.startsWith('rm ')) await delays.remove?.();
          if (input.path?.includes('.pi-sessions/')) await delays.read?.();
          return call(input);
        };
      },
    });
  const sandbox = await createSandbox({
    type: 'custom',
    provider: {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'slow',
      createSession: async options =>
        slow(await virtual.createSession(options)),
    },
  });
  cleanups.push(() => sandbox.destroy());
  return sandbox;
}

const realSetTimeout = setTimeout;

/** Wait in real time, so that fake timers stand still. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000 && !condition(); i += 1) {
    await new Promise(resolve => realSetTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
}

async function hostRootDir(): Promise<string> {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-copies-'));
  cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
  return rootDir;
}

function hostSandbox(rootDir: string): SandboxOption {
  return { type: 'host', rootDir, isolation: 'external' };
}

/** The user and assistant texts in the journal a thread stores. */
function storedTurns(thread: Thread): string[] {
  const continuation = thread.toJSON().continuation;
  if (!continuation) return [];
  return gunzipSync(Buffer.from(continuation.journalGz, 'base64'))
    .toString('utf8')
    .trim()
    .split('\n')
    .map(
      line =>
        JSON.parse(line) as {
          type: string;
          message?: { role: string; content: string | { text?: string }[] };
        },
    )
    .flatMap(({ type, message }) =>
      type === 'message' &&
      (message?.role === 'user' || message?.role === 'assistant')
        ? [
            typeof message.content === 'string'
              ? message.content
              : message.content.map(part => part.text ?? '').join(''),
          ]
        : [],
    );
}

async function journalFiles(sandbox: Sandbox): Promise<string[]> {
  const { stdout } = await sandbox.exec(
    'find . -path "*.pi-sessions/*" -type f',
  );
  return stdout.split('\n').filter(Boolean);
}

const turn = (prompt: string) => [prompt, `re:${prompt}`];

describe('copies of one thread at the same time', { timeout: 60_000 }, () => {
  /** Two overlapping rounds, then a round one after the other. */
  async function expectSeparateHistories(
    { server, agent }: Awaited<ReturnType<typeof setup>>,
    [a, b]: [Thread, Thread],
    sandbox: Sandbox | SandboxOption,
    common: string[],
  ) {
    const history = { a: [...common], b: [...common] };
    for (const round of [1, 2, 3]) {
      server.requests.length = 0;
      const runs = [
        () => agent.run({ prompt: `a${round}`, thread: a, sandbox }),
        () => agent.run({ prompt: `b${round}`, thread: b, sandbox }),
      ];
      if (round < 3) {
        server.holdUntil(2);
        await Promise.all(runs.map(run => run()));
      } else {
        for (const run of runs) await run();
      }
      expect(server.requests).toHaveLength(2);
      expect(server.requests).toContainEqual([...history.a, `a${round}`]);
      expect(server.requests).toContainEqual([...history.b, `b${round}`]);
      history.a.push(...turn(`a${round}`));
      history.b.push(...turn(`b${round}`));
      expect(storedTurns(a)).toEqual(history.a);
      expect(storedTurns(b)).toEqual(history.b);
      expect(a.messages.map(entry => entry.content)).toEqual(history.a);
      expect(b.messages.map(entry => entry.content)).toEqual(history.b);
    }
  }

  it('keeps clone() copies apart on one sandbox handle', async () => {
    const context = await setup();
    const sandbox = await virtualHandle();
    const thread = createThread();
    await context.agent.run({ prompt: 'root', thread, sandbox });

    await expectSeparateHistories(
      context,
      [thread, thread.clone()],
      sandbox,
      turn('root'),
    );
  });

  it('keeps threadFromJSON() copies apart on one sandbox handle', async () => {
    const context = await setup();
    const sandbox = await virtualHandle();
    const thread = createThread();
    await context.agent.run({ prompt: 'root', thread, sandbox });
    const stored = JSON.stringify(thread);
    const load = () => threadFromJSON(JSON.parse(stored) as never);

    await expectSeparateHistories(
      context,
      [load(), load()],
      sandbox,
      turn('root'),
    );
  });

  it('keeps copies apart in one host rootDir without a handle', async () => {
    const context = await setup();
    const sandbox = hostSandbox(await hostRootDir());
    const thread = createThread();
    await context.agent.run({ prompt: 'root', thread, sandbox });

    await expectSeparateHistories(
      context,
      [thread, thread.clone()],
      sandbox,
      turn('root'),
    );
  });

  it('keeps two new threads with one id apart when they start in the same millisecond', async () => {
    const context = await setup();
    const sandbox = await virtualHandle();
    vi.useFakeTimers({ toFake: ['Date'] });

    await expectSeparateHistories(
      context,
      [createThread({ id: 'chat' }), createThread({ id: 'chat' })],
      sandbox,
      [],
    );
  });

  it('keeps copies apart when two processes use one host rootDir', async () => {
    const { server, agent } = await setup();
    const rootDir = await hostRootDir();
    const thread = createThread();
    await agent.run({ prompt: 'root', thread, sandbox: hostSandbox(rootDir) });

    server.requests.length = 0;
    server.holdUntil(2);
    const run = (prompt: string) =>
      runInOtherProcess({
        port: server.port,
        rootDir,
        thread: JSON.stringify(thread),
        prompt,
      });
    const [a, b] = await Promise.all([run('a1'), run('b1')]);
    expect(server.requests).toContainEqual([...turn('root'), 'a1']);
    expect(server.requests).toContainEqual([...turn('root'), 'b1']);

    server.requests.length = 0;
    const sandbox = hostSandbox(rootDir);
    await agent.run({ prompt: 'a2', thread: a, sandbox });
    await agent.run({ prompt: 'b2', thread: b, sandbox });
    expect(server.requests).toEqual([
      [...turn('root'), ...turn('a1'), 'a2'],
      [...turn('root'), ...turn('b1'), 'b2'],
    ]);
  });

  it('keeps the other copy intact when one of two is aborted', async () => {
    const { server, agent } = await setup();
    const sandbox = await virtualHandle();
    const a = createThread();
    await agent.run({ prompt: 'root', thread: a, sandbox });
    const b = a.clone();

    const controller = new AbortController();
    server.requests.length = 0;
    server.holdUntil(3);
    const stopped = agent
      .run({ prompt: 'a1', thread: a, sandbox, signal: controller.signal })
      .catch((error: unknown) => error);
    const other = agent.run({ prompt: 'b1', thread: b, sandbox });
    // Slow on a busy machine: both runs start a session first.
    await vi.waitFor(() => {
      expect(server.requests).toHaveLength(2);
    }, 20_000);
    controller.abort(new Error('caller stop'));
    expect(await stopped).toBeInstanceOf(TurnError);
    server.release();
    await other;

    server.requests.length = 0;
    await agent.run({ prompt: 'a2', thread: a, sandbox });
    await agent.run({ prompt: 'b2', thread: b, sandbox });
    // The interrupted prompt stays in the conversation, without an answer.
    expect(server.requests).toEqual([
      [...turn('root'), 'a1', 'a2'],
      [...turn('root'), ...turn('b1'), 'b2'],
    ]);
  });
});

describe('one thread in two runs at the same time', { timeout: 60_000 }, () => {
  it('completes both runs and records both turns', async () => {
    const { server, agent } = await setup();
    const sandbox = await virtualHandle();
    const thread = createThread();
    await agent.run({ prompt: 'root', thread, sandbox });

    server.holdUntil(2);
    await Promise.all(
      ['x', 'y'].map(prompt => agent.run({ prompt, thread, sandbox })),
    );

    expect(thread.messages).toHaveLength(6);
    expect(thread.messages.map(entry => entry.content)).toEqual(
      expect.arrayContaining([...turn('x'), ...turn('y')]),
    );
    const next = await agent.run({ prompt: 'next', thread, sandbox });
    expect(next.text).toBe('re:next');
  });
});

describe('thread journals in a shared workspace', { timeout: 60_000 }, () => {
  it('leaves no journal in a sandbox handle, however the run ends', async () => {
    const { server, agent } = await setup();
    const sandbox = await virtualHandle();
    const thread = createThread();

    await agent.run({ prompt: 'one', thread, sandbox });
    expect(await journalFiles(sandbox)).toEqual([]);
    await agent.run({ prompt: 'two', thread, sandbox });
    expect(await journalFiles(sandbox)).toEqual([]);

    await expect(
      agent.run({ prompt: 'fail', thread, sandbox }),
    ).rejects.toBeInstanceOf(TurnError);
    expect(await journalFiles(sandbox)).toEqual([]);

    const controller = new AbortController();
    server.requests.length = 0;
    server.holdUntil(2);
    const stopped = agent
      .run({ prompt: 'three', thread, sandbox, signal: controller.signal })
      .catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(server.requests).toHaveLength(1);
    });
    controller.abort(new Error('caller stop'));
    expect(await stopped).toBeInstanceOf(TurnError);
    server.release();
    expect(await journalFiles(sandbox)).toEqual([]);
  });

  it('leaves no journal in a host rootDir', async () => {
    const { agent } = await setup();
    const rootDir = await hostRootDir();
    const thread = createThread();

    for (const prompt of ['one', 'two']) {
      await agent.run({ prompt, thread, sandbox: hostSandbox(rootDir) });
      const files = await readdir(rootDir, { recursive: true });
      expect(files.filter(file => file.endsWith('.jsonl'))).toEqual([]);
    }
  });

  it("does not show a running copy's journal to the tools of another", async () => {
    const { server, agent } = await setup();
    const sandbox = await virtualHandle();
    const thread = createThread();
    await agent.run({ prompt: 'secret-root', thread, sandbox });
    const other = createThread();
    await agent.run({ prompt: 'hello', thread: other, sandbox });

    server.requests.length = 0;
    server.holdUntil(2);
    const running = agent.run({ prompt: 'secret-next', thread, sandbox });
    await vi.waitFor(() => {
      expect(server.requests).toHaveLength(1);
    });
    const outputs: unknown[] = [];
    const looking = agent.run({
      prompt: 'tool:cat .pi-sessions/* ; echo searched',
      thread: other,
      sandbox,
      events: { onToolResult: result => outputs.push(result) },
    });
    await Promise.all([running, looking]);

    expect(JSON.stringify(outputs)).toContain('searched');
    expect(JSON.stringify(outputs)).not.toContain('secret');
  });
});

describe('a sandbox that does not finish removing a journal', () => {
  const never = () => new Promise<never>(() => undefined);

  it('keeps the turn of an aborted run', { timeout: 60_000 }, async () => {
    const { server, agent } = await setup();
    const delays: JournalDelays = {};
    const sandbox = await slowHandle(delays);
    const thread = createThread();
    await agent.run({ prompt: 'root', thread, sandbox });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    server.requests.length = 0;
    server.holdUntil(2);
    const stopped = agent
      .run({ prompt: 'a1', thread, sandbox, signal: controller.signal })
      .catch((error: unknown) => error);
    await until(() => server.requests.length === 1);

    let removing = false;
    delays.read = () => vi.advanceTimersByTimeAsync(6_000);
    delays.remove = () => {
      removing = true;
      return never();
    };
    controller.abort(new Error('caller stop'));
    await until(() => removing);
    // The run stops waiting for the removal after 5 seconds.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await stopped).toBeInstanceOf(TurnError);
    server.release();

    delays.read = undefined;
    delays.remove = undefined;
    server.requests.length = 0;
    await agent.run({ prompt: 'a2', thread, sandbox });
    expect(server.requests).toEqual([[...turn('root'), 'a1', 'a2']]);
  });

  it('does not hold back the turn, and ends the run after 5 seconds per removal', async () => {
    const { server, agent } = await setup();
    const delays: JournalDelays = {};
    const sandbox = await slowHandle(delays);
    const thread = createThread();
    await agent.run({ prompt: 'root', thread, sandbox });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let removals = 0;
    delays.remove = () => {
      removals += 1;
      return never();
    };
    server.requests.length = 0;
    const run = agent.run({ prompt: 'a1', thread, sandbox });
    await until(() => server.requests.length === 1);
    expect(removals).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await until(() => removals === 2);
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await run).text).toBe('re:a1');
    expect(storedTurns(thread)).toEqual([...turn('root'), ...turn('a1')]);
  }, 60_000);
});

describe('the session an extension sees', { timeout: 60_000 }, () => {
  it('keeps its id between the turns of a thread, but not its file', async () => {
    const server = await startChatServer();
    cleanups.push(server.close);
    const seen: { id: string; file: string | undefined }[] = [];
    const agent = createAgent({
      model: 'local/model',
      pi: {
        extensions: [
          localProvider(server.port),
          pi => {
            pi.on('agent_start', (_event, { sessionManager }) => {
              seen.push({
                id: sessionManager.getSessionId(),
                file: sessionManager.getSessionFile(),
              });
            });
          },
        ],
      },
    });
    const sandbox = await virtualHandle();
    const thread = createThread();
    for (const prompt of ['one', 'two', 'three']) {
      await agent.run({ prompt, thread, sandbox });
    }

    expect(seen).toHaveLength(3);
    expect(new Set(seen.map(({ id }) => id)).size).toBe(1);
    expect(new Set(seen.map(({ file }) => file)).size).toBe(3);
  });
});

/** Run one turn of a stored thread in a new Node process. */
async function runInOtherProcess(input: {
  port: number;
  rootDir: string;
  thread: string;
  prompt: string;
}): Promise<Thread> {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./thread-copies.fixture.ts', import.meta.url)),
      JSON.stringify(input),
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  const exitCode = await new Promise(resolve => child.on('close', resolve));
  expect(exitCode).toBe(0);
  return threadFromJSON(
    JSON.parse(Buffer.concat(chunks).toString('utf8')) as never,
  );
}
