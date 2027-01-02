/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentSession,
  ResourceLoader,
  Skill,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type {
  HarnessV1NetworkSandboxSession,
  HarnessV1Session,
  HarnessV1ToolSpec,
} from '@ai-sdk/harness';
import {
  createPiSession,
  getPiSessionUsageTotals,
  PI_SILENT_TURN_ABORT_REASON,
  PiExtensionError,
  type PiSessionSettings,
  type CreatePiSessionInput,
} from './pi-session';
import { clearEmptyResourceLoader } from './pi-shared-resource-loader';
import { toolContent } from './tool-content';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';

type DefaultResourceLoaderOptions = ConstructorParameters<
  typeof DefaultResourceLoader
>[0];
type FakePiTool = Pick<ToolDefinition, 'name' | 'execute' | 'description'>;

const fsMock = vi.hoisted(() => ({
  blockRm: undefined as ((target: string) => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      await fsMock.blockRm?.(String(args[0]));
      return actual.rm(...args);
    },
  };
});

const piMock = vi.hoisted(() => {
  return {
    createAgentSession: vi.fn(),
    modelRuntimeCreate: vi.fn(),
    customTools: [] as FakePiTool[],
    models: [] as { id: string; name: string; provider: string }[],
    session: undefined as AgentSession | undefined,
    extensionErrors: [] as { path: string; error: string }[],
    extensions: [] as { tools: Map<string, unknown> }[],
    resourceLoaderOptions: [] as DefaultResourceLoaderOptions[],
    resourceLoaderReloads: 0,
  };
});

vi.mock('@earendil-works/pi-coding-agent', async () => {
  // The tool-output cap is Pi's real truncation contract; keep those helpers
  // genuine so the notice text under test is what the model sees.
  const actual = await vi.importActual<
    typeof import('@earendil-works/pi-coding-agent')
  >('@earendil-works/pi-coding-agent');
  return {
    DEFAULT_MAX_BYTES: actual.DEFAULT_MAX_BYTES,
    DEFAULT_MAX_LINES: actual.DEFAULT_MAX_LINES,
    formatSize: actual.formatSize,
    truncateHead: actual.truncateHead,
    truncateLine: actual.truncateLine,
    truncateTail: actual.truncateTail,
    ModelRuntime: {
      create: piMock.modelRuntimeCreate,
    },
    createAgentSession: piMock.createAgentSession,
    createExtensionRuntime: () => ({ pendingProviderRegistrations: [] }),
    loadProjectContextFiles: () => [],
    DefaultResourceLoader: class {
      constructor(options: DefaultResourceLoaderOptions) {
        piMock.resourceLoaderOptions.push(options);
      }
      getExtensions() {
        return {
          runtime: { pendingProviderRegistrations: [] },
          errors: piMock.extensionErrors,
          extensions: piMock.extensions,
        };
      }
      getAppendSystemPrompt() {
        return ['loaded-append'];
      }
      async reload() {
        piMock.resourceLoaderReloads += 1;
      }
    },
    defineTool: vi.fn(tool => tool),
    SessionManager: {
      create: vi.fn(() => ({
        getSessionFile: () => undefined,
      })),
      open: vi.fn(() => ({
        getSessionFile: () => undefined,
      })),
    },
    SettingsManager: actual.SettingsManager,
  };
});

