import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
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

const JOURNAL_BYTES = new TextEncoder().encode('{"pi":"journal","turn":1}\n');
const JOURNAL_PATH = '/work/.pi-sessions/session.jsonl';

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
    // Simulate Pi flushing its journal into the sandbox on detach. The resume
    // state's session id lives in Pi's own namespace, distinct from the
    // harness session id it was created with.
    this.sandbox.files.set(JOURNAL_PATH, JOURNAL_BYTES);
    return Promise.resolve({
      type: 'resume-session',
      harnessId: 'pi',
      specificationVersion: 'harness-v1',
      sessionId: `pi-${this.sessionId}`,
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
    ).toEqual(Buffer.from(JOURNAL_BYTES));
  });

  it('resumes from the thread journal in a fresh sandbox on the next run', async () => {
    installMocks();
    const { defaultRuntime } = await import('./runtime.js');
    const { createThread, getThreadInternals } = await import('./thread.js');

    const thread = createThread({ id: 'chat' });
    state.scripts = [okScript('one'), okScript('two')];

    await defaultRuntime.run(makeInput('first', { thread }));
    const continuation = getThreadInternals(thread)?.continuation;

    await defaultRuntime.run(makeInput('second', { thread }));
    const [first, second] = state.instances;

    // The second run resumes rather than replaying neutral context.
    expect(second?.createSessionCalls[0]?.resumeFrom).toEqual(
      continuation?.resume,
    );
    expect(second?.createSessionCalls[0]?.sessionId).toBe(
      `pi-${first?.createSessionCalls[0]?.sessionId ?? ''}`,
    );
    expect(second?.streamCalls[0]?.prompt).toBe('second');

    // The journal was re-materialized into the fresh sandbox before Pi started.
    expect(second?.sandbox.files.get(JOURNAL_PATH)).toEqual(JOURNAL_BYTES);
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
    ).toEqual(Buffer.from(JOURNAL_BYTES));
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
    // The resumed run must stay in the handle's pinned workspace instead of
    // following the continuation's Pi-internal session id — otherwise its file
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
