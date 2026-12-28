import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
import type { ResolvedAgentConfig } from './create-agent.js';
import type { SandboxOption, SandboxProvider } from './sandbox.js';
import type { AgentOptions, AgentSchema, RunOptions } from './types.js';
import type { Thread } from './thread.js';

/**
 * Exercises the thread continuation lifecycle end-to-end with a mocked harness.
 * A fake in-memory sandbox stands in for the provider session so the journal
 * capture (detach + read + gzip) and resume (inject + resumeFrom) paths run
 * exactly as in production.
 */

/**
 * Pi's first flush writes the session header and the first turn in one go;
 * every later turn appends a line. The head is as large and varied as a real
 * first flush, so appending a turn stays within the capture's re-gzip growth
 * limit and the incremental path is what these tests exercise.
 */
const JOURNAL_HEAD = new TextEncoder().encode(
  journalLines(seededRandom(1), 24, '{"type":"session","version":3}\n'),
);
const JOURNAL_BYTES = new TextEncoder().encode('{"pi":"journal","turn":1}\n');
const JOURNAL_PATH = '/work/.pi-sessions/session.jsonl';

/** The journal the mock harness leaves in the sandbox after `turns` turns. */
function journalAfter(turns: number): Uint8Array {
  let journal: Uint8Array = JOURNAL_HEAD;
  for (let i = 0; i < turns; i += 1) {
    journal = concatBytes(journal, JOURNAL_BYTES);
  }
  return journal;
}

/** Deterministic PRNG (mulberry32) so journal fixtures and the fuzz are stable. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomHex(random: () => number, length: number): string {
  let out = '';
  while (out.length < length) {
    out += Math.floor(random() * 16).toString(16);
  }
  return out;
}

/** `count` JSONL entries with varied payloads, each ~90 bytes, after `head`. */
function journalLines(random: () => number, count: number, head = ''): string {
  let out = head;
  for (let i = 0; i < count; i += 1) {
    out += `{"type":"message","id":"${randomHex(random, 8)}","text":"${randomHex(random, 48)}"}\n`;
  }
  return out;
}

interface StreamPart {
  type: string;
  [key: string]: unknown;
}
type Script = (agent: MockHarnessAgent) => StreamPart[];

interface TestState {
  instances: MockHarnessAgent[];
  scripts: Script[];
}

let state: TestState;

class FakeSandbox {
  readonly files = new Map<string, Uint8Array>();

  run(): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  }
  writeBinaryFile(input: { path: string; content: Uint8Array }): Promise<void> {
    this.files.set(input.path, input.content);
    return Promise.resolve();
  }
  writeTextFile(input: { path: string; content: string }): Promise<void> {
    this.files.set(input.path, new TextEncoder().encode(input.content));
    return Promise.resolve();
  }
  readBinaryFile(input: { path: string }): Promise<Uint8Array | null> {
    return Promise.resolve(this.files.get(input.path) ?? null);
  }
}

class MockSession {
  detachCount = 0;
  destroyCount = 0;
  unfinishedTurn = false;
  constructor(
    readonly sessionId: string,
    private readonly sandbox: FakeSandbox,
  ) {}
  hasUnfinishedTurn(): boolean {
    return this.unfinishedTurn;
  }
  detach(): Promise<unknown> {
    this.detachCount += 1;
    // Simulate Pi flushing its journal into the sandbox on detach: like Pi, a
    // turn appends to whatever journal was re-materialized, and the first
    // turn of a new session writes the head.
    this.sandbox.files.set(
      JOURNAL_PATH,
      concatBytes(
        this.sandbox.files.get(JOURNAL_PATH) ?? JOURNAL_HEAD,
        JOURNAL_BYTES,
      ),
    );
    return Promise.resolve({
      type: 'resume-session',
      harnessId: 'pi',
      specificationVersion: 'harness-v1',
      data: { sessionFileName: 'session.jsonl' },
    });
  }
  destroy(): Promise<void> {
    this.destroyCount += 1;
    return Promise.resolve();
  }
}

class MockHarnessAgent {
  readonly settings: {
    tools: Record<string, { execute(input: unknown): unknown }>;
    sandboxConfig?: {
      onSession?: (opts: {
        session: FakeSandbox;
        sessionWorkDir: string;
        abortSignal?: AbortSignal;
      }) => Promise<void>;
    };
  };
  readonly streamCalls: { prompt: string }[] = [];
  readonly createSessionCalls: { sessionId?: string; resumeFrom?: unknown }[] =
    [];
  readonly sandbox = new FakeSandbox();
  session: MockSession | undefined;

  constructor(settings: MockHarnessAgent['settings']) {
    this.settings = settings;
    state.instances.push(this);
  }

  async createSession(options?: {
    sessionId?: string;
    resumeFrom?: unknown;
  }): Promise<MockSession> {
    this.createSessionCalls.push(options ?? {});
    await this.settings.sandboxConfig?.onSession?.({
      session: this.sandbox,
      sessionWorkDir: '/work',
    });
    this.session = new MockSession(options?.sessionId ?? 'sess', this.sandbox);
    return this.session;
  }