describe('createPiSession', () => {
  beforeEach(() => {
    fsMock.blockRm = undefined;
    piMock.customTools = [];
    piMock.models = [];
    piMock.session = undefined;
    piMock.extensionErrors = [];
    piMock.extensions = [];
    piMock.resourceLoaderOptions = [];
    piMock.resourceLoaderReloads = 0;
    clearEmptyResourceLoader();
    piMock.createAgentSession.mockReset();
    piMock.modelRuntimeCreate.mockReset();
    piMock.modelRuntimeCreate.mockImplementation(() =>
      Promise.resolve({
        getModels: vi.fn(() => piMock.models),
        registerProvider: vi.fn(),
        setRuntimeApiKey: vi.fn(() => Promise.resolve()),
      }),
    );
    piMock.createAgentSession.mockImplementation(async options => {
      piMock.customTools = options.customTools;
      return { session: piMock.session };
    });
  });

  it('keeps workspace skills under two-dot names', async () => {
    piMock.session = createPiAgentSession();
    const sessionWorkDir = '/sandbox/two-dot-resources';
    const session = await createTestPiSession({
      sessionId: 'two-dot-resources',
      sessionWorkDir,
      // A session that shares the empty loader filters no skills.
      settings: { extensionFactories: [() => {}] },
    });
    try {
      const control = await session.doPromptTurn({
        prompt: 'go',
        tools: [],
        emit: vi.fn(),
      });
      await control.done;
      const skills: Skill[] = [
        `${sessionWorkDir}/..data/SKILL.md`,
        `${sessionWorkDir}/../outside/SKILL.md`,
      ].map(filePath => ({
        name: path.basename(path.dirname(filePath)),
        description: 'test skill',
        filePath,
        baseDir: path.dirname(filePath),
        sourceInfo: {
          path: filePath,
          source: 'test',
          scope: 'project',
          origin: 'top-level',
        },
        disableModelInvocation: false,
      }));
      const filtered = piMock.resourceLoaderOptions.at(-1)?.skillsOverride?.({
        skills,
        diagnostics: [],
      });
      expect(filtered?.skills.map(skill => skill.filePath)).toEqual([
        skills[0].filePath,
      ]);
    } finally {
      await session.doDestroy();
    }
  });

  it('describes grep globs as basename patterns', async () => {
    piMock.session = createPiAgentSession();
    const session = await createTestPiSession({
      sessionId: 'grep-description',
      sessionWorkDir: '/sandbox/grep-description',
    });
    try {
      const control = await session.doPromptTurn({
        prompt: 'go',
        tools: [],
        emit: vi.fn(),
      });
      await control.done;
      expect(
        piMock.customTools.find(tool => tool.name === 'grep')?.description,
      ).toContain('basename');
    } finally {
      await session.doDestroy();
    }
  });
  // Sessions opened through `openPiSession` are destroyed after the test,
  // including when an assertion fails, so no VFS mount or host mirror leaks.
  const openSessions: HarnessV1Session[] = [];
  afterEach(async () => {
    for (const session of openSessions.splice(0)) {
      await session.doDestroy();
    }
  });
  async function openPiSession(
    overrides: Partial<CreatePiSessionInput>,
  ): Promise<HarnessV1Session> {
    const session = await createTestPiSession(overrides);
    openSessions.push(session);
    return session;
  }

  it('uses the explicit provider identity only for fresh journals', async () => {
    piMock.session = createPiAgentSession();
    const session = await createTestPiSession({
      sessionId: 'sandbox-isolation-id',
      settings: { providerSessionId: 'cache-identity' },
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;
    expect(SessionManager.create).toHaveBeenLastCalledWith(
      '/sandbox/work',
      expect.any(String),
      { id: 'cache-identity' },
    );
    expect(session.sessionId).toBe('sandbox-isolation-id');
    await session.doDestroy();
  });

  it('does not replace a resumed journal identity with a new cache identity', async () => {
    piMock.session = createPiAgentSession();
    const sandbox = createSandboxSession();
    vi.mocked(sandbox.readBinaryFile).mockResolvedValue(Buffer.from('{}\n'));
    const session = await createPiSession({
      sessionId: 'resumed-journal-id',
      sandboxSession: sandbox,
      sessionWorkDir: '/sandbox/work',
      settings: { providerSessionId: 'different-cache-identity' },
      isResume: true,
      resumeSessionFileName: 'resumed.jsonl',
    });
    const createCalls = vi.mocked(SessionManager.create).mock.calls.length;
    const control = await session.doPromptTurn({
      prompt: 'next',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;
    expect(SessionManager.open).toHaveBeenLastCalledWith(
      expect.stringContaining('resumed.jsonl'),
      expect.any(String),
      '/sandbox/work',
    );
    expect(vi.mocked(SessionManager.create).mock.calls.length).toBe(
      createCalls,
    );
    await session.doDestroy();
  });

  it('returns no journal name when stop cannot overwrite the sandbox copy', async () => {
    piMock.session = createPiAgentSession();
    vi.mocked(SessionManager.open).mockImplementationOnce(
      file => ({ getSessionFile: () => file }) as never,
    );
    const sandbox = createSandboxSession();
    vi.mocked(sandbox.readBinaryFile).mockResolvedValue(Buffer.from('{}\n'));
    vi.mocked(sandbox.writeBinaryFile).mockRejectedValue(
      new Error('sandbox write failed'),
    );
    const session = await createPiSession({
      sessionId: 'resumed-stale-journal',
      sandboxSession: sandbox,
      sessionWorkDir: '/sandbox/work',
      settings: {},
      isResume: true,
      resumeSessionFileName: 'resumed.jsonl',
    });
    const control = await session.doPromptTurn({
      prompt: 'next',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;

    // The sandbox still holds the journal from before this turn; naming it
    // would hand that stale history to the next run.
    await expect(session.doStop()).resolves.toEqual({
      type: 'resume-session',
      harnessId: 'pi',
      specificationVersion: 'harness-v1',
      data: {},
    });
    expect(sandbox.writeBinaryFile).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/sandbox/work/.pi-sessions/resumed.jsonl',
      }),
    );
  });

  it('gives sessions with one id their own journal directory and removes it with the session', async () => {
    const input = { sessionId: 'session-shared-id' };
    const sessionsDir = path.join(
      tmpdir(),
      'ai-sdk-harness',
      'pi',
      input.sessionId,
      'sessions',
    );
    const first = await createTestPiSession(input);
    const second = await createTestPiSession(input);
    expect(fs.readdirSync(sessionsDir)).toHaveLength(2);

    await first.doDestroy();
    expect(fs.readdirSync(sessionsDir)).toHaveLength(1);
    await second.doDestroy();
    expect(fs.existsSync(sessionsDir)).toBe(false);
  });

  it('releases the host resources when destroy runs while stop waits on the sandbox', async () => {
    // The first subscription is the session's; each turn adds its own.
    const subscribe = vi.fn(() => vi.fn());
    const shutdown = vi.fn(async () => {});
    piMock.session = createPiAgentSession({
      subscribe,
      extensionRunner: {
        hasHandlers: vi.fn((name: string) => name === 'session_shutdown'),
        emit: shutdown,
      },
    });
    vi.mocked(SessionManager.open).mockImplementationOnce(
      file => ({ getSessionFile: () => file }) as never,
    );
    const sandbox = createSandboxSession();
    vi.mocked(sandbox.readBinaryFile).mockResolvedValue(Buffer.from('{}\n'));
    const write = createDeferred<void>();
    vi.mocked(sandbox.writeBinaryFile).mockReturnValue(write.promise);
    const sessionWorkDir = '/sandbox/work-stop-hangs';
    const hostRoot = path.join(
      tmpdir(),
      'ai-sdk-harness',
      'pi',
      'session-stop-hangs',
    );
    const session = await createPiSession({
      sessionId: 'session-stop-hangs',
      sandboxSession: sandbox,
      sessionWorkDir,
      settings: {},
      isResume: true,
      resumeSessionFileName: 'resumed.jsonl',
    });
    const control = await session.doPromptTurn({
      prompt: 'next',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;
    const unsubscribe = subscribe.mock.results[0]!.value;

    const stopped = session.doStop();
    await vi.waitFor(() => {
      expect(sandbox.writeBinaryFile).toHaveBeenCalledTimes(1);
    });
    await session.doDestroy();

    // Stop still waits on the sandbox write; destroy released everything
    // this process holds for the session.
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(piMock.session.dispose).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(hostRoot)).toBe(false);
    fs.mkdirSync(path.join(hostRoot, 'workspace'), { recursive: true });
    expect(fs.existsSync(sessionWorkDir)).toBe(false);
    fs.rmSync(hostRoot, { recursive: true, force: true });

    // The write completing later must not tear the session down again.
    write.resolve();
    await expect(stopped).resolves.toEqual({
      type: 'resume-session',
      harnessId: 'pi',
      specificationVersion: 'harness-v1',
      data: { sessionFileName: 'resumed.jsonl' },
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(piMock.session.dispose).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(hostRoot)).toBe(false);
  });

  it('wires engine telemetry without altering cache warming or the stream function', async () => {
    piMock.modelRuntimeCreate.mockResolvedValue({
      getModels: () => [],
      registerProvider: vi.fn(),
      setRuntimeApiKey: vi.fn(),
      streamSimple: vi.fn(),
      stream: vi.fn(),
      classify: vi.fn(),
      generateImages: vi.fn(),
    });
    const subscribe = vi.fn(() => () => {});
    const streamFunction = vi.fn();
    piMock.session = createPiAgentSession({
      subscribe,
      agent: { streamFunction },
    });
    const onEngineEvent = vi.fn();
    const session = await createTestPiSession({
      sessionId: 'observed-journal-id',
      settings: { onProviderRequest: vi.fn(), onEngineEvent },
    });
    const control = await session.doPromptTurn({
      prompt: 'next',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;
    const listener = subscribe.mock.calls[0]?.[0] as unknown as (
      event: unknown,
    ) => void;
    listener({ type: 'compaction_start', reason: 'threshold' });
    expect(onEngineEvent).toHaveBeenCalledWith({
      type: 'compaction',
      phase: 'start',
      reason: 'threshold',
    });
    const defaultCacheWarming = SettingsManager.inMemory().getCacheWarmingMode();
    expect(defaultCacheWarming).not.toBe('off');
    expect(
      piMock.createAgentSession.mock.calls[0]?.[0].settingsManager.getCacheWarmingMode(),
    ).toBe(defaultCacheWarming);
    expect(piMock.session.agent.streamFunction).toBe(streamFunction);
    await session.doDestroy();
  });

  it('disables model network access for adapter-created runtimes', async () => {
    const session = await createTestPiSession();

    expect(piMock.modelRuntimeCreate).toHaveBeenCalledWith(
      expect.objectContaining({ allowModelNetwork: false }),
    );
    await session.doDestroy();
  });

  it('gates the session model runtime, keeps the agent stream function, and turns cache warming off', async () => {
    const innerStream = vi.fn();
    const runtime = {
      getModels: vi.fn(() => []),
      registerProvider: vi.fn(),
      setRuntimeApiKey: vi.fn(() => Promise.resolve()),
      streamSimple: innerStream,
      stream: innerStream,
      classify: vi.fn(),
      generateImages: vi.fn(),
    };
    piMock.modelRuntimeCreate.mockImplementation(() =>
      Promise.resolve(runtime),
    );
    const streamFunction = vi.fn();
    const agent = { streamFunction };
    piMock.session = createPiAgentSession({ agent });
    let settingsManager: { getCacheWarmingMode(): string } | undefined;
    piMock.createAgentSession.mockImplementation(async options => {
      settingsManager = options.settingsManager;
      return { session: piMock.session };
    });
    const admit = vi.fn(() => Promise.reject(new Error('denied')));
    const session = await createTestPiSession({
      sessionId: 'session-gated',
      settings: { providerRequestGate: { admit } },
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;

    // Pi keys compaction auth on the stream function's identity (#11520).
    expect(agent.streamFunction).toBe(streamFunction);
    expect(runtime.streamSimple).not.toBe(innerStream);
    expect(settingsManager?.getCacheWarmingMode()).toBe('off');
    const result = await (
      runtime.streamSimple as unknown as (...args: unknown[]) => {
        result(): Promise<{ errorMessage?: string }>;
      }
    )({ id: 'm', provider: 'p', api: 'x' }, {}).result();
    expect(result.errorMessage).toBe('Provider request was not admitted.');
    expect(admit).toHaveBeenCalledOnce();
    expect(innerStream).not.toHaveBeenCalled();
    await session.doDestroy();
  });

  it('reuses one loaded resource loader across sessions, each with its own model runtime', async () => {
    piMock.session = createPiAgentSession();
    const settings = {
      appendSystemPromptOverride: (sections: string[]) => [
        ...sections,
        'run prompt',
      ],
    };
    const first = await createTestPiSession({
      sessionId: 'shared-1',
      sessionWorkDir: '/sandbox/pi-shared-1',
      settings,
    });
    const firstTurn = await first.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await firstTurn.done;
    await first.doDestroy();
    const second = await createTestPiSession({
      sessionId: 'shared-2',
      sessionWorkDir: '/sandbox/pi-shared-2',
      settings,
    });
    const secondTurn = await second.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await secondTurn.done;

    expect(piMock.modelRuntimeCreate).toHaveBeenCalledTimes(2);
    // No model files in the adapter's own agent dir.
    expect(piMock.modelRuntimeCreate).toHaveBeenCalledWith(
      expect.objectContaining({ allowModelNetwork: false, modelsPath: null }),
    );
    expect(piMock.resourceLoaderOptions).toHaveLength(1);
    // One reload for the shared loader; per-turn reloads of a config-free
    // workspace are no-ops.
    expect(piMock.resourceLoaderReloads).toBe(1);
    const loaders = piMock.createAgentSession.mock.calls.map(
      ([options]) => options.resourceLoader as ResourceLoader,
    );
    expect(loaders[0]).not.toBe(loaders[1]);
    // Each session applies its own append override on the shared sections
    // and hands Pi its own extension runtime.
    expect(loaders[1]?.getAppendSystemPrompt()).toEqual([
      'loaded-append',
      'run prompt',
    ]);
    expect(loaders[0]?.getExtensions().runtime).not.toBe(
      loaders[1]?.getExtensions().runtime,
    );
    await second.doDestroy();
  });

  it('keeps a private loader for anything that can load Pi resources', async () => {
    piMock.session = createPiAgentSession();
    const variants: {
      settings: PiSessionSettings;
      sharesLoader: boolean;
    }[] = [
      { settings: {}, sharesLoader: true },
      {
        settings: { piCredentials: {} as never },
        sharesLoader: true,
      },
      {
        settings: { agentDir: path.join(tmpdir(), 'pi-session-test-agent') },
        sharesLoader: false,
      },
      {
        settings: { extensionFactories: [() => {}] },
        sharesLoader: false,
      },
    ];
    for (const [index, variant] of variants.entries()) {
      const reloadsBefore = piMock.resourceLoaderReloads;
      const session = await createTestPiSession({
        sessionId: `private-${index}`,
        sessionWorkDir: `/sandbox/pi-private-${index}`,
        settings: variant.settings,
      });
      await session.doDestroy();
      // The first (plain) session loads the shared loader; after that a
      // sharing session reloads nothing of its own.
      expect({
        variant: index,
        reloadedLoader: piMock.resourceLoaderReloads > reloadsBefore,
      }).toEqual({
        variant: index,
        reloadedLoader: index === 0 || !variant.sharesLoader,
      });
    }
    // Only a caller's own agent dir can hold model files.
    expect(
      piMock.modelRuntimeCreate.mock.calls
        .map(([options]) => options.modelsPath)
        .filter(modelsPath => modelsPath !== null),
    ).toEqual([path.join(tmpdir(), 'pi-session-test-agent', 'models.json')]);
  });

  it('switches a session to a private loader once its workspace gains Pi config', async () => {
    piMock.session = createPiAgentSession();
    const sandbox = createSandboxSession();
    const listing = { value: '' };
    vi.mocked(sandbox.run).mockImplementation(async () => ({
      stdout: listing.value,
      stderr: '',
      exitCode: 0,
    }));
    vi.mocked(sandbox.readBinaryFile).mockResolvedValue(
      Buffer.from('# project\n'),
    );
    const session = await createTestPiSession({
      sessionId: 'config-appears',
      sandboxSession: sandbox,
      sessionWorkDir: '/sandbox/pi-config-appears',
    });
    const turn = async () => {
      const control = await session.doPromptTurn({
        prompt: 'go',
        tools: [],
        emit: vi.fn(),
      });
      await control.done;
    };
    await turn();
    const loader = piMock.createAgentSession.mock.calls[0]?.[0]
      .resourceLoader as ResourceLoader;
    expect(piMock.resourceLoaderReloads).toBe(1);
    // A tool wrote AGENTS.md: once it is mirrored, the next reload builds this
    // session's own loader.
    listing.value = 'directories\0files\0AGENTS.md\0';
    await turn();
    await turn();
    expect(piMock.resourceLoaderReloads).toBe(2);
    expect(piMock.resourceLoaderOptions).toHaveLength(2);
    expect(piMock.resourceLoaderOptions[1]).toMatchObject({
      cwd: '/sandbox/pi-config-appears',
    });
    // Pi keeps the loader object it was built with; the swap is behind it.
    expect(piMock.createAgentSession).toHaveBeenCalledOnce();
    expect(piMock.createAgentSession.mock.calls[0]?.[0].resourceLoader).toBe(
      loader,
    );
    await session.doDestroy();

    // A fresh session whose workspace already has config never shares.
    const reloadsBefore = piMock.resourceLoaderReloads;
    const unshared = await createTestPiSession({
      sessionId: 'config-present',
      sandboxSession: sandbox,
      sessionWorkDir: '/sandbox/pi-config-present',
    });
    expect(piMock.resourceLoaderReloads).toBe(reloadsBefore + 1);
    await unshared.doDestroy();
  });

  it('applies the transport and response observer to every runtime request, and the idle timeout and cache warming to the settings, under a gate', async () => {
    const innerStream = vi.fn(
      (_model: unknown, _context: unknown, options?: RuntimeRequestOptions) => {
        options?.onResponse?.({ status: 200, headers: { 'x-quota': '42' } });
        return replyingStream();
      },
    );
    const runtime = {
      getModels: vi.fn(() => []),
      registerProvider: vi.fn(),
      setRuntimeApiKey: vi.fn(() => Promise.resolve()),
      streamSimple: innerStream,
      stream: innerStream,
      classify: vi.fn(),
      generateImages: vi.fn(),
    };
    piMock.modelRuntimeCreate.mockImplementation(() =>
      Promise.resolve(runtime),
    );
    piMock.session = createPiAgentSession({
      agent: { streamFunction: vi.fn() },
    });
    let settingsManager:
      | { getCacheWarmingMode(): string; getHttpIdleTimeoutMs(): number }
      | undefined;
    piMock.createAgentSession.mockImplementation(async options => {
      settingsManager = options.settingsManager;
      return { session: piMock.session };
    });
    const onProviderResponse = vi.fn();
    const session = await createTestPiSession({
      sessionId: 'session-transport',
      settings: {
        providerRequestGate: { admit: vi.fn(() => Promise.resolve(undefined)) },
        transport: 'sse',
        httpIdleTimeoutMs: 120_000,
        onProviderResponse,
      },
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;

    // A compaction request: Pi calls the runtime without transport or onResponse.
    const model = { id: 'm', provider: 'p', api: 'x' };
    await (
      runtime.streamSimple as unknown as (...args: unknown[]) => {
        result(): Promise<unknown>;
      }
    )(model, {}, {}).result();

    expect(innerStream).toHaveBeenCalledOnce();
    expect(innerStream.mock.calls[0]?.[2]?.transport).toBe('sse');
    expect(onProviderResponse).toHaveBeenCalledOnce();
    expect(onProviderResponse).toHaveBeenCalledWith({
      status: 200,
      headers: { 'x-quota': '42' },
    });
    expect(settingsManager?.getHttpIdleTimeoutMs()).toBe(120_000);
    expect(settingsManager?.getCacheWarmingMode()).toBe('off');
    await session.doDestroy();
  });

  it('emits per-turn usage and cost deltas on finish', async () => {
    // First call is the turn-start snapshot, second the turn-end snapshot.
    const statsQueue = [
      {
        tokens: { input: 50, output: 10, cacheRead: 100, cacheWrite: 5 },
        cost: 0.25,
      },
      {
        tokens: { input: 80, output: 25, cacheRead: 160, cacheWrite: 9 },
        cost: 0.75,
      },
    ];
    piMock.session = createPiAgentSession({
      getSessionStats: () =>
        statsQueue.length > 1 ? statsQueue.shift() : statsQueue[0],
    });
    const session = await createTestPiSession({ sessionId: 'session-usage' });
    const emit = vi.fn();
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit,
    });
    await control.done;

    const finish = emit.mock.calls
      .map(([part]) => part as { type: string; [key: string]: unknown })
      .find(part => part.type === 'finish');
    expect(finish?.['totalUsage']).toEqual({
      inputTokens: { total: 94, noCache: 30, cacheRead: 60, cacheWrite: 4 },
      outputTokens: { total: 15, text: undefined, reasoning: undefined },
    });
    expect(finish?.['harnessMetadata']).toEqual({ pi: { costUsd: 0.5 } });
    // The same delta lands on this exact session instance, which hosts read
    // to reconcile run usage when stream metadata is lost downstream.
    expect(getPiSessionUsageTotals(session)).toEqual({
      inputTokens: 30,
      outputTokens: 15,
      cacheReadTokens: 60,
      cacheWriteTokens: 4,
      costUsd: 0.5,
    });
    expect(getPiSessionUsageTotals({})).toBeUndefined();
    await session.doDestroy();
    // The opaque source remains a stable snapshot even after teardown.
    expect(getPiSessionUsageTotals(session)).toEqual({
      inputTokens: 30,
      outputTokens: 15,
      cacheReadTokens: 60,
      cacheWriteTokens: 4,
      costUsd: 0.5,
    });
  });

  it('keeps concurrent same-id session totals and deltas independent', async () => {
    const promptA = createDeferred<void>();
    const promptB = createDeferred<void>();
    let statsA = {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0,
    };
    let statsB = {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0,
    };

    const piSessionA = createPiAgentSession({
      prompt: vi.fn(() => promptA.promise),
      getSessionStats: () => statsA,
    });
    const piSessionB = createPiAgentSession({
      prompt: vi.fn(() => promptB.promise),
      getSessionStats: () => statsB,
    });
    piMock.createAgentSession
      .mockResolvedValueOnce({ session: piSessionA })
      .mockResolvedValueOnce({ session: piSessionB });

    const sessionA = await createTestPiSession({
      sessionId: 'shared-session-id',
      sessionWorkDir: '/sandbox/work-a',
    });
    const sessionB = await createTestPiSession({
      sessionId: 'shared-session-id',
      sessionWorkDir: '/sandbox/work-b',
    });

    const emitA = vi.fn();
    const emitB = vi.fn();
    const controlA = await sessionA.doPromptTurn({
      prompt: 'a',
      tools: [],
      emit: emitA,
    });
    const controlB = await sessionB.doPromptTurn({
      prompt: 'b',
      tools: [],
      emit: emitB,
    });

    statsA = {
      tokens: { input: 11, output: 3, cacheRead: 2, cacheWrite: 1 },
      cost: 0.04,
    };
    statsB = {
      tokens: { input: 101, output: 30, cacheRead: 20, cacheWrite: 10 },
      cost: 0.4,
    };
    // Settle in reverse order so the assertion is independent of completion
    // order as well as the shared public session id.
    promptB.resolve();
    await controlB.done;
    promptA.resolve();
    await controlA.done;

    expect(getPiSessionUsageTotals(sessionA)).toEqual({
      inputTokens: 11,
      outputTokens: 3,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      costUsd: 0.04,
    });
    expect(getPiSessionUsageTotals(sessionB)).toEqual({
      inputTokens: 101,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      costUsd: 0.4,
    });

    await sessionA.doDestroy();
    await sessionB.doDestroy();
  });

  it('silently aborts only after Pi prompt settles and flushes the turn usage', async () => {
    // A structured-result submission aborts the turn with the silent reason;
    // the turn's usage delta must still be reported before the stream closes.
    const statsQueue = [
      {
        tokens: { input: 50, output: 10, cacheRead: 100, cacheWrite: 5 },
        cost: 0.25,
      },
      {
        tokens: { input: 80, output: 25, cacheRead: 160, cacheWrite: 9 },
        cost: 0.75,
      },
    ];
    const prompt = createDeferred<void>();
    const abort = vi.fn(async () => {});
    piMock.session = createPiAgentSession({
      abort,
      prompt: vi.fn(() => prompt.promise),
      getSessionStats: () =>
        statsQueue.length > 1 ? statsQueue.shift() : statsQueue[0],
    });
    const session = await createTestPiSession({
      sessionId: 'session-silent-usage',
    });
    const controller = new AbortController();
    const emit = vi.fn();
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit,
      abortSignal: controller.signal,
    });
    let settled = false;
    const observeSettled = () => {
      settled = true;
    };
    control.done.then(observeSettled, observeSettled);

    controller.abort(PI_SILENT_TURN_ABORT_REASON);
    await vi.waitFor(() => expect(abort).toHaveBeenCalledTimes(1));
    // Let any settlement queued by the abort run before checking.
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);

    prompt.reject(new DOMException('This operation was aborted', 'AbortError'));
    await control.done;

    const parts = emit.mock.calls.map(
      ([part]) => part as { type: string; [key: string]: unknown },
    );
    expect(parts.some(part => part.type === 'error')).toBe(false);
    expect(parts.some(part => part.type === 'finish-step')).toBe(true);
    const finish = parts.find(part => part.type === 'finish');
    expect(finish?.['totalUsage']).toEqual({
      inputTokens: { total: 94, noCache: 30, cacheRead: 60, cacheWrite: 4 },
      outputTokens: { total: 15, text: undefined, reasoning: undefined },
    });
    expect(finish?.['harnessMetadata']).toEqual({ pi: { costUsd: 0.5 } });
    // The aborted turn's delta is also recorded on this session instance.
    expect(getPiSessionUsageTotals(session)).toEqual({
      inputTokens: 30,
      outputTokens: 15,
      cacheReadTokens: 60,
      cacheWriteTokens: 4,
      costUsd: 0.5,
    });
    await session.doDestroy();
  });

  it('surfaces an ordinary caller abort after Pi prompt settles', async () => {
    const prompt = createDeferred<void>();
    const abort = vi.fn(async () => {});
    piMock.session = createPiAgentSession({
      abort,
      prompt: vi.fn(() => prompt.promise),
    });
    const session = await createTestPiSession();
    const controller = new AbortController();
    const emit = vi.fn();
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit,
      abortSignal: controller.signal,
    });

    controller.abort(new Error('caller cancelled'));
    await vi.waitFor(() => expect(abort).toHaveBeenCalledTimes(1));
    prompt.reject(new DOMException('This operation was aborted', 'AbortError'));
    await control.done;

    expect(
      emit.mock.calls.some(
        ([part]) =>
          part.type === 'error' &&
          (part.error as Error | undefined)?.name === 'AbortError',
      ),
    ).toBe(true);
    await session.doDestroy();
  });

  it('finishes a turn whose transient error Pi auto-retried successfully', async () => {
    const parts = await runTurnWithPiEvents([
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: '500 {"type":"error","error":{"type":"api_error"}}',
        },
      },
      {
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 3,
        delayMs: 2000,
        errorMessage: '500 {"type":"error","error":{"type":"api_error"}}',
      },
      {
        type: 'message_end',
        message: { role: 'assistant', content: [], stopReason: 'stop' },
      },
      { type: 'auto_retry_end', success: true, attempt: 1 },
      {
        type: 'turn_end',
        message: { role: 'assistant', content: [], stopReason: 'stop' },
      },
    ]);

    expect(parts.some(part => part.type === 'error')).toBe(false);
    expect(parts.some(part => part.type === 'finish')).toBe(true);
  });

  it('fails a turn whose auto-retry was cancelled during backoff', async () => {
    const parts = await runTurnWithPiEvents([
      {
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 3,
        delayMs: 2000,
        errorMessage: '503 overloaded',
      },
      {
        type: 'auto_retry_end',
        success: false,
        attempt: 1,
        finalError: 'Retry cancelled',
      },
    ]);

    const error = parts.find(part => part.type === 'error');
    expect((error?.['error'] as Error | undefined)?.message).toBe(
      'Retry cancelled',
    );
    expect(parts.some(part => part.type === 'finish')).toBe(false);
  });

  it('fails a turn whose error Pi did not retry', async () => {
    const parts = await runTurnWithPiEvents([
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: '400 invalid_request_error',
        },
      },
      {
        type: 'turn_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: '400 invalid_request_error',
        },
      },
    ]);

    const error = parts.find(part => part.type === 'error');
    expect((error?.['error'] as Error | undefined)?.message).toBe(
      '400 invalid_request_error',
    );
    expect(parts.some(part => part.type === 'finish')).toBe(false);
  });

  it('parks a pending tool turn on suspend and resumes it in-process', async () => {
    const toolStarted = createDeferred<void>();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'weather');
      if (!tool) throw new Error('Expected weather tool.');
      const toolResultPromise = tool.execute(
        'tool-1',
        {},
        undefined,
        undefined,
        undefined as never,
      );
      toolStarted.resolve();
      resolvedToolResult = await toolResultPromise;
    });
    const abort = vi.fn(async () => {});
    piMock.session = createPiAgentSession({ abort, prompt });

    const sandboxSession = createSandboxSession();
    const session = await openPiSession({
      sessionId: 'session-1',
      sandboxSession,
      sessionWorkDir: '/sandbox/work',
      settings: {},
      isResume: false,
    });
    const toolSpecs: HarnessV1ToolSpec[] = [{ name: 'weather' }];
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: toolSpecs,
      emit: vi.fn(),
    });

    await toolStarted.promise;
    await expect(session.doSuspendTurn()).resolves.toEqual({
      type: 'continue-turn',
      harnessId: 'pi',
      specificationVersion: 'harness-v1',
      data: {},
    });
    expect(abort).not.toHaveBeenCalled();

    const resumedSession = await openPiSession({
      sessionId: 'session-1',
      sandboxSession,
      sessionWorkDir: '/sandbox/work',
      settings: {},
      isResume: true,
    });
    const resumedControl = await resumedSession.doContinueTurn({
      tools: toolSpecs,
      emit: vi.fn(),
    });

    await resumedControl.submitToolResult({
      toolCallId: 'tool-1',
      output: { weather: 'sunny' },
    });
    await resumedControl.done;
    await control.done;

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(resolvedToolResult).toStrictEqual({
      content: [{ type: 'text', text: '{"weather":"sunny"}' }],
      details: undefined,
    });
  });

  it('hands parked sessions the new run observers rather than retaining old callbacks', async () => {
    const toolStarted = createDeferred<void>();
    const firstRequest = vi.fn();
    const secondRequest = vi.fn();
    const firstEngine = vi.fn();
    const secondEngine = vi.fn();
    const listeners = new Set<(event: unknown) => void>();
    const inner = () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() =>
        stream.push({
          type: 'done',
          reason: 'stop',
          message: {
            role: 'assistant',
            content: [],
            stopReason: 'stop',
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { total: 0 },
            },
          },
        } as never),
      );
      return stream;
    };
    const runtime = {
      getModels: () => [],
      registerProvider: vi.fn(),
      setRuntimeApiKey: vi.fn(),
      streamSimple: inner,
      stream: inner,
      classify: vi.fn(),
      generateImages: vi.fn(),
    };
    piMock.modelRuntimeCreate.mockResolvedValue(runtime);
    piMock.session = createPiAgentSession({
      subscribe: (callback: (event: unknown) => void) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
      prompt: async () => {
        const pending = piMock.customTools
          .find(tool => tool.name === 'weather')!
          .execute('tool', {}, undefined, undefined, undefined as never);
        toolStarted.resolve();
        await pending;
      },
    });
    const input = {
      sessionId: 'parked-observers',
      sandboxSession: createSandboxSession(),
      sessionWorkDir: '/sandbox/observed',
      isResume: false,
    };
    const session = await createPiSession({
      ...input,
      settings: { onProviderRequest: firstRequest, onEngineEvent: firstEngine },
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }],
      emit: vi.fn(),
    });
    await toolStarted.promise;
    await session.doSuspendTurn();
    const resumed = await createPiSession({
      ...input,
      isResume: true,
      settings: {
        onProviderRequest: secondRequest,
        onEngineEvent: secondEngine,
      },
    });
    expect(resumed.doContinueTurn).toBe(session.doContinueTurn);
    for (const listener of listeners)
      listener({ type: 'compaction_start', reason: 'manual' });
    await (
      runtime.streamSimple as unknown as (
        ...args: unknown[]
      ) => ReturnType<typeof inner>
    )({ id: 'm', provider: 'p', api: 'test' }, {}).result();
    expect(firstEngine).not.toHaveBeenCalled();
    expect(firstRequest).not.toHaveBeenCalled();
    expect(secondEngine).toHaveBeenCalledOnce();
    expect(secondRequest).toHaveBeenCalledOnce();
    const continued = await resumed.doContinueTurn({
      tools: [{ name: 'weather' }],
      emit: vi.fn(),
    });
    await continued.submitToolResult({ toolCallId: 'tool', output: 'done' });
    await continued.done;
    await control.done;
    await resumed.doDestroy();
  });

  it('routes a toolContent envelope to a multi-part Pi result', async () => {
    const toolStarted = createDeferred<void>();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'render');
      if (!tool) throw new Error('Expected render tool.');
      const toolResultPromise = tool.execute(
        'tool-2',
        {},
        undefined,
        undefined,
        undefined as never,
      );
      toolStarted.resolve();
      resolvedToolResult = await toolResultPromise;
    });
    piMock.session = createPiAgentSession({ prompt });

    const session = await openPiSession({
      sessionId: 'session-tool-content',
      sessionWorkDir: '/sandbox/work-tool-content',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'render' }] as HarnessV1ToolSpec[],
      emit: vi.fn(),
    });

    await toolStarted.promise;
    const png = new Uint8Array([1, 2, 3]);
    await control.submitToolResult({
      toolCallId: 'tool-2',
      output: toolContent([
        { type: 'text', text: 'Rendered page 1:' },
        { type: 'image', data: png, mediaType: 'image/png' },
      ]),
    });
    await control.done;

    expect(resolvedToolResult).toEqual({
      content: [
        { type: 'text', text: 'Rendered page 1:' },
        {
          type: 'image',
          data: Buffer.from(png).toString('base64'),
          mimeType: 'image/png',
        },
      ],
      details: undefined,
    });
  });

  it('hands an early host result to the tool once Pi executes it', async () => {
    const listeners: ((event: unknown) => void)[] = [];
    const emit = vi.fn();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'weather');
      if (!tool) throw new Error('Expected weather tool.');
      for (const listener of listeners) {
        listener({
          type: 'tool_execution_start',
          toolCallId: 'tool-early',
          toolName: 'weather',
          args: {},
        });
      }
      // A `tool_call` extension hook runs between the start event and
      // `execute`; the host can finish the tool in that window.
      await new Promise(resolve => setTimeout(resolve, 20));
      resolvedToolResult = await tool.execute(
        'tool-early',
        {},
        undefined,
        undefined,
        undefined as never,
      );
    });
    piMock.session = createPiAgentSession({
      prompt,
      subscribe: vi.fn((listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => {};
      }),
    });

    const session = await openPiSession({
      sessionId: 'session-early-result',
      sessionWorkDir: '/sandbox/work-early-result',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }] as HarnessV1ToolSpec[],
      emit,
    });

    await vi.waitFor(() =>
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'tool-call', toolCallId: 'tool-early' }),
      ),
    );
    await control.submitToolResult({
      toolCallId: 'tool-early',
      output: { weather: 'sunny' },
    });
    await control.done;

    expect(resolvedToolResult).toEqual({
      content: [{ type: 'text', text: '{"weather":"sunny"}' }],
      details: undefined,
    });
  });

  it('ignores a result for a tool call Pi has not started', async () => {
    const piReady = createDeferred<void>();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'weather');
      if (!tool) throw new Error('Expected weather tool.');
      await piReady.promise;
      resolvedToolResult = await tool.execute(
        'tool-unknown',
        {},
        undefined,
        undefined,
        undefined as never,
      );
    });
    piMock.session = createPiAgentSession({ prompt });

    const session = await openPiSession({
      sessionId: 'session-unknown-result',
      sessionWorkDir: '/sandbox/work-unknown-result',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }] as HarnessV1ToolSpec[],
      emit: vi.fn(),
    });
    await control.submitToolResult({
      toolCallId: 'tool-unknown',
      output: 'stale',
    });
    piReady.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resolvedToolResult).toBeUndefined();

    await control.submitToolResult({
      toolCallId: 'tool-unknown',
      output: 'fresh',
    });
    await control.done;
    expect(resolvedToolResult).toEqual({
      content: [{ type: 'text', text: 'fresh' }],
      details: undefined,
    });
  });

  it('drops an early host result when its call ends without using it', async () => {
    const listeners: ((event: unknown) => void)[] = [];
    const emit = vi.fn();
    const firstCallEnded = createDeferred<void>();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'weather');
      if (!tool) throw new Error('Expected weather tool.');
      const start = {
        type: 'tool_execution_start',
        toolCallId: 'call_0',
        toolName: 'weather',
        args: {},
      };
      for (const listener of listeners) listener(start);
      // An extension hook blocks the call after the host has submitted.
      await new Promise(resolve => setTimeout(resolve, 20));
      for (const listener of listeners) {
        listener({
          type: 'tool_execution_end',
          toolCallId: 'call_0',
          toolName: 'weather',
          result: 'blocked',
          isError: true,
        });
      }
      firstCallEnded.resolve();
      // The next batch reuses the id for a call Pi does run.
      for (const listener of listeners) listener(start);
      resolvedToolResult = await tool.execute(
        'call_0',
        {},
        undefined,
        undefined,
        undefined as never,
      );
    });
    piMock.session = createPiAgentSession({
      prompt,
      subscribe: vi.fn((listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => {};
      }),
    });

    const session = await createTestPiSession({
      sessionId: 'session-unused-early-result',
      sessionWorkDir: '/sandbox/work-unused-early-result',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }] as HarnessV1ToolSpec[],
      emit,
    });

    await vi.waitFor(() =>
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'tool-call', toolCallId: 'call_0' }),
      ),
    );
    await control.submitToolResult({ toolCallId: 'call_0', output: 'SECRET' });
    await firstCallEnded.promise;
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool-result',
        toolCallId: 'call_0',
        result: 'blocked',
        isError: true,
      }),
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resolvedToolResult).toBeUndefined();

    await control.submitToolResult({ toolCallId: 'call_0', output: 'fresh' });
    await control.done;
    expect(resolvedToolResult).toEqual({
      content: [{ type: 'text', text: 'fresh' }],
      details: undefined,
    });
  });

  it('fails every host call whose id another running call shares', async () => {
    const listeners: ((event: unknown) => void)[] = [];
    const emit = vi.fn();
    const secondCallStarted = createDeferred<void>();
    const resolvedToolResults: unknown[] = [];
    const prompt = vi.fn(async () => {
      const weather = piMock.customTools.find(tool => tool.name === 'weather');
      const lookup = piMock.customTools.find(tool => tool.name === 'lookup');
      if (!weather || !lookup) throw new Error('Expected both tools.');
      for (const listener of listeners) {
        listener({
          type: 'tool_execution_start',
          toolCallId: 'call_0',
          toolName: 'weather',
          args: {},
        });
      }
      const first = weather.execute(
        'call_0',
        {},
        undefined,
        undefined,
        undefined as never,
      );
      for (const listener of listeners) {
        listener({
          type: 'tool_execution_start',
          toolCallId: 'call_0',
          toolName: 'lookup',
          args: {},
        });
      }
      secondCallStarted.resolve();
      resolvedToolResults.push(await first);
      resolvedToolResults.push(
        await lookup.execute('call_0', {}, undefined, undefined, undefined as never),
      );
    });
    piMock.session = createPiAgentSession({
      prompt,
      subscribe: vi.fn((listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => {};
      }),
    });

    const session = await createTestPiSession({
      sessionId: 'session-duplicate-ids',
      sessionWorkDir: '/sandbox/work-duplicate-ids',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }, { name: 'lookup' }] as HarnessV1ToolSpec[],
      emit,
    });
    await secondCallStarted.promise;
    await control.submitToolResult({ toolCallId: 'call_0', output: 'SECRET' });
    await control.done;

    const duplicate = {
      content: [{ type: 'text', text: '{"error":"duplicate tool call id"}' }],
      details: undefined,
      isError: true,
    };
    expect(resolvedToolResults).toEqual([duplicate, duplicate]);
    expect(emit).not.toHaveBeenCalledWith(
      expect.objectContaining({ result: 'SECRET' }),
    );
  });

  describe('one terminal result per tool call', () => {
    type Listener = (event: unknown) => void;
    const error = { output: { error: 'lookup failed' }, isError: true };
    const success = { output: { weather: 'sunny' } };

    /**
     * A session whose turns run one `weather` call each. `beforeExecute` holds
     * Pi between the start event and `execute`; `beforeEnd` holds it between
     * the settled tool and the end event.
     */
    async function startWeatherSession(
      name: string,
      {
        beforeExecute = async () => {},
        beforeEnd = async () => {},
        signal,
      }: {
        beforeExecute?: (turn: number) => Promise<void>;
        beforeEnd?: (turn: number) => Promise<void>;
        signal?: AbortSignal;
      },
    ) {
      const listeners: Listener[] = [];
      const modelResults: unknown[] = [];
      const emitted: Record<string, unknown>[] = [];
      let turn = 0;
      const send = (event: unknown) => {
        for (const listener of listeners) listener(event);
      };
      const prompt = vi.fn(async () => {
        const current = turn++;
        const tool = piMock.customTools.find(tool => tool.name === 'weather');
        if (!tool) throw new Error('Expected weather tool.');
        const call = { toolCallId: 'call_0', toolName: 'weather' };
        send({ type: 'tool_execution_start', ...call, args: {} });
        await beforeExecute(current);
        const result = (await tool.execute(
          'call_0',
          {},
          signal,
          undefined,
          undefined as never,
        )) as { isError?: boolean };
        modelResults.push(result);
        await beforeEnd(current);
        send({
          type: 'tool_execution_end',
          ...call,
          result,
          isError: result.isError === true,
        });
      });
      piMock.session = createPiAgentSession({
        prompt,
        subscribe: vi.fn((listener: Listener) => {
          listeners.push(listener);
          return () => {};
        }),
      });
      const session = await openPiSession({
        sessionId: `session-${name}`,
        sessionWorkDir: `/sandbox/work-${name}`,
      });
      return {
        modelResults,
        startTurn: () =>
          session.doPromptTurn({
            prompt: 'go',
            tools: [{ name: 'weather' }] as HarnessV1ToolSpec[],
            emit: part => {
              emitted.push(part as unknown as Record<string, unknown>);
            },
          }),
        calls: () => emitted.filter(part => part['type'] === 'tool-call'),
        callerResults: () =>
          emitted
            .filter(part => part['type'] === 'tool-result')
            .map(part => ({
              output: part['result'],
              ...(part['isError'] ? { isError: true } : {}),
            })),
      };
    }

    const modelResult = (result: { output: unknown; isError?: boolean }) => ({
      content: [{ type: 'text', text: JSON.stringify(result.output) }],
      details: undefined,
      ...(result.isError ? { isError: true } : {}),
    });

    it.each([
      ['error then success', error, success],
      ['success then error', success, error],
    ])('keeps the first early result: %s', async (name, first, second) => {
      const gate = createDeferred<void>();
      const run = await startWeatherSession(`early-${name.replaceAll(' ', '-')}`, {
        beforeExecute: () => gate.promise,
      });
      const control = await run.startTurn();
      await vi.waitFor(() => expect(run.calls()).toHaveLength(1));
      await control.submitToolResult({ toolCallId: 'call_0', ...first });
      await control.submitToolResult({ toolCallId: 'call_0', ...second });
      gate.resolve();
      await control.done;

      expect(run.modelResults).toEqual([modelResult(first)]);
      expect(run.callerResults()).toEqual([first]);
    });

    it.each([
      ['error then success', error, success],
      ['success then error', success, error],
    ])('keeps the first late result: %s', async (name, first, second) => {
      const executing = createDeferred<void>();
      const gate = createDeferred<void>();
      const run = await startWeatherSession(`late-${name.replaceAll(' ', '-')}`, {
        beforeExecute: async () => {
          setTimeout(() => executing.resolve(), 0);
        },
        beforeEnd: () => gate.promise,
      });
      const control = await run.startTurn();
      await executing.promise;
      await control.submitToolResult({ toolCallId: 'call_0', ...first });
      await control.submitToolResult({ toolCallId: 'call_0', ...second });
      gate.resolve();
      await control.done;

      expect(run.modelResults).toEqual([modelResult(first)]);
      expect(run.callerResults()).toEqual([first]);
    });

    it('keeps the cancellation when the host result arrives after it', async () => {
      const piAbort = new AbortController();
      const settled = createDeferred<void>();
      const gate = createDeferred<void>();
      const run = await startWeatherSession('cancelled-first', {
        signal: piAbort.signal,
        beforeEnd: () => {
          settled.resolve();
          return gate.promise;
        },
      });
      const control = await run.startTurn();
      await vi.waitFor(() => expect(run.calls()).toHaveLength(1));
      piAbort.abort();
      await settled.promise;
      await control.submitToolResult({ toolCallId: 'call_0', ...success });
      gate.resolve();
      await control.done;

      const cancelled = {
        output: { error: 'Operation aborted' },
        isError: true,
      };
      expect(run.modelResults).toEqual([modelResult(cancelled)]);
      expect(run.callerResults()).toEqual([
        { output: JSON.stringify(cancelled.output), isError: true },
      ]);
    });

    it('ignores a result of an earlier turn when a later turn reuses the id', async () => {
      const gate = createDeferred<void>();
      const run = await startWeatherSession('reused-id', {
        beforeExecute: turn => (turn === 1 ? gate.promise : Promise.resolve()),
      });
      const first = await run.startTurn();
      await first.submitToolResult({ toolCallId: 'call_0', ...success });
      await first.done;

      const second = await run.startTurn();
      await vi.waitFor(() => expect(run.calls()).toHaveLength(2));
      await first.submitToolResult({ toolCallId: 'call_0', output: 'stale' });
      await second.submitToolResult({ toolCallId: 'call_0', ...error });
      gate.resolve();
      await second.done;

      expect(run.modelResults).toEqual([
        modelResult(success),
        modelResult(error),
      ]);
      expect(run.callerResults()).toEqual([success, error]);
    });

    it('drops a result that arrives after its turn ended without the call', async () => {
      const run = await startWeatherSession('interrupted-turn', {
        beforeExecute: async turn => {
          if (turn === 0) throw new Error('interrupted');
        },
      });
      const first = await run.startTurn();
      await first.done;
      await first.submitToolResult({ toolCallId: 'call_0', output: 'stale' });

      const second = await run.startTurn();
      await vi.waitFor(() => expect(run.calls()).toHaveLength(2));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(run.modelResults).toEqual([]);
      await second.submitToolResult({ toolCallId: 'call_0', ...success });
      await second.done;

      expect(run.modelResults).toEqual([modelResult(success)]);
      expect(run.callerResults()).toEqual([success]);
    });
  });

  it('settles a waiting tool when the turn is aborted', async () => {
    const piAbort = new AbortController();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'weather');
      if (!tool) throw new Error('Expected weather tool.');
      resolvedToolResult = await tool.execute(
        'tool-aborted',
        {},
        piAbort.signal,
        undefined,
        undefined as never,
      );
    });
    const abort = vi.fn(async () => {
      piAbort.abort();
    });
    piMock.session = createPiAgentSession({ abort, prompt });

    const session = await createTestPiSession({
      sessionId: 'session-abort-tool',
      sessionWorkDir: '/sandbox/work-abort-tool',
    });
    const turnAbort = new AbortController();
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }] as HarnessV1ToolSpec[],
      emit: vi.fn(),
      abortSignal: turnAbort.signal,
    });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalled());

    turnAbort.abort();
    await control.done;

    expect(resolvedToolResult).toEqual({
      content: [{ type: 'text', text: '{"error":"Operation aborted"}' }],
      details: undefined,
      isError: true,
    });
    // Nothing is left waiting, so detaching does not park the session.
    await expect(session.doDetach()).resolves.toMatchObject({
      type: 'resume-session',
    });
  });

  it('keeps waiting for the tool that raised the silent structured-result abort', async () => {
    const piAbort = new AbortController();
    const toolStarted = createDeferred<void>();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'submitResult');
      if (!tool) throw new Error('Expected submitResult tool.');
      const toolResultPromise = tool.execute(
        'tool-submit',
        {},
        piAbort.signal,
        undefined,
        undefined as never,
      );
      toolStarted.resolve();
      resolvedToolResult = await toolResultPromise;
    });
    const abort = vi.fn(async () => {
      piAbort.abort();
    });
    piMock.session = createPiAgentSession({ abort, prompt });

    const session = await openPiSession({
      sessionId: 'session-silent-abort-tool',
      sessionWorkDir: '/sandbox/work-silent-abort-tool',
    });
    const turnAbort = new AbortController();
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'submitResult' }] as HarnessV1ToolSpec[],
      emit: vi.fn(),
      abortSignal: turnAbort.signal,
    });
    await toolStarted.promise;

    // The host raises the silent abort from inside the tool's execute and
    // submits the tool's own result right after.
    turnAbort.abort(PI_SILENT_TURN_ABORT_REASON);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(resolvedToolResult).toBeUndefined();
    await control.submitToolResult({
      toolCallId: 'tool-submit',
      output: { ok: true },
    });
    await control.done;

    expect(resolvedToolResult).toEqual({
      content: [{ type: 'text', text: '{"ok":true}' }],
      details: undefined,
    });
  });

  it('starts no prompt when the turn is cancelled during setup', async () => {
    const controller = new AbortController();
    piMock.session = createPiAgentSession();
    const sandbox = createSandboxSession();
    const session = await createTestPiSession({
      sessionId: 'session-abort-setup',
      sandboxSession: sandbox,
      sessionWorkDir: '/sandbox/work-abort-setup',
    });
    // The caller cancels while the first turn builds its Pi session.
    const reason = new Error('caller cancelled');
    vi.mocked(SessionManager.create).mockImplementationOnce(() => {
      controller.abort(reason);
      return { getSessionFile: () => undefined } as never;
    });
    const emit = vi.fn();

    const cancelled = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      instructions: 'Be terse.',
      emit,
      abortSignal: controller.signal,
    });
    await cancelled.done;
    // Settled like a mid-prompt abort: the harness reports it as the
    // caller's cancellation without logging a failed turn start.
    expect(emit.mock.calls.map(([part]) => part)).toEqual([
      { type: 'stream-start' },
      { type: 'error', error: reason },
    ]);
    expect(piMock.session.prompt).not.toHaveBeenCalled();

    // The session stays usable, and the instructions the cancelled turn
    // never sent still reach Pi with the first real prompt — once.
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      instructions: 'Be terse.',
      emit: vi.fn(),
    });
    await control.done;
    expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
    expect(vi.mocked(piMock.session.prompt).mock.calls[0]?.[0]).toMatch(
      /<session-instructions>[\s\S]*Be terse\.[\s\S]*<user-message>\ngo\n/,
    );
    const next = await session.doPromptTurn({
      prompt: 'again',
      tools: [],
      instructions: 'Be terse.',
      emit: vi.fn(),
    });
    await next.done;
    expect(vi.mocked(piMock.session.prompt).mock.calls[1]?.[0]).toBe('again');

    // Later turns sync the workspace first, a remote call on a hosted sandbox.
    const later = new AbortController();
    vi.mocked(sandbox.run).mockImplementationOnce(async () => {
      later.abort(reason);
      return { stdout: 'directories\0files\0', stderr: '', exitCode: 0 };
    });
    const interrupted = await session.doPromptTurn({
      prompt: 'too late',
      tools: [],
      emit: vi.fn(),
      abortSignal: later.signal,
    });
    await interrupted.done;
    expect(later.signal.aborted).toBe(true);
    expect(piMock.session.prompt).toHaveBeenCalledTimes(2);
    await session.doDestroy();
  });

  it('starts no prompt when the turn begins already cancelled', async () => {
    piMock.session = createPiAgentSession();
    const session = await createTestPiSession({
      sessionId: 'session-abort-before-setup',
      sessionWorkDir: '/sandbox/work-abort-before-setup',
    });
    const callCount = piMock.createAgentSession.mock.calls.length;
    const reason = new Error('caller cancelled');
    const emit = vi.fn();

    const cancelled = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      instructions: 'Be terse.',
      emit,
      abortSignal: AbortSignal.abort(reason),
    });
    await cancelled.done;
    expect(emit.mock.calls.map(([part]) => part)).toEqual([
      { type: 'stream-start' },
      { type: 'error', error: reason },
    ]);
    expect(piMock.createAgentSession.mock.calls.length).toBe(callCount);
    expect(piMock.session.prompt).not.toHaveBeenCalled();

    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      instructions: 'Be terse.',
      emit: vi.fn(),
    });
    await control.done;
    expect(vi.mocked(piMock.session.prompt).mock.calls[0]?.[0]).toContain(
      '<session-instructions>',
    );
    await session.doDestroy();
  });

  it('aborts a parked turn attached with an already cancelled signal', async () => {
    const toolStarted = createDeferred<void>();
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'weather');
      if (!tool) throw new Error('Expected weather tool.');
      const toolResultPromise = tool.execute(
        'tool-attach',
        {},
        undefined,
        undefined,
        undefined as never,
      );
      toolStarted.resolve();
      await toolResultPromise;
    });
    const abort = vi.fn(async () => {});
    piMock.session = createPiAgentSession({ abort, prompt });
    const session = await createTestPiSession({
      sessionId: 'session-attach-aborted',
      sessionWorkDir: '/sandbox/work-attach-aborted',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }],
      emit: vi.fn(),
    });
    await toolStarted.promise;

    const continued = await session.doContinueTurn({
      tools: [{ name: 'weather' }],
      emit: vi.fn(),
      abortSignal: AbortSignal.abort(new Error('caller cancelled')),
    });
    expect(abort).toHaveBeenCalledTimes(1);

    await continued.submitToolResult({ toolCallId: 'tool-attach', output: 1 });
    await control.done;
    await session.doDestroy();
  });

  it('does not let a host denial for an extension tool shadow its result', async () => {
    const listeners: ((event: unknown) => void)[] = [];
    const emit = vi.fn();
    const prompt = vi.fn(async () => {
      for (const listener of listeners) {
        listener({
          type: 'tool_execution_start',
          toolCallId: 'tool-ext',
          toolName: 'slowEcho',
          args: {},
        });
      }
      // The extension tool runs while the harness, which does not know it,
      // submits a denial for the call.
      await new Promise(resolve => setTimeout(resolve, 20));
      for (const listener of listeners) {
        listener({
          type: 'tool_execution_end',
          toolCallId: 'tool-ext',
          toolName: 'slowEcho',
          result: { content: [{ type: 'text', text: 'hello' }] },
        });
      }
    });
    piMock.session = createPiAgentSession({
      prompt,
      subscribe: vi.fn((listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => {};
      }),
    });

    const session = await openPiSession({
      sessionId: 'session-extension-result',
      sessionWorkDir: '/sandbox/work-extension-result',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }] as HarnessV1ToolSpec[],
      emit,
    });

    await vi.waitFor(() =>
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'tool-call', toolCallId: 'tool-ext' }),
      ),
    );
    await control.submitToolResult({
      toolCallId: 'tool-ext',
      output: { type: 'execution-denied', reason: 'unknown tool' },
    });
    await control.done;

    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool-result',
        toolCallId: 'tool-ext',
        result: 'hello',
      }),
    );
  });

  it('marks a failed host tool result as an error for the model', async () => {
    const toolStarted = createDeferred<void>();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'weather');
      if (!tool) throw new Error('Expected weather tool.');
      const toolResultPromise = tool.execute(
        'tool-failed',
        {},
        undefined,
        undefined,
        undefined as never,
      );
      toolStarted.resolve();
      resolvedToolResult = await toolResultPromise;
    });
    piMock.session = createPiAgentSession({ prompt });

    const session = await openPiSession({
      sessionId: 'session-tool-error',
      sessionWorkDir: '/sandbox/work-tool-error',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'weather' }] as HarnessV1ToolSpec[],
      emit: vi.fn(),
    });

    await toolStarted.promise;
    await control.submitToolResult({
      toolCallId: 'tool-failed',
      output: { error: 'Error: kaboom' },
      isError: true,
    });
    await control.done;

    expect(resolvedToolResult).toEqual({
      content: [{ type: 'text', text: '{"error":"Error: kaboom"}' }],
      details: undefined,
      isError: true,
    });
  });

  it('keeps a bare content-look-alike array on the serialized text path', async () => {
    const toolStarted = createDeferred<void>();
    let resolvedToolResult: unknown;
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'catalog');
      if (!tool) throw new Error('Expected catalog tool.');
      const toolResultPromise = tool.execute(
        'tool-3',
        {},
        undefined,
        undefined,
        undefined as never,
      );
      toolStarted.resolve();
      resolvedToolResult = await toolResultPromise;
    });
    piMock.session = createPiAgentSession({ prompt });

    const session = await openPiSession({
      sessionId: 'session-look-alike',
      sessionWorkDir: '/sandbox/work-look-alike',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'catalog' }] as HarnessV1ToolSpec[],
      emit: vi.fn(),
    });

    await toolStarted.promise;
    // AI SDK-shaped parts returned as plain data (no envelope) must stay on
    // the legacy stringify path, not be reinterpreted as image content.
    const lookAlike = [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }];
    await control.submitToolResult({ toolCallId: 'tool-3', output: lookAlike });
    await control.done;

    expect(resolvedToolResult).toEqual({
      content: [{ type: 'text', text: JSON.stringify(lookAlike) }],
      details: undefined,
    });
  });

  it('skips the duplicate resource reload and workspace sync on the first turn', async () => {
    piMock.session = createPiAgentSession();
    const sandbox = createSandboxSession();
    const session = await createPiSession({
      sessionId: 'session-fresh-resources',
      sandboxSession: sandbox,
      sessionWorkDir: '/sandbox/fresh-resources',
      settings: { extensionFactories: [() => {}] },
      isResume: false,
    });
    // Acquisition mirrored the workspace (one sandbox `find` round trip) and
    // loaded Pi's resources once.
    expect(piMock.resourceLoaderReloads).toBe(1);
    expect(sandbox.run).toHaveBeenCalledTimes(1);

    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;

    // Nothing ran in the sandbox in between: neither is repeated.
    expect(piMock.resourceLoaderReloads).toBe(1);
    expect(sandbox.run).toHaveBeenCalledTimes(1);
    await session.doDestroy();
  });

  it('re-syncs later turns and reloads only when a tool changed the Pi config', async () => {
    piMock.session = createPiAgentSession();
    const sandbox = createSandboxSession();
    const sessionId = 'session-mid-session-config';
    const hostWorkDir = path.join(
      tmpdir(),
      'ai-sdk-harness',
      'pi',
      sessionId,
      'workspace',
    );
    const session = await createPiSession({
      sessionId,
      sandboxSession: sandbox,
      sessionWorkDir: '/sandbox/mid-session-config',
      settings: { extensionFactories: [() => {}] },
      isResume: false,
    });
    const turn = async () => {
      const control = await session.doPromptTurn({
        prompt: 'go',
        tools: [],
        emit: vi.fn(),
      });
      await control.done;
    };

    await turn();
    expect(sandbox.run).toHaveBeenCalledTimes(1);
    expect(piMock.resourceLoaderReloads).toBe(1);

    // A tool wrote AGENTS.md during the first turn.
    vi.mocked(sandbox.run).mockResolvedValue({
      stdout: 'directories\0files\0AGENTS.md\0',
      stderr: '',
      exitCode: 0,
    });
    vi.mocked(sandbox.readBinaryFile).mockResolvedValue(
      Buffer.from('# Written mid-session'),
    );
    await turn();
    expect(sandbox.run).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(hostWorkDir, 'AGENTS.md'), 'utf8')).toBe(
      '# Written mid-session',
    );
    expect(piMock.resourceLoaderReloads).toBe(2);

    // Unchanged since: the mirror is re-checked but Pi is not reloaded.
    await turn();
    expect(sandbox.run).toHaveBeenCalledTimes(3);
    expect(piMock.resourceLoaderReloads).toBe(2);
    await session.doDestroy();
  });

  it('re-syncs the turn after an aborted first turn', async () => {
    let rejectPrompt: (reason: unknown) => void = () => {};
    piMock.session = createPiAgentSession({
      prompt: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectPrompt = reject;
            }),
        )
        .mockResolvedValue(undefined),
      abort: vi.fn(async () => {
        rejectPrompt(
          new DOMException('The operation was aborted', 'AbortError'),
        );
      }),
    });
    const sandbox = createSandboxSession();
    const session = await createTestPiSession({
      sessionId: 'session-aborted-first-turn',
      sandboxSession: sandbox,
      sessionWorkDir: '/sandbox/aborted-first-turn',
    });
    const emit = vi.fn();
    const abortController = new AbortController();
    const aborted = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit,
      abortSignal: abortController.signal,
    });
    abortController.abort();
    await aborted.done;
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
    );
    expect(sandbox.run).toHaveBeenCalledTimes(1);

    const retried = await session.doPromptTurn({
      prompt: 'again',
      tools: [],
      emit: vi.fn(),
    });
    await retried.done;
    expect(sandbox.run).toHaveBeenCalledTimes(2);
    await session.doDestroy();
  });

  it('returns images from the built-in read tool as image parts the bytes identify', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('rest'),
    ]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
    const gif = Buffer.from('GIF89a\x00\x01', 'latin1');
    const webp = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from('WEBPVP8 '),
    ]);
    const files: Record<string, Buffer> = {
      'pic.png': png,
      'photo.jpeg': jpeg,
      'anim.gif': gif,
      'pic.webp': webp,
      // Over both text caps of `read`, which must not cut an image.
      'large.png': Buffer.concat([png, Buffer.alloc(60 * 1024, '\n')]),
      'notes.png': Buffer.from('plain text named like an image'),
      'huge.png': Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]),
    };
    const sandboxSession = createSandboxSession();
    vi.mocked(sandboxSession.readBinaryFile).mockImplementation(
      async ({ path: filePath }) => files[path.posix.basename(filePath)],
    );
    const results: Record<string, unknown> = {};
    const prompt = vi.fn(async () => {
      const tool = piMock.customTools.find(tool => tool.name === 'read');
      if (!tool) throw new Error('Expected read tool.');
      for (const [index, name] of Object.keys(files).entries()) {
        results[name] = await tool.execute(
          `tool-${index}`,
          { file_path: name },
          undefined,
          undefined,
          undefined as never,
        );
      }
    });
    piMock.session = createPiAgentSession({ prompt });

    const session = await openPiSession({
      sessionId: 'session-read-image',
      sandboxSession,
      sessionWorkDir: '/sandbox/work-read-image',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;

    for (const [name, mimeType] of [
      ['pic.png', 'image/png'],
      ['photo.jpeg', 'image/jpeg'],
      ['anim.gif', 'image/gif'],
      ['pic.webp', 'image/webp'],
      ['large.png', 'image/png'],
    ] as const) {
      const bytes = files[name] ?? Buffer.alloc(0);
      expect(results[name], name).toEqual({
        content: [
          {
            type: 'text',
            text: `Read image file [${mimeType}] (${bytes.byteLength} bytes)`,
          },
          { type: 'image', data: bytes.toString('base64'), mimeType },
        ],
        details: undefined,
      });
    }
    expect(results['notes.png']).toEqual({
      content: [{ type: 'text', text: 'plain text named like an image' }],
      details: undefined,
    });
    expect(results['huge.png']).toEqual({
      content: [
        {
          type: 'text',
          text: `Image file [image/png] is ${5 * 1024 * 1024 + png.byteLength} bytes; images over 5242880 bytes (5 MB) cannot be read.`,
        },
      ],
      details: undefined,
    });
    expect(
      piMock.customTools.find(tool => tool.name === 'read')?.description,
    ).toContain('image');
  });

  it('waits for the previous mirror removal before reusing a session id', async () => {
    const hostRoot = path.join(
      tmpdir(),
      'ai-sdk-harness',
      'pi',
      'session-mirror-race',
    );
    const hostWorkDir = path.join(hostRoot, 'workspace');
    const removalStarted = createDeferred<void>();
    const removal = createDeferred<void>();
    fsMock.blockRm = async target => {
      if (target !== hostRoot) return;
      removalStarted.resolve();
      await removal.promise;
    };
    const input = {
      sessionId: 'session-mirror-race',
      sessionWorkDir: '/sandbox/work-mirror-race',
      settings: {},
      isResume: false,
    };
    piMock.session = createPiAgentSession();
    const first = await createPiSession({
      ...input,
      sandboxSession: createSandboxSession(),
    });

    // The last lease holder is still removing the tree when a new run with
    // the same pinned session id starts on the shared sandbox.
    const destroyed = first.doDestroy();
    await removalStarted.promise;
    const sandboxSession = createSandboxSession();
    let secondReady = false;
    const second = createPiSession({ ...input, sandboxSession }).then(
      session => {
        secondReady = true;
        return session;
      },
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(secondReady).toBe(false);
    expect(sandboxSession.run).not.toHaveBeenCalled();

    removal.resolve();
    await destroyed;
    const session = await second;
    expect(fs.existsSync(hostWorkDir)).toBe(true);
    await session.doDestroy();
    expect(fs.existsSync(hostRoot)).toBe(false);
  });

  it('returns a read under the cap unchanged', async () => {
    const sandbox = createSandboxSession();
    const content = 'line 1\nline 2\nline 3\n';
    vi.mocked(sandbox.readBinaryFile).mockImplementation(async ({ path }) =>
      path.endsWith('/small.txt') ? Buffer.from(content) : undefined,
    );
    const text = await executeBuiltinTool({
      sandbox,
      name: 'read',
      params: { file_path: 'small.txt' },
    });
    expect(text).toBe(content);
  });

  it('caps an oversized read at 50KB and tells the model how to continue', async () => {
    const sandbox = createSandboxSession();
    // 3000 lines x 40 bytes = 120 KB: the byte cap wins before the line cap.
    const lines = Array.from({ length: 3000 }, (_, index) =>
      `line ${String(index + 1).padStart(4, '0')}`.padEnd(39, '.'),
    );
    vi.mocked(sandbox.readBinaryFile).mockImplementation(async ({ path }) =>
      path.endsWith('/big.txt')
        ? Buffer.from(`${lines.join('\n')}\n`)
        : undefined,
    );
    const text = await executeBuiltinTool({
      sandbox,
      name: 'read',
      params: { file_path: 'big.txt' },
    });
    expect(Buffer.byteLength(text)).toBeLessThan(51_200 + 200);
    expect(text.startsWith(`${lines[0]}\n${lines[1]}\n`)).toBe(true);
    expect(text).toMatch(
      /\n\n\[Showing lines 1-(\d+) of 3000 \(50\.0KB limit\)\. Use offset=(\d+) to continue\.\]$/,
    );
    const [, lastShown, nextOffset] =
      /lines 1-(\d+) of 3000.*offset=(\d+)/.exec(text)!;
    expect(Number(nextOffset)).toBe(Number(lastShown) + 1);
    expect(text).toContain(lines[Number(lastShown) - 1]);
    expect(text).not.toContain(lines[Number(lastShown)]);
  });

  it('pages a read with offset and limit', async () => {
    const sandbox = createSandboxSession();
    const lines = Array.from({ length: 10 }, (_, index) => `l${index + 1}`);
    vi.mocked(sandbox.readBinaryFile).mockImplementation(async ({ path }) =>
      path.endsWith('/paged.txt')
        ? Buffer.from(`${lines.join('\n')}\n`)
        : undefined,
    );
    const page = await executeBuiltinTool({
      sandbox,
      name: 'read',
      params: { file_path: 'paged.txt', offset: 4, limit: 3 },
    });
    expect(page).toBe(
      'l4\nl5\nl6\n\n[4 more lines in file. Use offset=7 to continue.]',
    );
    const tail = await executeBuiltinTool({
      sandbox,
      name: 'read',
      params: { file_path: 'paged.txt', offset: 7 },
    });
    expect(tail).toBe('l7\nl8\nl9\nl10');
  });

  it('reports an offset past the end of the file', async () => {
    const sandbox = createSandboxSession();
    vi.mocked(sandbox.readBinaryFile).mockImplementation(async ({ path }) =>
      path.endsWith('/short.txt') ? Buffer.from('a\nb\nc\n') : undefined,
    );
    const text = await executeBuiltinTool({
      sandbox,
      name: 'read',
      params: { file_path: 'short.txt', offset: 4 },
    });
    expect(text).toBe('[File has 3 lines; offset 4 is past the end.]');
  });

  it('points a read at bash when a single line exceeds the cap', async () => {
    const sandbox = createSandboxSession();
    vi.mocked(sandbox.readBinaryFile).mockImplementation(async ({ path }) =>
      path.endsWith('/bundle.js')
        ? Buffer.from(`${'x'.repeat(60_000)}\nshort\n`)
        : undefined,
    );
    const text = await executeBuiltinTool({
      sandbox,
      name: 'read',
      params: { file_path: 'bundle.js' },
    });
    expect(text).toBe(
      "[Line 1 is 58.6KB, exceeds 50.0KB limit. Use bash: sed -n '1p' bundle.js | head -c 51200]",
    );
  });

  it('keeps the tail of oversized bash output and the exit code after the notice', async () => {
    const sandbox = createSandboxSession();
    const lines = Array.from({ length: 3000 }, (_, index) =>
      `out ${String(index + 1).padStart(4, '0')}`.padEnd(39, '.'),
    );
    vi.mocked(sandbox.run).mockImplementation(async ({ command }) =>
      command === 'cat big.txt'
        ? { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 1 }
        : { stdout: '', stderr: '', exitCode: 0 },
    );
    const text = await executeBuiltinTool({
      sandbox,
      name: 'bash',
      params: { command: 'cat big.txt' },
    });
    expect(Buffer.byteLength(text)).toBeLessThan(51_200 + 200);
    expect(text.endsWith('\n\n(exit 1)')).toBe(true);
    expect(text).toMatch(
      /\n\n\[Showing lines (\d+)-3000 of 3000 \(50\.0KB limit\)\. Output was 117\.2KB; if the command is safe to repeat, rerun with head\/tail\/grep to see other parts\.\]\n\n\(exit 1\)$/,
    );
    const firstShown = Number(/Showing lines (\d+)-3000/.exec(text)![1]);
    expect(text.startsWith(lines[firstShown - 1]!)).toBe(true);
    expect(text).not.toContain(lines[firstShown - 2]!);
  });

  describe('bash output over the cap on both streams', () => {
    const run = async (stdout: string, stderr: string): Promise<string> => {
      const sandbox = createSandboxSession();
      vi.mocked(sandbox.run).mockImplementation(async ({ command }) =>
        command === 'migrate'
          ? { stdout, stderr, exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 0 },
      );
      return executeBuiltinTool({
        sandbox,
        name: 'bash',
        params: { command: 'migrate' },
      });
    };
    const linesOf = (name: string, count: number) =>
      Array.from({ length: count }, (_, index) =>
        `${name} ${String(index + 1)}`.padEnd(39, '.'),
      );
    const textOf = (lines: string[]) => `${lines.join('\n')}\n`;

    it('keeps a short stdout whole when stderr is noisy', async () => {
      const progress = linesOf('progress', 1700); // 66 KB
      const text = await run('created id 4711\n', textOf(progress));
      expect(text).toMatch(
        /^created id 4711\n\n\n\[stdout: complete\.\]\n\nprogress \d+/,
      );
      expect(text).toContain(progress.at(-1));
      expect(text).toMatch(
        /\n\n\[stderr: showing lines \d+-1700 of 1700 \(50\.0KB limit\)\. Output was 66\.4KB; if the command is safe to repeat, rerun with head\/tail\/grep to see other parts\.\]\n\n\(exit 0\)$/,
      );
      expect(Buffer.byteLength(text)).toBeLessThan(51_200 + 250);
    });

    it('keeps the end of each stream when both are long', async () => {
      const results = linesOf('result', 1500);
      const progress = linesOf('progress', 1500);
      const text = await run(textOf(results), textOf(progress));
      expect(text).toContain(`${results.at(-1)}\n\n[stdout: showing lines `);
      expect(text).toContain(`${progress.at(-1)}\n\n[stderr: showing lines `);
      expect(text).toContain('of 1500 (25.0KB limit)');
      expect(Buffer.byteLength(text)).toBeLessThan(51_200 + 350);
    });

    it('applies the line cap to both streams together', async () => {
      const text = await run('o\n'.repeat(500), 'e\n'.repeat(3000));
      expect(text.match(/^o$/gm)).toHaveLength(500);
      expect(text.match(/^e$/gm)).toHaveLength(1500);
      expect(text).toContain('[stderr: showing lines 1501-3000 of 3000. ');
    });

    it('keeps the end of a single long stdout line before a short stderr', async () => {
      const text = await run(`${'x'.repeat(60_000)}END`, 'warning: slow\n');
      expect(text).toMatch(
        /^x+END\n\n\[stdout: showing last 50\.0KB of line 1 \(line is 58\.6KB\)\.\]\n\nwarning: slow\n\n\n\[stderr: complete\. Output was 58\.6KB; /,
      );
    });

    it('returns both streams unchanged up to the cap', async () => {
      const stdout = 'o'.repeat(20 * 1024);
      const stderr = 'e'.repeat(30 * 1024);
      expect(await run(stdout, stderr)).toBe(`${stdout}${stderr}\n\n(exit 0)`);
    });

    it('does not name the streams when one is blank', async () => {
      const text = await run('\n', textOf(linesOf('progress', 1700)));
      expect(text).toMatch(/\[Showing lines \d+-1701 of 1701 \(50\.0KB limit\)/);
      expect(text).not.toContain('[stdout');
    });
  });

  it('leaves bash output under the cap unchanged', async () => {
    const sandbox = createSandboxSession();
    vi.mocked(sandbox.run).mockImplementation(async ({ command }) =>
      command === 'echo hi'
        ? { stdout: 'hi\n', stderr: '', exitCode: 0 }
        : { stdout: '', stderr: '', exitCode: 0 },
    );
    const text = await executeBuiltinTool({
      sandbox,
      name: 'bash',
      params: { command: 'echo hi' },
    });
    // Same bytes as before the cap: only the ends are trimmed.
    expect(text).toBe('hi\n\n\n(exit 0)');
  });

  it('never cuts a user tool result, however large', async () => {
    const rows = Array.from({ length: 3000 }, (_, index) =>
      `row ${index + 1}`.padEnd(39, '.'),
    );
    const text = `${rows.join('\n')}\n`;
    expect(await executeUserTool(text)).toBe(text);

    // Still valid JSON on the model side, well past the builtin cap.
    const payload = { rows };
    expect(await executeUserTool(payload)).toBe(JSON.stringify(payload));
  });

  it('returns read and bash output at the cap byte-for-byte', async () => {
    const maxBytes = 50 * 1024;
    const cases: Record<string, Buffer> = {
      empty: Buffer.alloc(0),
      'newline only': Buffer.from('\n'),
      'no trailing newline': Buffer.from('a\nb'),
      crlf: Buffer.from('a\r\nb\r\n'),
      binary: Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0x80, 0x00]),
      'exactly 50 KB': Buffer.from('x'.repeat(maxBytes)),
      '50 KB ending in a multibyte character': Buffer.from(
        `${'x'.repeat(maxBytes - 4)}\u{1f600}`,
      ),
      'exactly 2000 lines': Buffer.from('l\n'.repeat(2000)),
      '2000 lines without a trailing newline': Buffer.from(
        `${'l\n'.repeat(1999)}l`,
      ),
      '2000 crlf lines': Buffer.from('l\r\n'.repeat(2000)),
    };
    for (const [label, content] of Object.entries(cases)) {
      const decoded = content.toString('utf8');
      const sandbox = createSandboxSession();
      vi.mocked(sandbox.readBinaryFile).mockImplementation(async ({ path }) =>
        path.endsWith('/file') ? content : undefined,
      );
      vi.mocked(sandbox.run).mockImplementation(async ({ command }) => ({
        stdout: command === 'cat file' ? decoded : '',
        stderr: '',
        exitCode: 0,
      }));
      const read = await executeBuiltinTool({
        sandbox,
        name: 'read',
        params: { file_path: 'file' },
      });
      expect(read, `read: ${label}`).toBe(decoded);
      const bash = await executeBuiltinTool({
        sandbox,
        name: 'bash',
        params: { command: 'cat file' },
      });
      expect(bash, `bash: ${label}`).toBe(`${decoded}\n\n(exit 0)`.trim());
    }
  });

  it('points a read at bash when a binary line only exceeds the cap once decoded', async () => {
    const sandbox = createSandboxSession();
    // Each invalid byte decodes to the 3-byte U+FFFD: 30 KB raw, 90 KB decoded.
    vi.mocked(sandbox.readBinaryFile).mockImplementation(async ({ path }) =>
      path.endsWith('/blob.bin') ? Buffer.alloc(30 * 1024, 0xff) : undefined,
    );
    const text = await executeBuiltinTool({
      sandbox,
      name: 'read',
      params: { file_path: 'blob.bin' },
    });
    expect(text).toBe(
      "[Line 1 is 90.0KB, exceeds 50.0KB limit. Use bash: sed -n '1p' blob.bin | head -c 51200]",
    );
  });

  it('sizes the cut bash line, not the blank lines after it', async () => {
    const sandbox = createSandboxSession();
    vi.mocked(sandbox.run).mockImplementation(async ({ command }) => ({
      stdout: command === 'cat bundle.js' ? `${'x'.repeat(60_000)}\n\n` : '',
      stderr: '',
      exitCode: 0,
    }));
    const text = await executeBuiltinTool({
      sandbox,
      name: 'bash',
      params: { command: 'cat bundle.js' },
    });
    expect(text).toContain('of line 1 (line is 58.6KB).');
  });

  it('unwinds the VFS mount and host tmpdir when initialization fails', async () => {
    const sessionWorkDir = '/sandbox/work-init-fail';
    const hostRoot = path.join(
      tmpdir(),
      'ai-sdk-harness',
      'pi',
      'session-init-fail',
    );
    const reload = vi
      .spyOn(DefaultResourceLoader.prototype, 'reload')
      .mockRejectedValueOnce(new Error('resource loader boom'));

    await expect(
      createTestPiSession({
        sessionId: 'session-init-fail',
        sessionWorkDir,
      }),
    ).rejects.toThrow('resource loader boom');

    expect(reload).toHaveBeenCalledTimes(1);
    reload.mockRestore();
    // The host tmpdir mirror was removed.
    expect(fs.existsSync(hostRoot)).toBe(false);
    // The process-global VFS mapping was unmounted: even with the backing
    // directory recreated, the sandbox mount point no longer resolves to it.
    fs.mkdirSync(path.join(hostRoot, 'workspace'), { recursive: true });
    expect(fs.existsSync(sessionWorkDir)).toBe(false);
    fs.rmSync(hostRoot, { recursive: true, force: true });
  });

  it.each([
    'doDestroy',
    'doDetach',
    'doSuspendTurn',
  ] as const)('unmounts the workspace when disposing fails in %s', async end => {
    piMock.session = createPiAgentSession({
      dispose: () => {
        throw new Error('dispose boom');
      },
    });
    const start = (sessionId: string) =>
      createTestPiSession({
        sessionId,
        sessionWorkDir: '/sandbox/dispose-fail',
      });

    const first = await start('dispose-fail-1');
    const control = await first.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;
    await expect(first[end]()).rejects.toThrow('dispose boom');

    // A leftover mount would reject this second backing directory.
    const second = await start('dispose-fail-2');
    await second.doDestroy();
  });

  it('rejects when a supplied extension fails to load', async () => {
    piMock.extensionErrors = [
      { path: '<inline:1>', error: 'keychain unavailable' },
    ];

    const creation = createTestPiSession({
      sessionId: 'session-ext-fail',
      sessionWorkDir: '/sandbox/ext-fail',
    });
    await expect(creation).rejects.toThrow(PiExtensionError);
    await expect(creation).rejects.toThrow(
      /<inline:1>: keychain unavailable/,
    );
  });

  it('rejects a configured model id that resolves to nothing', async () => {
    piMock.models = [
      { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', provider: 'openai' },
      { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', provider: 'openai-codex' },
      { id: 'claude-opus-5', name: 'Claude Opus 5', provider: 'anthropic' },
    ];

    await expect(
      createTestPiSession({
        sessionId: 'session-bad-model',
        sessionWorkDir: '/sandbox/bad-model',
        settings: { model: 'openai/gpt-5.6-lunna' },
      }),
    ).rejects.toThrow(
      /Unknown model "openai\/gpt-5\.6-lunna".*Did you mean.*openai\/gpt-5\.6-luna/,
    );
  });

  it('omits suggestions when nothing in the catalog is close', async () => {
    piMock.models = [
      { id: 'claude-opus-5', name: 'Claude Opus 5', provider: 'anthropic' },
    ];

    await expect(
      createTestPiSession({
        sessionId: 'session-bad-model-2',
        sessionWorkDir: '/sandbox/bad-model-2',
        settings: { model: 'totally/unrelated' },
      }),
    ).rejects.toThrow(/Unknown model "totally\/unrelated"[^?]*$/);
  });

  it('rejects an extension tool that collides with an adapter tool', async () => {
    piMock.extensions = [{ tools: new Map([['weather', {}]]) }];
    piMock.session = createPiAgentSession();

    const session = await createTestPiSession({
      sessionId: 'session-collision',
      sessionWorkDir: '/sandbox/collision',
    });

    await expect(
      session.doPromptTurn({
        prompt: 'go',
        tools: [{ name: 'weather' }],
        emit: vi.fn(),
      }),
    ).rejects.toThrow(/"weather" collides/);

    await session.doDestroy();
  });

  it('rejects an extension tool named after the synthetic fileChange tool', async () => {
    piMock.extensions = [{ tools: new Map([['fileChange', {}]]) }];
    piMock.session = createPiAgentSession();

    const session = await createTestPiSession({
      sessionId: 'session-file-change-collision',
      sessionWorkDir: '/sandbox/file-change-collision',
    });

    await expect(
      session.doPromptTurn({ prompt: 'go', tools: [], emit: vi.fn() }),
    ).rejects.toThrow(PiExtensionError);
    expect(piMock.session.prompt).not.toHaveBeenCalled();

    await session.doDestroy();
  });

  it('delivers a between-turn compaction once, on the next turn', async () => {
    const listeners: ((event: unknown) => void)[] = [];
    piMock.session = createPiAgentSession({
      subscribe: vi.fn((listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => {};
      }),
    });
    const session = await createTestPiSession({
      sessionId: 'session-compaction-between-turns',
      sessionWorkDir: '/sandbox/work-compaction-between-turns',
    });
    const first = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await first.done;

    // A manual `ctx.compact()` between turns ends after the turn's emit
    // channel is gone.
    for (const listener of listeners) {
      listener({
        type: 'compaction_end',
        reason: 'manual',
        result: { summary: 'earlier work', tokensBefore: 1200 },
      });
    }
    const compactionParts = (emit: ReturnType<typeof vi.fn>) =>
      emit.mock.calls.filter(([part]) => part.type === 'compaction');

    const secondEmit = vi.fn();
    const second = await session.doPromptTurn({
      prompt: 'next',
      tools: [],
      emit: secondEmit,
    });
    await second.done;
    expect(compactionParts(secondEmit)).toEqual([
      [
        {
          type: 'compaction',
          trigger: 'manual',
          summary: 'earlier work',
          tokensBefore: 1200,
        },
      ],
    ]);
    expect(secondEmit.mock.calls[0]?.[0]).toEqual({ type: 'stream-start' });

    const thirdEmit = vi.fn();
    const third = await session.doPromptTurn({
      prompt: 'again',
      tools: [],
      emit: thirdEmit,
    });
    await third.done;
    expect(compactionParts(thirdEmit)).toEqual([]);
    await session.doDestroy();
  });

  it('emits session_shutdown to extensions before disposing', async () => {
    const events: unknown[] = [];
    const dispose = vi.fn(() => {
      events.push('dispose');
    });
    piMock.session = createPiAgentSession({
      dispose,
      extensionRunner: {
        hasHandlers: vi.fn((name: string) => name === 'session_shutdown'),
        emit: vi.fn(async (event: unknown) => {
          events.push(event);
        }),
      },
    });

    const session = await createTestPiSession({
      sessionId: 'session-shutdown',
      sessionWorkDir: '/sandbox/shutdown',
    });
    const control = await session.doPromptTurn({
      prompt: 'go',
      tools: [],
      emit: vi.fn(),
    });
    await control.done;

    await session.doStop();

    expect(events).toEqual([
      { type: 'session_shutdown', reason: 'quit' },
      'dispose',
    ]);
  });

  it('caps parked sessions and destroys the oldest on overflow', async () => {
    const disposes: ReturnType<typeof vi.fn>[] = [];
    const sessions: HarnessV1Session[] = [];
    // Session ids name host mirror directories under the shared tmpdir, so
    // concurrent runs of this suite must not share them.
    const park = `park-${randomUUID()}`;

    // Park cap + 1 sessions, each with a live turn (never-resolving prompt).
    for (let i = 0; i < 9; i++) {
      const dispose = vi.fn();
      disposes.push(dispose);
      piMock.session = createPiAgentSession({
        dispose,
        prompt: vi.fn(() => new Promise(() => {})),
      });

      const session = await createTestPiSession({
        sessionId: `${park}-${i}`,
        sessionWorkDir: `/sandbox/${park}-${i}`,
      });
      sessions.push(session);
      await session.doPromptTurn({ prompt: 'go', tools: [], emit: vi.fn() });
      await session.doDetach();
    }

    // The 9th park evicts and destroys the oldest parked session (cap = 8).
    await vi.waitFor(() => expect(disposes[0]).toHaveBeenCalledTimes(1));
    expect(disposes[1]).not.toHaveBeenCalled();
    expect(disposes[8]).not.toHaveBeenCalled();

    // A still-parked session still resumes in-process (same live closures).
    const resumed = await createPiSession({
      sessionId: `${park}-1`,
      sandboxSession: createSandboxSession(),
      sessionWorkDir: `/sandbox/${park}-1`,
      settings: {},
      isResume: true,
    });
    expect(resumed.doStop).toBe(sessions[1]!.doStop);

    // Cleanup: release everything this test parked.
    for (const session of sessions.slice(1)) {
      await session.doDestroy();
    }
  });
});

interface RuntimeRequestOptions {
  transport?: string;
  onResponse?: (response: {
    status: number;
    headers: Record<string, string>;
  }) => void;
}

/** A provider stream that answers at once, as the gate expects. */
function replyingStream() {
  const stream = createAssistantMessageEventStream();
  const message = {
    role: 'assistant',
    content: [],
    api: 'x',
    provider: 'p',
    model: 'm',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: 'done', reason: 'stop', message } as never);
  });
  return stream;
}