  stream(input: {
    prompt: string;
  }): Promise<{ stream: AsyncIterable<StreamPart> }> {
    this.streamCalls.push({ prompt: input.prompt });
    const script = state.scripts.shift();
    const parts = script ? script(this) : [];
    return Promise.resolve({ stream: toAsyncIterable(parts) });
  }

  submit(value: unknown): void {
    this.settings.tools['submitResult']?.execute(value);
  }
}

function installMocks(): void {
  vi.doMock('@ai-sdk/harness/agent', () => ({
    HarnessAgent: MockHarnessAgent,
  }));
  vi.doMock('@local/harness-pi-raw', () => ({
    HARNESS_ID: 'pi',
    PI_SILENT_TURN_ABORT_REASON: Symbol.for('runcell.pi.silent-turn-abort'),
    createPi: (settings: unknown) => ({ settings }),
    getPiSessionUsageTotals: () => undefined,
    getUnfinishedPiTurn: () => undefined,
    loadPiCodingAgent: () => import('@earendil-works/pi-coding-agent'),
  }));
  vi.doMock('@earendil-works/pi-coding-agent', () => ({
    getAgentDir: () => '/agent-dir',
  }));
  // '@ai-sdk/sandbox-just-bash' is intentionally left real.
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state = { instances: [], scripts: [] };
});

const schema = z.object({ ok: z.boolean() });

const config: ResolvedAgentConfig = {
  model: 'anthropic/test',
  systemPrompt: undefined,
  credentials: { mode: 'env' },
  toolNames: [],
  sandbox: { type: 'virtual' },
  maxRepairs: 1,
  extensions: [],
  thinkingLevel: undefined,
  transport: undefined,
  httpIdleTimeoutMs: undefined,
};

function makeInput(
  prompt: string,
  runOptions: Partial<RunOptions<AgentSchema>>,
) {
  const agentOptions: AgentOptions = { model: 'anthropic/test' };
  return {
    agentOptions,
    config,
    runOptions: { prompt, schema, ...runOptions },
  };
}

function okScript(text: string): Script {
  return agent => {
    agent.submit({ ok: true });
    return [{ type: 'text-delta', text }];
  };
}

function concatBytes(
  head: Uint8Array | undefined,
  tail: Uint8Array,
): Uint8Array {
  return new Uint8Array(Buffer.concat([head ?? new Uint8Array(), tail]));
}

function gunzipBase64(data: string | undefined): Buffer {
  return gunzipSync(Buffer.from(data ?? '', 'base64'));
}

/** Whether the compressed bytes of `next` begin with those of `previous`. */
function extendsGz(
  next: string | undefined,
  previous: string | undefined,
): boolean {
  const prev = Buffer.from(previous ?? '', 'base64');
  return Buffer.from(next ?? '', 'base64')
    .subarray(0, prev.length)
    .equals(prev);
}

describe('thread continuation lifecycle', () => {
  it('captures a compressed journal on success and detaches (not destroys)', async () => {
    installMocks();
    const { defaultRuntime, readPiContinuation } = await import('./runtime.js');
    const { createThread, getThreadInternals } = await import('./thread.js');

    const thread: Thread = createThread({ id: 'chat' });
    state.scripts = [okScript('one')];

    await defaultRuntime.run(makeInput('first', { thread }));

    const first = state.instances[0];
    expect(first?.session?.detachCount).toBe(1);
    expect(first?.session?.destroyCount).toBe(0);

    const continuation = readPiContinuation(
      getThreadInternals(thread)?.continuation,
    );
    expect(continuation?.engine).toBe('pi');
    // The stored journal round-trips back to the original bytes.
    expect(
      gunzipSync(Buffer.from(continuation?.journalGz ?? '', 'base64')),
    ).toEqual(Buffer.from(journalAfter(1)));
  });

  it('resumes from the thread journal in a fresh sandbox on the next run', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread, getThreadInternals } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    let journalAtSecondTurn: Uint8Array | undefined;
    state.scripts = [
      okScript('one'),
      agent => {
        journalAtSecondTurn = agent.sandbox.files.get(JOURNAL_PATH);
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'two' }];
      },
    ];

    await defaultRuntime.run(makeInput('first', { thread }));
    const continuation = getThreadInternals(thread)?.continuation;

    await defaultRuntime.run(makeInput('second', { thread }));
    const [first, second] = state.instances;

    // The second run resumes rather than replaying neutral context.
    expect(second?.createSessionCalls[0]?.resumeFrom).toEqual(
      continuation?.resume,
    );
    // Copies of a thread can run at once, so no run reuses a session id.
    expect(second?.createSessionCalls[0]?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second?.createSessionCalls[0]?.sessionId).not.toBe(
      first?.createSessionCalls[0]?.sessionId,
    );
    expect(second?.streamCalls[0]?.prompt).toBe('second');

    // The journal was re-materialized into the fresh sandbox before Pi started.
    expect(journalAtSecondTurn).toEqual(journalAfter(1));
  });

  it('appends a gzip member per turn instead of re-gzipping the whole journal', async () => {
    installMocks();
    const { defaultRuntime, readPiContinuation } = await import('./runtime.js');
    const { createThread, getThreadInternals } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    state.scripts = [okScript('one'), okScript('two'), okScript('three')];

    await defaultRuntime.run(makeInput('first', { thread }));
    const first = readPiContinuation(getThreadInternals(thread)?.continuation);
    await defaultRuntime.run(makeInput('second', { thread }));
    const second = readPiContinuation(getThreadInternals(thread)?.continuation);
    await defaultRuntime.run(makeInput('third', { thread }));
    const third = readPiContinuation(getThreadInternals(thread)?.continuation);

    expect(first?.journalBytes).toBe(journalAfter(1).length);
    expect(second?.journalBytes).toBe(journalAfter(2).length);
    expect(third?.journalBytes).toBe(journalAfter(3).length);
    // Each capture keeps the previous compressed bytes verbatim and appends a
    // member for the new turn; the whole multi-member stream still decodes
    // to the journal with a plain gunzip, as an older runtime would read it.
    expect(extendsGz(second?.journalGz, first?.journalGz)).toBe(true);
    expect(extendsGz(third?.journalGz, second?.journalGz)).toBe(true);
    expect(third?.journalMembers).toBe(3);
    expect(third?.journalFullGzBytes).toBe(first?.journalFullGzBytes);
    expect(gunzipBase64(third?.journalGz)).toEqual(
      Buffer.from(journalAfter(3)),
    );
  });

  it('re-engages incremental capture after a toJSON/threadFromJSON round trip', async () => {
    installMocks();
    const { defaultRuntime, readPiContinuation } = await import('./runtime.js');
    const { createThread, threadFromJSON, getThreadInternals } =
      await import('./thread.js');

    const original = createThread({ id: 'chat' });
    state.scripts = [okScript('one'), okScript('two')];
    await defaultRuntime.run(makeInput('first', { thread: original }));
    const saved = JSON.parse(JSON.stringify(original.toJSON())) as ReturnType<
      typeof original.toJSON
    >;
    expect(saved.continuation?.journalBytes).toBe(journalAfter(1).length);
    expect(typeof saved.continuation?.journalPrefixHash).toBe('string');
    expect(saved.continuation?.journalMembers).toBe(1);
    expect(saved.continuation?.journalFullGzBytes).toBe(
      Buffer.from(saved.continuation?.journalGz ?? '', 'base64').length,
    );

    const restored = threadFromJSON(saved);
    await defaultRuntime.run(makeInput('second', { thread: restored }));
    const second = readPiContinuation(
      getThreadInternals(restored)?.continuation,
    );
    expect(extendsGz(second?.journalGz, saved.continuation?.journalGz)).toBe(
      true,
    );
    expect(second?.journalMembers).toBe(2);
    expect(gunzipBase64(second?.journalGz)).toEqual(
      Buffer.from(journalAfter(2)),
    );
  });

  it('resumes an old-format continuation without cache fields and goes incremental on the turn after', async () => {
    installMocks();
    const { defaultRuntime, readPiContinuation } = await import('./runtime.js');
    const { threadFromJSON, getThreadInternals } = await import('./thread.js');

    const thread = threadFromJSON({
      version: 1,
      id: 'chat',
      messages: [],
      continuation: {
        engine: 'pi',
        resume: {
          type: 'resume-session',
          harnessId: 'pi',
          specificationVersion: 'harness-v1',
          sessionId: 'pi-old',
          data: { sessionFileName: 'session.jsonl' },
        },
        journalGz: gzipSync(journalAfter(1)).toString('base64'),
      },
    });
    state.scripts = [okScript('two'), okScript('three')];

    await defaultRuntime.run(makeInput('second', { thread }));

    const agent = state.instances[0];
    expect(agent?.createSessionCalls[0]?.resumeFrom).toBeDefined();
    const second = readPiContinuation(getThreadInternals(thread)?.continuation);
    // No cache to extend: a full gzip, which seeds the cache.
    expect(second?.journalGz).toBe(
      gzipSync(journalAfter(2)).toString('base64'),
    );
    expect(second?.journalBytes).toBe(journalAfter(2).length);
    expect(typeof second?.journalPrefixHash).toBe('string');
    expect(second?.journalMembers).toBe(1);

    await defaultRuntime.run(makeInput('third', { thread }));
    const third = readPiContinuation(getThreadInternals(thread)?.continuation);
    expect(extendsGz(third?.journalGz, second?.journalGz)).toBe(true);
    expect(third?.journalMembers).toBe(2);
    expect(gunzipBase64(third?.journalGz)).toEqual(
      Buffer.from(journalAfter(3)),
    );
  });

  it('replays messages and captures a fresh journal when the saved one is corrupt', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread, threadFromJSON } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    state.scripts = [okScript('one'), okScript('two')];
    await defaultRuntime.run(makeInput('first', { thread }));
    const saved = thread.toJSON();
    if (!saved.continuation) throw new Error('expected a continuation');

    // Damaged compressed bytes in storage; messages and resume are intact.
    const damaged = threadFromJSON({
      ...saved,
      continuation: { ...saved.continuation, journalGz: 'AAAA' },
    });
    await defaultRuntime.run(makeInput('second', { thread: damaged }));

    const second = state.instances[1];
    expect(second?.createSessionCalls[0]?.resumeFrom).toBeUndefined();
    expect(second?.streamCalls[0]?.prompt).toContain('Conversation so far:');
    expect(second?.streamCalls[0]?.prompt).toContain('User: first');
    expect(second?.sandbox.files.has(JOURNAL_PATH)).toBe(true);
    expect(damaged.messages.map(message => message.content)).toEqual([
      'first',
      'one',
      'second',
      'two',
    ]);
    const refreshed = damaged.toJSON().continuation;
    expect(refreshed?.journalGz).not.toBe('AAAA');
    expect(
      gunzipSync(Buffer.from(refreshed?.journalGz ?? '', 'base64')),
    ).toEqual(Buffer.from(journalAfter(1)));
  });

  it.each([
    {
      damage: 'cut exactly between two gzip members',
      damageStream: (stream: Buffer, lastMember: number) =>
        stream.subarray(0, lastMember),
    },
    {
      damage: 'damaged in the first bytes of a later gzip member',
      damageStream: (stream: Buffer, lastMember: number) => {
        const damaged = Buffer.from(stream);
        damaged.fill(0, lastMember, lastMember + 2);
        return damaged;
      },
    },
  ])(
    'replays messages when the saved journal is $damage',
    async ({ damageStream }) => {
      installMocks();
      const { defaultRuntime } = await import('./runtime.js');
      const { createThread, threadFromJSON } = await import('./thread.js');

      const thread = createThread({ id: 'chat' });
      state.scripts = [okScript('one'), okScript('two'), okScript('three')];
      await defaultRuntime.run(makeInput('first', { thread }));
      const lastMember = Buffer.from(
        thread.toJSON().continuation?.journalGz ?? '',
        'base64',
      ).length;
      await defaultRuntime.run(makeInput('second', { thread }));
      const saved = thread.toJSON();
      if (!saved.continuation) throw new Error('expected a continuation');
      expect(saved.continuation.journalMembers).toBe(2);

      const journalGz = damageStream(
        Buffer.from(saved.continuation.journalGz, 'base64'),
        lastMember,
      ).toString('base64');
      // gunzip accepts the damaged stream and returns only the first turn.
      expect(gunzipBase64(journalGz)).toEqual(Buffer.from(journalAfter(1)));

      const damaged = threadFromJSON({
        ...saved,
        continuation: { ...saved.continuation, journalGz },
      });
      await defaultRuntime.run(makeInput('third', { thread: damaged }));

      const third = state.instances[2];
      expect(third?.createSessionCalls[0]?.resumeFrom).toBeUndefined();
      expect(third?.streamCalls[0]?.prompt).toContain('Conversation so far:');
      expect(third?.streamCalls[0]?.prompt).toContain('User: second');
      // The damaged stream is not extended: the capture is a full gzip.
      const refreshed = damaged.toJSON().continuation;
      expect(refreshed?.journalMembers).toBe(1);
      expect(gunzipBase64(refreshed?.journalGz)).toEqual(
        Buffer.from(journalAfter(1)),
      );
    },
  );

  it('appends the interrupted turn to the capture and keeps extending it', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    const controller = new AbortController();
    state.scripts = [
      okScript('one'),
      () => {
        controller.abort(new Error('caller stop'));
        return [];
      },
      okScript('three'),
    ];

    await defaultRuntime.run(makeInput('first', { thread }));
    const first = thread.toJSON().continuation;
    await defaultRuntime
      .run(makeInput('second', { thread, signal: controller.signal }))
      .catch(() => undefined);
    const interrupted = thread.toJSON().continuation;
    await defaultRuntime.run(makeInput('third', { thread }));
    const third = thread.toJSON().continuation;

    expect(extendsGz(interrupted?.journalGz, first?.journalGz)).toBe(true);
    expect(interrupted?.journalMembers).toBe(2);
    expect(gunzipBase64(interrupted?.journalGz)).toEqual(
      Buffer.from(journalAfter(2)),
    );
    expect(extendsGz(third?.journalGz, interrupted?.journalGz)).toBe(true);
    expect(third?.journalMembers).toBe(3);
    expect(gunzipBase64(third?.journalGz)).toEqual(
      Buffer.from(journalAfter(3)),
    );
  });

  it('still fails the run when the journal cannot be written to the sandbox', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    state.scripts = [okScript('one'), okScript('two')];
    await defaultRuntime.run(makeInput('first', { thread }));

    const write = vi
      .spyOn(FakeSandbox.prototype, 'writeBinaryFile')
      .mockRejectedValue(new Error('disk full'));
    try {
      await expect(
        defaultRuntime.run(makeInput('second', { thread })),
      ).rejects.toThrow('disk full');
    } finally {
      write.mockRestore();
    }
  });

  it('keeps a caller-owned sandbox pinned to one workspace across thread resumes', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread } = await import('./thread.js');
    const { createVirtualSandbox, getSandboxInternals } =
      await import('./sandbox-handle.js');

    const thread = createThread({ id: 'chat' });
    const sandbox = await createVirtualSandbox();
    const token = getSandboxInternals(sandbox)?.sessionToken;
    state.scripts = [okScript('one'), okScript('two')];

    try {
      await defaultRuntime.run(makeInput('first', { thread, sandbox }));
      await defaultRuntime.run(makeInput('second', { thread, sandbox }));
    } finally {
      await sandbox.destroy();
    }

    const [first, second] = state.instances;
    expect(first?.createSessionCalls[0]?.sessionId).toBe(token);
    // The resumed run must stay in the handle's pinned workspace, or its file
    // changes land in a directory the caller's handle never sees.
    expect(second?.createSessionCalls[0]?.sessionId).toBe(token);
    expect(second?.createSessionCalls[0]?.resumeFrom).toBeDefined();
  });

  it('clears the continuation and disposes an owned sandbox when journal capture fails', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread, getThreadInternals } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    const owned = fakeOwnedSandbox();
    state.scripts = [
      okScript('one'),
      agent => {
        // The journal read during teardown blows up.
        agent.sandbox.readBinaryFile = () =>
          Promise.reject(new Error('read failed'));
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'two' }];
      },
    ];

    await defaultRuntime.run(makeInput('first', { thread }));
    expect(getThreadInternals(thread)?.continuation).toBeDefined();

    await defaultRuntime.run(
      makeInput('second', { thread, sandbox: owned.option }),
    );

    // No stale continuation survives, and the billed sandbox is still gone.
    expect(getThreadInternals(thread)?.continuation).toBeUndefined();
    expect(owned.destroyCount()).toBe(1);
  });

  it('destroys the session and disposes an owned sandbox when detach fails', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread, getThreadInternals } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    const owned = fakeOwnedSandbox();
    state.scripts = [
      agent => {
        if (agent.session) {
          agent.session.detach = () =>
            Promise.reject(new Error('detach failed'));
        }
        agent.submit({ ok: true });
        return [{ type: 'text-delta', text: 'one' }];
      },
    ];

    await defaultRuntime.run(
      makeInput('first', { thread, sandbox: owned.option }),
    );

    expect(getThreadInternals(thread)?.continuation).toBeUndefined();
    expect(state.instances[0]?.session?.destroyCount).toBe(1);
    expect(owned.destroyCount()).toBe(1);
  });

  it('leaves the thread unchanged when the result data cannot be recorded', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    const uncloneable = z.object({ ok: z.boolean() }).transform(value => ({
      ...value,
      format: () => 'x',
    }));
    state.scripts = [okScript('one'), okScript('two'), okScript('three')];

    await defaultRuntime.run(makeInput('first', { thread }));
    const before = thread.toJSON();

    const failure = await defaultRuntime
      .run(makeInput('second', { thread, schema: uncloneable }))
      .catch((error: unknown) => error);
    expect((failure as Error).message).toContain('structured-cloneable');

    // No orphaned user turn, and the earlier continuation still resumes.
    expect(thread.toJSON()).toEqual(before);
    await defaultRuntime.run(makeInput('third', { thread }));
    const third = state.instances[2];
    expect(third?.createSessionCalls[0]?.resumeFrom).toEqual(
      before.continuation?.resume,
    );
    expect(third?.streamCalls[0]?.prompt).toBe('third');
    expect(thread.messages.map(message => message.content)).toEqual([
      'first',
      'one',
      'third',
      'three',
    ]);
  });

  it('keeps the interrupted conversation when the caller aborts', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread, getThreadInternals } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    const controller = new AbortController();
    const stop = new Error('caller stop');
    state.scripts = [
      okScript('one'),
      () => {
        controller.abort(stop);
        return [];
      },
      okScript('three'),
    ];

    await defaultRuntime.run(makeInput('first', { thread }));
    const before = getThreadInternals(thread)?.continuation;
    const failure = await defaultRuntime
      .run(makeInput('second', { thread, signal: controller.signal }))
      .catch((error: unknown) => error);
    expect((failure as Error).cause).toBe(stop);

    // The interrupted turn is captured from the live session, not replayed
    // from messages, which record only completed turns.
    const second = state.instances[1];
    expect(second?.session?.detachCount).toBe(1);
    expect(second?.session?.destroyCount).toBe(0);
    const after = getThreadInternals(thread)?.continuation;
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    expect(thread.messages.map(message => message.content)).toEqual([
      'first',
      'one',
    ]);

    await defaultRuntime.run(makeInput('third', { thread }));
    const third = state.instances[2];
    expect(third?.createSessionCalls[0]?.resumeFrom).toEqual(after?.resume);
    expect(third?.streamCalls[0]?.prompt).toBe('third');
  });

  it('destroys the session and keeps the previous continuation when the capture of an interrupted turn fails', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    const controller = new AbortController();
    state.scripts = [
      okScript('one'),
      agent => {
        agent.sandbox.readBinaryFile = () =>
          Promise.reject(new Error('read failed'));
        controller.abort(new Error('caller stop'));
        return [];
      },
      okScript('three'),
    ];

    await defaultRuntime.run(makeInput('first', { thread }));
    const before = thread.toJSON();
    await defaultRuntime
      .run(makeInput('second', { thread, signal: controller.signal }))
      .catch(() => undefined);

    // The thread still matches the previous journal, which the aborted run
    // never outdated, so it resumes from there instead of replaying text.
    const second = state.instances[1];
    expect(second?.session?.detachCount).toBe(1);
    expect(second?.session?.destroyCount).toBe(1);
    expect(thread.toJSON()).toEqual(before);

    await defaultRuntime.run(makeInput('third', { thread }));
    const third = state.instances[2];
    expect(third?.createSessionCalls[0]?.resumeFrom).toEqual(
      before.continuation?.resume,
    );
    expect(third?.streamCalls[0]?.prompt).toBe('third');
  });

  it('destroys a turn that is still running when the caller aborts instead of freezing it', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    const controller = new AbortController();
    state.scripts = [
      okScript('one'),
      agent => {
        // The stream loop ends before Pi's abort settles the turn.
        if (agent.session) agent.session.unfinishedTurn = true;
        controller.abort(new Error('caller stop'));
        return [];
      },
      okScript('three'),
    ];

    await defaultRuntime.run(makeInput('first', { thread }));
    const before = thread.toJSON();
    await defaultRuntime
      .run(makeInput('second', { thread, signal: controller.signal }))
      .catch(() => undefined);

    const second = state.instances[1];
    expect(second?.session?.detachCount).toBe(0);
    expect(second?.session?.destroyCount).toBe(1);
    expect(thread.toJSON()).toEqual(before);

    await defaultRuntime.run(makeInput('third', { thread }));
    expect(state.instances[2]?.createSessionCalls[0]?.resumeFrom).toEqual(
      before.continuation?.resume,
    );
  });

  it('stops waiting for the journal of an interrupted turn when the sandbox does not answer', async () => {
    installMocks();
    vi.useFakeTimers();
    try {
      const { defaultRuntime } = await import('./runtime.js');
      const { createThread } = await import('./thread.js');

      const thread = createThread({ id: 'chat' });
      const controller = new AbortController();
      const stop = new Error('caller stop');
      state.scripts = [
        okScript('one'),
        agent => {
          agent.sandbox.readBinaryFile = () => new Promise(() => undefined);
          controller.abort(stop);
          return [];
        },
      ];

      await defaultRuntime.run(makeInput('first', { thread }));
      const before = thread.toJSON();
      const interrupted = defaultRuntime
        .run(makeInput('second', { thread, signal: controller.signal }))
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(((await interrupted) as Error).cause).toBe(stop);
      expect(state.instances[1]?.session?.destroyCount).toBe(1);
      expect(thread.toJSON()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroys the session of an interrupted turn whose detach does not finish', async () => {
    installMocks();
    vi.useFakeTimers();
    try {
      const { defaultRuntime } = await import('./runtime.js');
      const { createThread } = await import('./thread.js');

      const thread = createThread({ id: 'chat' });
      const controller = new AbortController();
      const stop = new Error('caller stop');
      state.scripts = [
        okScript('one'),
        agent => {
          // The journal write inside detach hangs, so detach never settles.
          if (agent.session) {
            agent.session.detach = () => new Promise(() => undefined);
          }
          controller.abort(stop);
          return [];
        },
      ];

      await defaultRuntime.run(makeInput('first', { thread }));
      const before = thread.toJSON();
      const interrupted = defaultRuntime
        .run(makeInput('second', { thread, signal: controller.signal }))
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(((await interrupted) as Error).cause).toBe(stop);
      expect(state.instances[1]?.session?.destroyCount).toBe(1);
      expect(thread.toJSON()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroys the session and stores nothing without a thread', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    state.scripts = [okScript('one')];

    await defaultRuntime.run(makeInput('first', {}));
    const first = state.instances[0];
    expect(first?.session?.destroyCount).toBe(1);
    expect(first?.session?.detachCount).toBe(0);
  });
});

describe('readPiContinuation', () => {
  it('parses a valid Pi continuation', async () => {
    installMocks();
    const { readPiContinuation } = await import('./runtime.js');
    const resume = { type: 'resume-session', data: { sessionFileName: 'x' } };
    expect(
      readPiContinuation({ engine: 'pi', resume, journalGz: 'AAAA' }),
    ).toEqual({ engine: 'pi', resume, journalGz: 'AAAA' });
  });

  it('carries the incremental-capture cache only when every field is valid', async () => {
    installMocks();
    const { readPiContinuation } = await import('./runtime.js');
    const resume = { type: 'resume-session', data: { sessionFileName: 'x' } };
    const cache = {
      journalBytes: 12,
      journalPrefixHash: 'abc',
      journalMembers: 2,
      journalFullGzBytes: 30,
    };
    expect(
      readPiContinuation({ engine: 'pi', resume, journalGz: 'AAAA', ...cache }),
    ).toEqual({ engine: 'pi', resume, journalGz: 'AAAA', ...cache });
    const invalid: Partial<typeof cache>[] = [
      { journalBytes: -1 },
      { journalBytes: 1.5 },
      { journalMembers: 0 },
      { journalFullGzBytes: Number.NaN },
      { journalPrefixHash: undefined },
      { journalMembers: undefined },
      { journalFullGzBytes: undefined },
    ];
    for (const override of invalid) {
      expect(
        readPiContinuation({
          engine: 'pi',
          resume,
          journalGz: 'AAAA',
          ...cache,
          ...override,
        }),
      ).toEqual({ engine: 'pi', resume, journalGz: 'AAAA' });
    }
  });

  it('rejects a resume state that froze an unfinished turn', async () => {
    installMocks();
    const { readPiContinuation } = await import('./runtime.js');
    const resume = {
      type: 'resume-session',
      data: { sessionFileName: 'x' },
      continueFrom: { type: 'continue-turn', data: { sessionFileName: 'x' } },
    };
    expect(
      readPiContinuation({ engine: 'pi', resume, journalGz: 'AAAA' }),
    ).toBeUndefined();
  });

  it('rejects absent or malformed continuations', async () => {
    installMocks();
    const { readPiContinuation } = await import('./runtime.js');
    expect(readPiContinuation(undefined)).toBeUndefined();
    expect(
      readPiContinuation({ engine: 'other', resume: {}, journalGz: 'x' }),
    ).toBeUndefined();
  });
});

describe('captureJournal', () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const turn = (n: number) => encode(`{"turn":${n}}\n`);
  /** A journal with `count` varied entries after the session header. */
  const journal = (count: number, seed = 1) =>
    encode(
      journalLines(
        seededRandom(seed),
        count,
        '{"type":"session","version":2}\n',
      ),
    );
  const base64Length = (gz: string) => Buffer.from(gz, 'base64').length;

  it('gzips only the appended tail and the stream gunzips to the full journal', async () => {
    installMocks();
    const { captureJournal } = await import('./runtime.js');
    const start = journal(16);
    const one = captureJournal(start, undefined);
    const oneTwo = concatBytes(start, turn(2));
    const two = captureJournal(oneTwo, one);
    const oneTwoThree = concatBytes(oneTwo, turn(3));
    const three = captureJournal(oneTwoThree, two);

    expect(one.journalMembers).toBe(1);
    expect(one.journalFullGzBytes).toBe(base64Length(one.journalGz));
    expect(extendsGz(two.journalGz, one.journalGz)).toBe(true);
    expect(extendsGz(three.journalGz, two.journalGz)).toBe(true);
    expect(three.journalBytes).toBe(oneTwoThree.length);
    expect(three.journalMembers).toBe(3);
    expect(three.journalFullGzBytes).toBe(one.journalFullGzBytes);
    expect(gunzipBase64(three.journalGz)).toEqual(Buffer.from(oneTwoThree));
    // The appended member is exactly the gzip of the new bytes.
    expect(
      Buffer.from(three.journalGz, 'base64').subarray(
        base64Length(two.journalGz),
      ),
    ).toEqual(gzipSync(turn(3)));
  });

  it('keeps the previous capture verbatim when the journal did not grow', async () => {
    installMocks();
    const { captureJournal } = await import('./runtime.js');
    const one = captureJournal(journal(4), undefined);
    expect(captureJournal(journal(4), one)).toEqual(one);
  });

  it('falls back to a full gzip when the journal was rewritten or truncated', async () => {
    installMocks();
    const { captureJournal } = await import('./runtime.js');
    const start = journal(16);
    const two = captureJournal(concatBytes(start, turn(2)), undefined);

    const rewritten = concatBytes(journal(16, 2), turn(2));
    const afterRewrite = captureJournal(rewritten, two);
    expect(afterRewrite.journalGz).toBe(gzipSync(rewritten).toString('base64'));
    expect(afterRewrite.journalBytes).toBe(rewritten.length);
    expect(gunzipBase64(afterRewrite.journalGz)).toEqual(
      Buffer.from(rewritten),
    );

    const truncated = start;
    const afterTruncate = captureJournal(truncated, two);
    expect(afterTruncate).toEqual(captureJournal(truncated, undefined));
    expect(gunzipBase64(afterTruncate.journalGz)).toEqual(
      Buffer.from(truncated),
    );
  });

  it('detects same-length rewrites of the header line and of the tail', async () => {
    installMocks();
    const { captureJournal } = await import('./runtime.js');
    const start = journal(16);
    const one = captureJournal(start, undefined);

    // A Pi version migration rewrites the file with a new header version.
    const migrated = concatBytes(
      encode(
        new TextDecoder().decode(start).replace('"version":2', '"version":3'),
      ),
      turn(2),
    );
    expect(migrated.length).toBe(start.length + turn(2).length);
    const afterMigration = captureJournal(migrated, one);
    expect(afterMigration.journalGz).toBe(
      gzipSync(migrated).toString('base64'),
    );

    // A truncate-then-append that lands on the same length changes the tail.
    const replacedTail = concatBytes(
      encode(
        new TextDecoder().decode(start).replace(/.{8}"}\n$/, '00000000"}\n'),
      ),
      turn(2),
    );
    expect(replacedTail.length).toBe(migrated.length);
    const afterReplacedTail = captureJournal(replacedTail, one);
    expect(afterReplacedTail.journalGz).toBe(
      gzipSync(replacedTail).toString('base64'),
    );
  });

  it('does a full gzip for a continuation without cache fields', async () => {
    installMocks();
    const { captureJournal } = await import('./runtime.js');
    const start = journal(16);
    const bytes = concatBytes(start, turn(2));
    const captured = captureJournal(bytes, {
      journalGz: gzipSync(start).toString('base64'),
    });
    expect(captured.journalGz).toBe(gzipSync(bytes).toString('base64'));
    expect(captured.journalBytes).toBe(bytes.length);
    expect(captured.journalMembers).toBe(1);
  });

  it('re-gzips the whole journal once the stream outgrows the last full gzip', async () => {
    installMocks();
    const { captureJournal, JOURNAL_REGZIP_GROWTH } =
      await import('./runtime.js');
    const start = journal(4);
    const one = captureJournal(start, undefined);
    // A turn as large as the whole journal so far cannot stay a member.
    const bytes = concatBytes(start, journal(8, 2));
    const grown = captureJournal(bytes, one);
    expect(
      base64Length(one.journalGz) + gzipSync(journal(8, 2)).length,
    ).toBeGreaterThan(one.journalFullGzBytes * JOURNAL_REGZIP_GROWTH);
    expect(grown.journalGz).toBe(gzipSync(bytes).toString('base64'));
    expect(grown.journalMembers).toBe(1);
    expect(grown.journalFullGzBytes).toBe(base64Length(grown.journalGz));
    expect(grown.journalFullGzBytes).toBeGreaterThan(one.journalFullGzBytes);
  });

  it('re-gzips the whole journal once the stream holds the maximum members', async () => {
    installMocks();
    const { captureJournal, JOURNAL_MAX_MEMBERS } =
      await import('./runtime.js');
    // A big journal with tiny appends: the growth limit never triggers.
    let bytes: Uint8Array = journal(256);
    let captured = captureJournal(bytes, undefined);
    const full = captured.journalFullGzBytes;
    for (let i = 2; i <= JOURNAL_MAX_MEMBERS; i += 1) {
      bytes = concatBytes(bytes, turn(i));
      captured = captureJournal(bytes, captured);
      expect(captured.journalMembers).toBe(i);
      expect(captured.journalFullGzBytes).toBe(full);
    }
    bytes = concatBytes(bytes, turn(JOURNAL_MAX_MEMBERS + 1));
    captured = captureJournal(bytes, captured);
    expect(captured.journalMembers).toBe(1);
    expect(captured.journalGz).toBe(gzipSync(bytes).toString('base64'));
    expect(gunzipBase64(captured.journalGz)).toEqual(Buffer.from(bytes));
  });

  it('fuzz: decodes to the journal across random append/rewrite/truncate sequences', async () => {
    installMocks();
    const { captureJournal, JOURNAL_MAX_MEMBERS, JOURNAL_REGZIP_GROWTH } =
      await import('./runtime.js');
    for (const seed of [11, 22, 33, 44]) {
      const random = seededRandom(seed);
      let text = journalLines(random, 1, '{"type":"session","version":1}\n');
      let previous = captureJournal(encode(text), undefined);
      let incremental = 0;
      let regzipsOnAppend = 0;
      for (let step = 0; step < 150; step += 1) {
        const op = random();
        let appended = false;
        if (op < 0.6) {
          // Pi appends one or more entries per turn.
          text += journalLines(random, 1 + Math.floor(random() * 3));
          appended = true;
        } else if (op < 0.7) {
          // The turn produced no entry.
        } else if (op < 0.8) {
          // Pi migrates the file on open: header rewritten, then appends.
          text =
            text.replace(/"version":\d/, `"version":${1 + (step % 9)}`) +
            journalLines(random, 1);
        } else if (op < 0.9) {
          // A sandbox restored from an older snapshot: truncated, then appended.
          text =
            text.slice(0, Math.floor(random() * text.length)) +
            journalLines(random, 1);
        } else {
          // The journal path now holds another session (fork / new session).
          text = journalLines(
            seededRandom(step),
            1 + Math.floor(random() * 20),
            '{"type":"session","version":3}\n',
          );
        }
        const bytes = encode(text);
        const captured = captureJournal(bytes, previous);
        const gz = Buffer.from(captured.journalGz, 'base64');
        expect(gunzipSync(gz)).toEqual(Buffer.from(bytes));
        expect(captured.journalBytes).toBe(bytes.length);
        expect(captured.journalMembers).toBeLessThanOrEqual(
          JOURNAL_MAX_MEMBERS,
        );
        expect(gz.length).toBeLessThanOrEqual(
          captured.journalFullGzBytes * JOURNAL_REGZIP_GROWTH,
        );
        if (extendsGz(captured.journalGz, previous.journalGz)) {
          incremental += 1;
        } else if (appended) {
          regzipsOnAppend += 1;
        }
        previous = captured;
      }
      // Both the incremental path and the cap's full re-gzip were exercised.
      expect(incremental).toBeGreaterThan(20);
      expect(regzipsOnAppend).toBeGreaterThan(0);
    }
  });
});

/**
 * A per-run custom sandbox whose network session counts disposals, so tests
 * can assert an owned sandbox is destroyed during teardown.
 */
function fakeOwnedSandbox(): {
  option: SandboxOption;
  destroyCount: () => number;
} {
  let destroyed = 0;
  const session = {
    destroy: () => {
      destroyed += 1;
      return Promise.resolve();
    },
  };
  const option: SandboxOption = {
    type: 'custom',
    provider: {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'fake-network',
      createSession: () => Promise.resolve(session),
    } as unknown as SandboxProvider,
  };
  return { option, destroyCount: () => destroyed };
}

function toAsyncIterable(
  parts: readonly StreamPart[],
): AsyncIterable<StreamPart> {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        next(): Promise<IteratorResult<StreamPart>> {
          const value = parts[index];
          index += 1;
          return Promise.resolve(
            value === undefined
              ? { done: true, value: undefined }
              : { done: false, value },
          );
        },
      };
    },
  };
}