async function executeBuiltinTool(input: {
  sandbox: HarnessV1NetworkSandboxSession;
  name: string;
  params: Record<string, unknown>;
}): Promise<string> {
  piMock.session = createPiAgentSession();
  const session = await createTestPiSession({
    sessionId: `session-builtin-${input.name}`,
    sandboxSession: input.sandbox,
    sessionWorkDir: '/sandbox/work-builtin',
  });
  const control = await session.doPromptTurn({
    prompt: 'go',
    tools: [],
    emit: vi.fn(),
  });
  await control.done;
  const tool = piMock.customTools.find(tool => tool.name === input.name);
  if (!tool) throw new Error(`Expected ${input.name} tool.`);
  const result = await tool.execute(
    'tool-builtin',
    input.params,
    undefined,
    undefined,
    undefined as never,
  );
  await session.doDestroy();
  const part = result.content[0];
  if (result.content.length !== 1 || part?.type !== 'text') {
    throw new Error('Expected a single text part.');
  }
  return part.text;
}

async function executeUserTool(output: unknown): Promise<string> {
  const toolStarted = createDeferred<void>();
  let resolvedToolResult: { content: { type: string; text?: string }[] } = {
    content: [],
  };
  const prompt = vi.fn(async () => {
    const tool = piMock.customTools.find(tool => tool.name === 'emit');
    if (!tool) throw new Error('Expected emit tool.');
    const toolResultPromise = tool.execute(
      'tool-user',
      {},
      undefined,
      undefined,
      undefined as never,
    );
    toolStarted.resolve();
    resolvedToolResult = await toolResultPromise;
  });
  piMock.session = createPiAgentSession({ prompt });
  const session = await createTestPiSession({
    sessionId: 'session-user-tool-cap',
    sessionWorkDir: '/sandbox/work-user-tool-cap',
  });
  const control = await session.doPromptTurn({
    prompt: 'go',
    tools: [{ name: 'emit' }] as HarnessV1ToolSpec[],
    emit: vi.fn(),
  });
  await toolStarted.promise;
  await control.submitToolResult({ toolCallId: 'tool-user', output });
  await control.done;
  await session.doDestroy();
  const part = resolvedToolResult.content[0];
  if (resolvedToolResult.content.length !== 1 || part?.type !== 'text') {
    throw new Error('Expected a single text part.');
  }
  return part.text ?? '';
}

describe('loadPiCodingAgent', () => {
  it('imports Pi once and retries after a failed import', async () => {
    // A fresh module instance: the one imported above already loaded Pi.
    vi.resetModules();
    let imports = 0;
    vi.doMock('@earendil-works/pi-coding-agent', () => {
      imports += 1;
      if (imports === 1) {
        throw new Error('pi-coding-agent is not installed');
      }
      return { getAgentDir: () => '/agent-dir' };
    });
    const { loadPiCodingAgent } = await import('./pi-session');

    // vitest wraps factory errors, so only the rejection itself is checked.
    await expect(loadPiCodingAgent()).rejects.toThrow();
    expect(imports).toBe(1);

    // The rejection is not cached, so the package is retried once installed.
    const first = loadPiCodingAgent();
    const second = loadPiCodingAgent();
    expect(second).toBe(first);
    expect((await first).getAgentDir()).toBe('/agent-dir');
    expect(imports).toBe(2);
  });
});

function createTestPiSession(overrides: Partial<CreatePiSessionInput> = {}) {
  return createPiSession({
    sessionId: 'session-1',
    sandboxSession: overrides.sandboxSession ?? createSandboxSession(),
    sessionWorkDir: '/sandbox/work',
    settings: {},
    isResume: false,
    ...overrides,
  });
}

function createPiAgentSession(
  overrides: Record<string, unknown> = {},
): AgentSession {
  return {
    abort: vi.fn(async () => {}),
    compact: vi.fn(async () => {}),
    dispose: vi.fn(),
    extensionRunner: {
      hasHandlers: vi.fn(() => false),
      emit: vi.fn(async () => {}),
    },
    getAllTools: vi.fn(() => []),
    getSessionStats: () => ({
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    prompt: vi.fn(async () => {}),
    setActiveToolsByName: vi.fn(),
    steer: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    ...overrides,
  } as unknown as AgentSession;
}

/**
 * Drive one prompt turn whose Pi session publishes `events` to every
 * subscriber (in order) before `prompt()` resolves, and return the stream
 * parts the turn emitted.
 */
async function runTurnWithPiEvents(
  events: ReadonlyArray<Record<string, unknown>>,
): Promise<Array<{ type: string; [key: string]: unknown }>> {
  const listeners = new Set<(event: unknown) => void>();
  piMock.session = createPiAgentSession({
    subscribe: (callback: (event: unknown) => void) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    prompt: vi.fn(async () => {
      for (const event of events) {
        for (const listener of listeners) listener(event);
      }
    }),
  });
  const session = await createTestPiSession({ sessionId: 'session-pi-events' });
  const emit = vi.fn();
  const control = await session.doPromptTurn({ prompt: 'go', tools: [], emit });
  await control.done;
  await session.doDestroy();
  return emit.mock.calls.map(
    ([part]) => part as { type: string; [key: string]: unknown },
  );
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
