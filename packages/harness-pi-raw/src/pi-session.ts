/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import type {
  AgentSession,
  AgentToolResult,
  CreateModelRuntimeOptions,
  ExtensionFactory,
  ModelRuntime,
  ResourceLoader,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
// Named imports, because the `Type` namespace puts all of TypeBox in the bundle.
import {
  Boolean as BooleanType,
  Number as NumberType,
  Object as ObjectType,
  Optional,
  String as StringType,
  Unsafe,
} from 'typebox';
import type {
  HarnessV1ContinueTurnOptions,
  HarnessV1ContinueTurnState,
  HarnessV1PromptControl,
  HarnessV1PromptTurnOptions,
  HarnessV1NetworkSandboxSession,
  HarnessV1ResumeSessionState,
  HarnessV1Session,
  HarnessV1StreamPart,
  HarnessV1ToolSpec,
} from '@ai-sdk/harness';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { resolvePiAuth, type PiAuthOptions } from './pi-auth';
import {
  installProviderRequestCheck,
  installProviderRequestDefaults,
  installProviderRequestGate,
  type PiProviderRequestGate,
  type PiProviderRequestEvent,
  type PiProviderResponse,
} from './pi-provider-gate';
import { installCwdInUserMessages } from './pi-cwd-prompt';
import {
  emitObservation,
  engineObservation,
  type PiEngineEvent,
} from './pi-telemetry';
import {
  getPiTerminalError,
  parseNativeEvent,
  streamedToolCall,
  type PiSessionEvent,
} from './pi-events';
import { HARNESS_ID } from './pi-harness-id';
import { createPiModelResolver } from './pi-model-resolver';
import type { PiFileMutations } from './pi-file-mutations';
import {
  createPiSeededFiles,
  mirrorNewWorkspace,
  type PiNewWorkspace,
  type PiSeededFiles,
} from './pi-new-workspace';
import { trimCompactedToolResults } from './pi-journal-trim';
import { createPiPathMapper, isInsidePath } from './pi-paths';
import { createPiRemoteOps, type PiRemoteOps } from './pi-remote-ops';
import {
  persistSessionFileToSandbox,
  pullSessionFileFromSandbox,
} from './pi-resume-state';
import {
  createPiTranslatorState,
  keepHostToolResult,
  translatePiEvent,
  type PiTranslatorState,
} from './pi-translate';
import {
  cachesWholeBlocks,
  extensionsOnlyConfigureProviders,
  insertPriorTurns,
  priorTurnsFit,
  type PiPriorTurns,
} from './pi-prior-turns';
import {
  isToolContent,
  MAX_IMAGE_BYTES,
  toPiToolResultContent,
  type ToolContentImageMediaType,
} from './tool-content';
import {
  extractUserText,
  frameInstructions,
  serializeToolOutput,
} from './pi-utils';
import { PiWorkspaceVfs } from './pi-workspace-vfs';
import {
  hostWorkspaceHasPiConfig,
  syncHostWorkspaceFromSandbox,
} from './pi-workspace-mirror';
import {
  acquireEmptyResourceLoader,
  PiSharedResourceLoaderView,
} from './pi-shared-resource-loader';

/*
 * Pi runs in this Node process, not behind an attachable in-sandbox bridge.
 * During a tool approval pause the Pi turn is still alive and blocked on the
 * custom tool promise, so detach must park that live session for the next
 * same-process resume instead of stopping it and resolving the promise as an
 * error. Cross-process resume still falls back to the persisted session file.
 */
const parkedPiSessions = new Map<string, PiHarnessSession>();

/*
 * Parked sessions hold live resources (VFS mount, host tmpdir, live Pi
 * session), so a session that is never resumed would otherwise leak for the
 * process lifetime. Cap the park and evict + destroy the oldest entry on
 * overflow; the Map's insertion order is the LRU order (re-parking
 * re-inserts).
 */
const MAX_PARKED_PI_SESSIONS = 8;

/*
 * `@ai-sdk/harness` reports `file-change` stream parts as a synthetic tool
 * under this name and the agent consumes its results as workspace events, so
 * an extension tool with the same name would have its results swallowed.
 */
const FILE_CHANGE_TOOL_NAME = 'fileChange';

/**
 * Normalized snapshot of Pi's cumulative session counters. `costUsd` is the
 * as-if-API dollar amount Pi derives from its models.dev-based catalog; it is
 * `0` for models the catalog does not price.
 */
function snapshotStats(session: AgentSession): PiSessionUsageTotals {
  const stats = session.getSessionStats();
  return {
    inputTokens: stats.tokens.input,
    outputTokens: stats.tokens.output,
    cacheReadTokens: stats.tokens.cacheRead,
    cacheWriteTokens: stats.tokens.cacheWrite,
    costUsd: stats.cost ?? 0,
  };
}

/**
 * Cumulative usage a session instance's turns have consumed, summed from Pi's
 * own session stats. Pi pairs token counts and catalog-priced cost atomically
 * on every recorded assistant message, so these totals survive completion
 * paths where per-part stream metadata is dropped (errors, aborts, synthetic
 * harness finishes).
 */
export interface PiSessionUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

/** Opaque per-session usage source attached to Pi harness sessions. */
export const PI_SESSION_USAGE_TOTALS: unique symbol = Symbol(
  'runcell.pi.session-usage-totals',
);

interface PiSessionUsageSource {
  readonly [PI_SESSION_USAGE_TOTALS]: () => PiSessionUsageTotals;
}

/*
 * Hands a parked, same-process session the resuming run's provider gate.
 * Returns false when the session cannot honor the gate (it was built
 * ungated), so the caller cold-starts instead of running unadmitted.
 */
const PI_REPLACE_PROVIDER_GATE: unique symbol = Symbol(
  'runcell.pi.replace-provider-gate',
);

interface PiProviderGateTarget {
  readonly [PI_REPLACE_PROVIDER_GATE]: (
    gate: PiProviderRequestGate | undefined,
    onRequest: PiSessionSettings['onProviderRequest'],
    onEngineEvent: PiSessionSettings['onEngineEvent'],
    onResponse: PiSessionSettings['onProviderResponse'],
    onTextDropped: PiSessionSettings['onTextDropped'],
  ) => boolean;
}

const PI_UNFINISHED_TURN: unique symbol = Symbol('runcell.pi.unfinished-turn');

interface PiTurnSource {
  readonly [PI_UNFINISHED_TURN]: () => Promise<void> | undefined;
}

/**
 * Settles when the Pi turn of this session ends; undefined when no turn is
 * running. Destroying a session does not end its turn: an extension tool that
 * ignores the abort keeps running in this process.
 */
export function getUnfinishedPiTurn(session: object): Promise<void> | undefined {
  return (session as Partial<PiTurnSource>)[PI_UNFINISHED_TURN]?.();
}

type PiHarnessSession = HarnessV1Session &
  PiTurnSource &
  PiSessionUsageSource &
  PiProviderGateTarget;

/**
 * Read cumulative usage recorded for this exact Pi session instance. Callers
 * snapshot at a boundary (e.g. run start) and diff against a later read for an
 * authoritative interval delta. Returns a copy, or `undefined` for sessions
 * not created by this adapter.
 */
export function getPiSessionUsageTotals(
  source: object,
): PiSessionUsageTotals | undefined {
  const accessor = (source as Partial<PiSessionUsageSource>)[
    PI_SESSION_USAGE_TOTALS
  ];
  return typeof accessor === 'function' ? accessor() : undefined;
}

function accumulateSessionUsageTotals(
  totals: PiSessionUsageTotals,
  start: PiSessionUsageTotals,
  end: PiSessionUsageTotals,
): void {
  for (const key of Object.keys(totals) as (keyof PiSessionUsageTotals)[]) {
    totals[key] += Math.max(0, end[key] - start[key]);
  }
}

/*
 * Concurrent runs sharing a caller-owned sandbox share a pinned session id, so
 * the id alone cannot address a parked session. The per-session journal file
 * name disambiguates; a pre-first-turn park has no journal yet and keys on the
 * id alone, matching the empty resume descriptor it hands back.
 */
function parkKey(
  sessionId: string,
  sessionFileName: string | undefined,
): string {
  return `${sessionId}\n${sessionFileName ?? ''}`;
}

function parkPiSession(key: string, session: PiHarnessSession): void {
  parkedPiSessions.delete(key);
  parkedPiSessions.set(key, session);
  while (parkedPiSessions.size > MAX_PARKED_PI_SESSIONS) {
    const [oldestId, oldest] = parkedPiSessions.entries().next().value!;
    parkedPiSessions.delete(oldestId);
    // Best-effort teardown: eviction must not fail the park that caused it.
    void Promise.resolve(oldest.doDestroy()).catch(() => {});
  }
}

export const PI_SILENT_TURN_ABORT_REASON = Symbol.for(
  'runcell.pi.silent-turn-abort',
);

/**
 * An explicitly supplied Pi extension failed to load. Fatal by design: a
 * partially loaded extension set (e.g. an auth or provider extension) must
 * fail the session before any model request is attempted.
 */
export class PiExtensionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PiExtensionError';
  }
}

/*
 * Extensions with `session_shutdown` handlers hold long-lived resources
 * (timers, sockets, watchers). Pi's plain `session.dispose()` does not emit
 * that event — its higher-level runtime does — so this adapter emits it on
 * every teardown path. Best-effort: a throwing handler must not block
 * teardown.
 */
async function emitPiSessionShutdown(
  session: AgentSession | undefined,
  reason: 'quit' | 'reload',
): Promise<void> {
  if (!session) return;
  try {
    if (session.extensionRunner.hasHandlers('session_shutdown')) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason });
    }
  } catch {
    // Teardown must proceed even if an extension shutdown handler throws.
  }
}

/*
 * Runs sharing a pinned session id also share one host mirror tree
 * (`hostRoot`). Lease-count it so the first run to finish cannot delete it out
 * from under the others; the last release removes it from disk. A lease taken
 * while that removal is still running must wait for it before it populates
 * the tree again, or the removal deletes the new run's mirror.
 *
 * `mirrorVersion` counts changes to the shared workspace mirror. A session
 * whose own sync finds nothing to copy may still have to reload, because
 * another session copied the change first.
 */
interface HostRootState {
  leases: number;
  mirrorVersion: number;
}
const hostRootStates = new Map<string, HostRootState>();

/**
 * Part of every host directory. The last session of a process removes its
 * directory, and another process can have a session with the same id.
 */
const PROCESS_ID = randomUUID().slice(0, 8);

/** Exported for testing. */
export function hostRootFor(sessionId: string): string {
  // Path-separator characters would otherwise turn a session id like
  // `2026-05-29T17:54:27` into a sub-directory tree on disk.
  const safeSessionId = sessionId.replace(/[\\/: ]/g, '-');
  return path.join(
    tmpdir(),
    'ai-sdk-harness',
    'pi',
    `${safeSessionId}-${PROCESS_ID}`,
  );
}
const hostRootRemovals = new Map<string, Promise<void>>();

/*
 * Orders the file edits of all sessions in this process. Not part of
 * `HostRootState`: runs with one session id can use separate sandboxes, and a
 * write in progress can outlive the last lease.
 */
const fileMutations: PiFileMutations = new Map();

function acquireHostRootLease(hostRoot: string): {
  state: HostRootState;
  ready: Promise<void>;
  release: () => Promise<void>;
} {
  const state = hostRootStates.get(hostRoot) ?? { leases: 0, mirrorVersion: 0 };
  hostRootStates.set(hostRoot, state);
  state.leases += 1;
  const ready =
    hostRootRemovals.get(hostRoot)?.catch(() => {}) ?? Promise.resolve();
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    state.leases -= 1;
    if (state.leases > 0) return;
    hostRootStates.delete(hostRoot);
    const removal = rm(hostRoot, { recursive: true, force: true });
    hostRootRemovals.set(hostRoot, removal);
    try {
      await removal;
    } finally {
      if (hostRootRemovals.get(hostRoot) === removal) {
        hostRootRemovals.delete(hostRoot);
      }
    }
  };
  return { state, ready, release };
}

/**
 * Whether a discovered resource path belongs to the session workspace — either
 * the sandbox-side working directory the model sees (`sessionWorkDir`) or its
 * host-side mirror (`hostWorkDir`).
 */
function isWithinWorkspace(
  candidate: string,
  sessionWorkDir: string,
  hostWorkDir: string,
): boolean {
  return (
    isInsidePath(sessionWorkDir, candidate) ||
    isInsidePath(hostWorkDir, candidate)
  );
}

const PI_NATIVE_BUILTIN_NAMES = [
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
] as const;

const NATIVE_TO_COMMON: Readonly<Record<string, string>> = {
  find: 'glob',
};

/**
 * pi-ai's `CredentialStore` contract, extracted from `ModelRuntime.create`
 * options so downstream packages type against Pi's SDK surface without a
 * direct `@earendil-works/pi-ai` dependency.
 */
export type PiCredentialStore = NonNullable<
  CreateModelRuntimeOptions['credentials']
>;

export type PiThinkingLevel =
  'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export type PiTransport = 'auto' | 'sse' | 'websocket';

export interface PiSessionSettings {
  readonly auth?: PiAuthOptions;
  readonly model?: string;
  readonly thinkingLevel?: PiThinkingLevel;
  /**
   * Preferred provider transport, for providers that have more than one.
   * Applied to every request of the session's runtime, including compaction
   * and summaries. Pi's default is 'auto'.
   */
  readonly transport?: PiTransport;
  /** Milliseconds a provider HTTP request may stay idle before Pi aborts it. */
  readonly httpIdleTimeoutMs?: number;
  /** Cache/session identity for fresh Pi journals only; resumes retain their id. */
  readonly providerSessionId?: string;
  /** `false` removes the text of tool results that a compaction replaced. */
  readonly keepCompactedToolResults?: boolean;

  /**
   * An earlier conversation to send as real turns before the first prompt of a
   * fresh session. The caller's prompt text must also contain that history: it
   * is sent instead when real turns would not save prompt cache cost on the
   * session's model (see {@link cachesWholeBlocks}), the history is too long
   * for it (see {@link priorTurnsFit}), or an extension could miss text in them
   * (see {@link extensionsOnlyConfigureProviders}). Resumed sessions ignore this.
   */
  readonly priorTurns?: PiPriorTurns;

  /**
   * Use a specific Pi agent directory instead of the adapter's isolated temp
   * directory. Point this at Pi's normal agent dir to reuse `auth.json`,
   * `models.json`, settings, and discovered resources intentionally.
   */
  readonly agentDir?: string;

  /**
   * Credential storage backing the adapter-created `ModelRuntime`. Use this
   * to keep secrets out of the agent-dir `auth.json` — e.g. runcell's shared
   * credential store.
   */
  readonly piCredentials?: PiCredentialStore;

  /** Replaces the sections Pi appends to its system prompt; none by default. */
  readonly appendSystemPromptOverride?: (sections: string[]) => string[];

  /**
   * State the working directory in the user messages instead of the system
   * prompt. For sessions whose directory is new every time, which would
   * otherwise miss the provider's prompt cache on every request.
   */
  readonly cwdInUserMessages?: boolean;

  readonly extensionFactories?: ReadonlyArray<ExtensionFactory>;

  /**
   * Config and skill files read from the sandbox at once for the host mirror.
   * Default: 1.
   */
  readonly maxConcurrentReads?: number;

  /**
   * Set only when the workspace starts empty and the sandbox setup writes
   * exactly this. The session then starts without a sandbox operation, and the
   * first one waits for the sandbox.
   */
  readonly newWorkspace?: PiNewWorkspace;

  /** Activate every registered Pi tool after the raw SDK session starts. */
  readonly activateAllExtensionTools?: boolean;

  /**
   * Let the grep tool search the first files alone and skip the rest when they
   * fill its limit. Set it only when the sandbox runs just-bash's own grep: the
   * result depends on that grep's file order.
   */
  readonly stopGrepEarly?: boolean;

  /**
   * Called each time a builtin tool is about to use the sandbox. A `read` that
   * the host answers from a seeded file does not use it.
   */
  readonly onSandboxUse?: () => void;

  /**
   * Admission gate for every provider request in the session. Cache warming
   * is turned off, so background requests take no slots.
   */
  readonly providerRequestGate?: PiProviderRequestGate;
  /** Content-free, best-effort observations. */
  readonly onProviderRequest?: (event: PiProviderRequestEvent) => void;
  readonly onEngineEvent?: (event: PiEngineEvent) => void;
  /**
   * Status and headers of every provider response of the session's runtime,
   * including compaction and summaries, before the body is read. Best-effort;
   * not every transport reports responses.
   */
  readonly onProviderResponse?: (response: PiProviderResponse) => void;
  /**
   * Called when a request failed after it streamed text and Pi is about to
   * repeat it, with the ids of the text parts it streamed. `replace` lets Pi
   * go on: the host leaves these parts out, and the next answer takes their
   * place. `fail` ends the turn with the error before another request.
   * Defaults to `fail`.
   */
  readonly onTextDropped?: (textIds: readonly string[]) => 'replace' | 'fail';
}

export interface CreatePiSessionInput {
  readonly sessionId: string;
  /**
   * Since @ai-sdk/harness 1.0.124 the framework may hand over a plain sandbox
   * session without the network surface. Only `restricted()` is network-only.
   */
  readonly sandboxSession:
    HarnessV1NetworkSandboxSession | Experimental_SandboxSession;
  readonly sessionWorkDir: string;
  readonly settings: PiSessionSettings;
  readonly isResume: boolean;
  readonly resumeSessionFileName?: string;
  readonly abortSignal?: AbortSignal;
}

interface HostToolResult {
  readonly output: unknown;
  readonly isError: boolean;
}

/*
 * Result of every host tool call whose id another running call shares: the
 * host's results are keyed by id, so none of them can be matched to its call.
 */
const DUPLICATE_TOOL_CALL_RESULT: HostToolResult = {
  output: { error: 'duplicate tool call id' },
  isError: true,
};

interface PendingToolResult {
  resolve: (value: HostToolResult) => void;
}

/**
 * Up to five candidate ids for an unresolved model. Matches on the last path
 * segment in both directions (so a truncated or over-typed id still finds
 * `gpt-5.6*` entries), then falls back to same-provider entries when the id
 * was provider-qualified. Formatted as an error-message suffix; empty when
 * the catalog has nothing close.
 */
function formatModelSuggestions(
  modelRuntime: ModelRuntime,
  unresolvedId: string,
): string {
  let models: ReturnType<ModelRuntime['getModels']>;
  try {
    models = modelRuntime.getModels();
  } catch {
    return '';
  }

  const needle = (unresolvedId.split('/').pop() ?? unresolvedId).toLowerCase();
  const providerSegment = unresolvedId.includes('/')
    ? unresolvedId.slice(0, unresolvedId.indexOf('/')).toLowerCase()
    : undefined;

  const commonPrefixLength = (a: string, b: string): number => {
    const max = Math.min(a.length, b.length);
    let i = 0;
    while (i < max && a[i] === b[i]) i += 1;
    return i;
  };

  /*
   * Score each catalog entry by its longest shared prefix with the typo'd
   * last segment (id or display name, case-insensitive). A prefix of ≥ 4
   * characters keeps `gpt-5.6-lunna` → `gpt-5.6-luna` while dropping
   * unrelated ids; same-provider entries get a floor score so a qualified id
   * with no close match still lists that provider's catalog.
   */
  const scored: { qualified: string; score: number }[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    const qualified = `${model.provider}/${model.id}`;
    if (seen.has(qualified)) continue;
    seen.add(qualified);
    const prefixScore = Math.max(
      commonPrefixLength(model.id.toLowerCase(), needle),
      commonPrefixLength(model.name.toLowerCase(), needle),
    );
    const sameProvider = model.provider.toLowerCase() === providerSegment;
    const score = prefixScore >= 4 ? prefixScore : sameProvider ? 1 : 0;
    if (score > 0) scored.push({ qualified, score });
  }

  const candidates = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(entry => entry.qualified);

  return candidates.length > 0
    ? ` Did you mean: ${candidates.join(', ')}?`
    : '';
}

/** Returns the paths of the extensions that registered a provider. */
function applyPendingProviderRegistrations({
  resourceLoader,
  modelRuntime,
}: {
  resourceLoader: ResourceLoader;
  modelRuntime: ModelRuntime;
}): Set<string> {
  const extensionsResult = resourceLoader.getExtensions();
  const pendingRegistrations = [
    ...extensionsResult.runtime.pendingProviderRegistrations,
  ];

  for (const { name, config, extensionPath } of pendingRegistrations) {
    try {
      modelRuntime.registerProvider(name, config);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Extension "${extensionPath}" error: ${message}`);
    }
  }

  extensionsResult.runtime.pendingProviderRegistrations = [];
  return new Set(pendingRegistrations.map(({ extensionPath }) => extensionPath));
}

type PiCodingAgentModule = typeof import('@earendil-works/pi-coding-agent');

let piCodingAgentModule: Promise<PiCodingAgentModule> | undefined;

/**
 * Pi's engine is ~1.4 s CPU and ~1500 modules to load, and only sessions
 * need it, so it is imported on the first session instead of at import time.
 * A rejected load is not cached: the next session retries the import.
 */
export function loadPiCodingAgent(): Promise<PiCodingAgentModule> {
  piCodingAgentModule ??= import('@earendil-works/pi-coding-agent').catch(
    (error: unknown) => {
      piCodingAgentModule = undefined;
      throw error;
    },
  );
  return piCodingAgentModule;
}

export async function createPiSession(
  input: CreatePiSessionInput,
): Promise<HarnessV1Session> {
  const pi = await loadPiCodingAgent();
  const {
    createAgentSession,
    DefaultResourceLoader,
    defineTool,
    ModelRuntime,
    SessionManager,
    SettingsManager,
  } = pi;
  if (input.isResume) {
    const key = parkKey(input.sessionId, input.resumeSessionFileName);
    const parkedSession = parkedPiSessions.get(key);
    if (
      parkedSession &&
      !parkedSession[PI_REPLACE_PROVIDER_GATE](
        input.settings.providerRequestGate,
        input.settings.onProviderRequest,
        input.settings.onEngineEvent,
        input.settings.onProviderResponse,
        input.settings.onTextDropped,
      )
    ) {
      // Built without a gate; it cannot admit this run's requests.
      parkedPiSessions.delete(key);
      await Promise.resolve(parkedSession.doDestroy()).catch(() => {});
    } else if (parkedSession) {
      parkedPiSessions.delete(key);
      Object.defineProperty(parkedSession, 'isResume', {
        value: true,
        configurable: true,
        enumerable: true,
      });
      return parkedSession;
    }
  }

  // Totals belong to this concrete adapter session. A cold replay gets a new
  // zero baseline even when another live session has the same public id;
  // parked same-process resumes return the original object and closure above.
  const sessionUsageTotals: PiSessionUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };

  // Host-side mirror layout under tmpdir.
  const hostRoot = hostRootFor(input.sessionId);
  const hostWorkDir = path.join(hostRoot, 'workspace');
  const hostAgentDir = input.settings.agentDir
    ? path.resolve(input.settings.agentDir)
    : path.join(hostRoot, 'agent');
  // Live sessions can share `hostRoot` and continue copies of one journal, so
  // each one appends to its own.
  const liveSessionId = randomUUID();
  const hostSessionDir = path.join(hostRoot, 'sessions', liveSessionId);
  const {
    state: hostRootState,
    ready: hostRootReady,
    release: releaseHostRoot,
  } =
    acquireHostRootLease(hostRoot);
  const releaseHostDirs = async () => {
    try {
      await rm(hostSessionDir, { recursive: true, force: true });
    } finally {
      await releaseHostRoot();
    }
  };
  // Read per request: a parked session can be handed a new run's gate.
  const gateHolder = {
    current: input.settings.providerRequestGate,
    onRequest: input.settings.onProviderRequest,
    onEngineEvent: input.settings.onEngineEvent,
    onResponse: input.settings.onProviderResponse,
    onTextDropped: input.settings.onTextDropped,
  };

  // Pi runs in this host process but must behave as though it lives in the
  // sandbox workspace: its working directory is the real `sessionWorkDir`
  // (where `setup()` clones and where the sandbox-backed tools operate), so the
  // paths Pi advertises to the model — most notably the "Current working
  // directory" line in its system prompt — resolve inside the sandbox. The
  // workspace VFS maps that sandbox path to the host-side mirror so Pi's own
  // `fs`-based resource loading (`.pi/`, `AGENTS.md`) still works on the host.
  // `sessionWorkDir` is a sandbox path (e.g. `/vercel/sandbox/...`) that does
  // not exist on the host, so it is a safe, collision-free VFS mount point.
  const sessionWorkDir = input.sessionWorkDir;
  const { newWorkspace } = input.settings;

  const sandbox =
    'restricted' in input.sandboxSession
      ? input.sandboxSession.restricted()
      : input.sandboxSession;

  // Constructed up front (the mount happens mid-acquisition below) so a
  // failed init can always unwind the process-global fs patches a partial
  // acquisition may have installed.
  const workspaceVfs = new PiWorkspaceVfs();

  const syncHostWorkspace = () =>
    syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir: input.sessionWorkDir,
      hostWorkDir,
      ...(input.settings.maxConcurrentReads !== undefined
        ? { maxConcurrentReads: input.settings.maxConcurrentReads }
        : {}),
      onChange: () => {
        hostRootState.mirrorVersion += 1;
      },
    });
  // The mirror version Pi's resources were last loaded from. Recorded only
  // after a reload succeeds, so a failed one is retried on the next turn.
  let loadedMirrorVersion = hostRootState.mirrorVersion;

  const acquireSessionResources = async () => {
    await hostRootReady;
    await mkdir(hostWorkDir, { recursive: true });
    await mkdir(hostAgentDir, { recursive: true });
    await mkdir(hostSessionDir, { recursive: true });

    // On resume: pull the Pi session file out of the sandbox into the fresh
    // host mirror so SessionManager.open can read it.
    let resumeSessionFilePath: string | undefined;
    if (input.isResume && input.resumeSessionFileName) {
      resumeSessionFilePath = await pullSessionFileFromSandbox({
        sandbox: newWorkspace
          ? {
              readBinaryFile: () =>
                Promise.resolve(newWorkspace.journal ?? null),
            }
          : sandbox,
        sessionWorkDir: input.sessionWorkDir,
        hostSessionDir,
        sessionFileName: input.resumeSessionFileName,
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      });
    }

    // Snapshot sandbox state into the host mirror BEFORE the VFS goes live so
    // Pi sees the workspace as soon as it boots.
    if (newWorkspace) await mirrorNewWorkspace(newWorkspace, hostWorkDir);
    else await syncHostWorkspace();
    loadedMirrorVersion = hostRootState.mirrorVersion;

    // Mount only the workspace: the model's view of the workspace lives at
    // `sessionWorkDir` and is backed by `hostWorkDir`. The agent and session
    // directories stay on the real host filesystem (below) — they are host-only
    // Pi state (auth, model registry, session journal) that must never surface
    // in the sandbox or the workspace mirror.
    workspaceVfs.mount(hostWorkDir, sessionWorkDir);

    const paths = createPiPathMapper({
      hostWorkDir,
      sandboxWorkDir: sessionWorkDir,
    });

    // Pi auth + model catalog are global to this Pi session. These live on the
    // real host filesystem (`hostAgentDir`), never in the sandbox/workspace.
    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(hostAgentDir, 'auth.json'),
      // The adapter's own agent dir never holds model files; `null` keeps Pi
      // from reading and writing its model store there for every provider.
      modelsPath: input.settings.agentDir
        ? path.join(hostAgentDir, 'models.json')
        : null,
      // runcell is a server library: do not make unrequested network calls,
      // mutate the caller's agentDir, or risk a 15-second startup stall.
      allowModelNetwork: false,
      ...(input.settings.piCredentials
        ? { credentials: input.settings.piCredentials }
        : {}),
    });
    if (
      input.settings.transport ||
      input.settings.httpIdleTimeoutMs !== undefined ||
      input.settings.onProviderResponse
    ) {
      installProviderRequestDefaults(modelRuntime, () => ({
        transport: input.settings.transport,
        timeoutMs: input.settings.httpIdleTimeoutMs,
        onResponse: gateHolder.onResponse,
      }));
    }
    if (
      input.settings.providerRequestGate ||
      input.settings.onProviderRequest
    ) {
      installProviderRequestGate(
        modelRuntime,
        () => gateHolder.current,
        () => gateHolder.onRequest,
      );
    }
    if (input.settings.cwdInUserMessages) {
      installCwdInUserMessages(modelRuntime);
    }
    const settingsManager = SettingsManager.inMemory();
    if (input.settings.providerRequestGate) {
      // Pi's cache warmer sends background requests through the model runtime,
      // where they would take slots of the gate.
      settingsManager.setCacheWarmingMode('off');
    }
    if (input.settings.httpIdleTimeoutMs !== undefined) {
      settingsManager.setHttpIdleTimeoutMs(input.settings.httpIdleTimeoutMs);
    }

    // Run-scoped env (for the model resolver's gateway routing).
    const resolverEnv = await resolvePiAuth(
      input.settings.auth,
      process.env,
      modelRuntime,
    );

    const extensionFactories = [...(input.settings.extensionFactories ?? [])];
    const appendSystemPromptOverride =
      input.settings.appendSystemPromptOverride ?? (() => []);
    // Pi runs in the host process: extensions, themes and prompt templates are
    // never discovered. `.pi/SYSTEM.md` and workspace skills still are.
    const createResourceLoader = (
      appendOverride: (sections: string[]) => string[],
    ) =>
      new DefaultResourceLoader({
        cwd: sessionWorkDir,
        agentDir: hostAgentDir,
        settingsManager,
        extensionFactories,
        noExtensions: true,
        noThemes: true,
        noPromptTemplates: true,
        skillsOverride: base => ({
          ...base,
          skills: base.skills.filter(skill =>
            isWithinWorkspace(skill.filePath, sessionWorkDir, hostWorkDir),
          ),
        }),
        appendSystemPromptOverride: appendOverride,
      });

    /*
     * The shared loader is empty, so a session may use it only when its own
     * would load nothing but context files from above the workspace: an
     * adapter-owned (empty) agent dir and no Pi config in the workspace
     * mirror. Extensions bind a loader to their session, so they keep it
     * private.
     */
    const useEmptyResourceLoader =
      extensionFactories.length === 0 &&
      input.settings.agentDir === undefined &&
      !(await hostWorkspaceHasPiConfig(hostWorkDir));

    let resourceLoader: ResourceLoader;
    if (useEmptyResourceLoader) {
      resourceLoader = new PiSharedResourceLoaderView(
        pi,
        await acquireEmptyResourceLoader(pi),
        {
          cwd: sessionWorkDir,
          agentDir: hostAgentDir,
          appendSystemPromptOverride,
          // The view applies the append override on top of either loader.
          createPrivateLoader: () => createResourceLoader(sections => sections),
          workspaceHasPiConfig: () => hostWorkspaceHasPiConfig(hostWorkDir),
        },
      );
    } else {
      resourceLoader = createResourceLoader(appendSystemPromptOverride);
      await resourceLoader.reload();
    }

    // Fail loudly when a supplied extension does not load. Silently continuing
    // without an auth/provider extension would run with the wrong credentials.
    const extensionErrors = resourceLoader.getExtensions().errors;
    if (extensionErrors.length > 0) {
      throw new PiExtensionError(
        `Pi extension failed to load: ${extensionErrors
          .map(({ path: extensionPath, error }) => `${extensionPath}: ${error}`)
          .join('; ')}`,
      );
    }

    const providerExtensionPaths = applyPendingProviderRegistrations({
      resourceLoader,
      modelRuntime,
    });

    const resolveModel = createPiModelResolver(modelRuntime, resolverEnv);
    // Resolve once: deterministic given the configured model. This is the Pi
    // `Model` object handed to `createAgentSession`.
    const resolvedModel = await resolveModel(input.settings.model);
    /*
     * A configured model id that fails to resolve must be a hard error.
     * Passing no `model` to `createAgentSession` silently falls back to the
     * agent dir's settings default (or Pi's own default), which sends traffic
     * to whatever model — and provider — the host happens to have configured.
     */
    if (input.settings.model && !resolvedModel) {
      throw new Error(
        `Unknown model "${input.settings.model}": no matching entry in Pi's ` +
          `model catalog.${formatModelSuggestions(
            modelRuntime,
            input.settings.model,
          )}`,
      );
    }

    return {
      resumeSessionFilePath,
      paths,
      modelRuntime,
      settingsManager,
      resourceLoader,
      providerExtensionPaths,
      resolvedModel,
    };
  };

  let acquired: Awaited<ReturnType<typeof acquireSessionResources>>;
  try {
    acquired = await acquireSessionResources();
  } catch (error) {
    // Unwind partial acquisition so a failed init leaves no process-global fs
    // patches or host tmpdir behind. A caller-supplied `agentDir` outside
    // `hostRoot` is intentionally left in place.
    workspaceVfs.unmount();
    await releaseHostDirs().catch(() => {});
    throw error;
  }
  const {
    resumeSessionFilePath,
    paths,
    modelRuntime,
    settingsManager,
    resourceLoader,
    providerExtensionPaths,
    resolvedModel,
  } = acquired;

  // Per-session mutable state we hold across prompts.
  const gated = input.settings.providerRequestGate !== undefined;
  const observed = gated || input.settings.onProviderRequest !== undefined;
  const wrapped =
    input.settings.transport !== undefined ||
    input.settings.onProviderResponse !== undefined;
  let piSession: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let lastToolsSignature: string | undefined;
  /*
   * The extension runtime last handed to a Pi session. Disposing that session
   * invalidates its runtime for good, and only `resourceLoader.reload()` makes
   * a new one, so the loader must reload before the next build.
   */
  let boundExtensionRuntime: object | undefined;
  /** The journal Pi appends to, and the name of its copy in the sandbox. */
  let hostSessionFile: string | undefined;
  let sessionFileName: string | undefined;
  let stopped = false;
  /*
   * `acquireSessionResources` just mirrored the sandbox workspace and loaded
   * Pi's resources, and nothing runs in the sandbox before the first turn, so
   * that turn skips the sync. Cleared once a turn starts: from then on a tool
   * may have written `.pi/`, `.agents/`, or `AGENTS.md`.
   */
  let mirrorFresh = true;
  /*
   * Whether anything can have changed the workspace in the sandbox. Until a
   * builtin tool uses the sandbox, a new one holds what the mirror got from the
   * host, and a sync would only make it start for nothing.
   */
  let sandboxUsed = newWorkspace === undefined;

  const seededFiles = createPiSeededFiles(
    newWorkspace?.files ?? [],
    paths.sandboxWorkDir,
  );
  /*
   * Set by `doSuspendTurn` before it aborts the in-flight host turn at a slice
   * boundary. The turn's catch settles silently when this is set, so the stream
   * closes cleanly (no spurious `error` chunk) — the next slice rerun-continues
   * from the persisted journal.
   */
  let suspending = false;
  /*
   * Set by the turn's abort handler when the host ends the turn with
   * `PI_SILENT_TURN_ABORT_REASON`. The structured-result tool raises it from
   * inside its own execute and the host submits that tool's result right
   * after, so waiting host tools must keep waiting instead of settling as
   * aborted, or the journal records the submission as a failed call. Parking
   * the session clears it: the run is over, so waiting edits must not start.
   */
  let silentAbort = false;
  /*
   * Instructions are prepended to the first user message of a fresh session
   * only. A resumed session already carried them in its original first
   * message (preserved in the persisted session file), so it starts "applied".
   */
  let instructionsApplied = input.isResume;
  const pendingToolResults = new Map<string, PendingToolResult>();
  /*
   * Pi emits `tool_execution_start` before it awaits the tool's `execute`,
   * and async `tool_call` extension hooks run in between. A host tool that
   * finishes in that window submits before anything is waiting; its result is
   * kept here, keyed by tool call id, until Pi asks for it or the call ends
   * without running.
   */
  const earlyToolResults = new Map<string, HostToolResult>();

  // Emit channel set at the start of every doPromptTurn and cleared on end.
  let currentEmit: ((part: HarnessV1StreamPart) => void) | undefined;
  let translatorState: PiTranslatorState | undefined;
  /** Text parts that the current response of the model streamed. */
  let attemptTextIds: string[] = [];
  let activeTurn: Promise<void> | undefined;
  /*
   * Compaction parts produced while no turn is active. Pi's `compact()` aborts
   * the current turn before it summarizes, so a manually triggered compaction
   * (and any compaction that lands between turns) emits its `compaction_end`
   * after `currentEmit` has been cleared. Buffer those parts and flush them on
   * the next turn's stream so the observation is not lost. Auto-compaction that
   * runs mid-turn still emits inline via `currentEmit`.
   */
  const pendingCompactionParts: HarnessV1StreamPart[] = [];

  const remoteOps = createPiRemoteOps({
    sandbox,
    paths,
    fileMutations,
    sandboxId:
      'id' in input.sandboxSession ? input.sandboxSession.id : hostRoot,
    settleOnAbort: () => !silentAbort,
    isStopped: () => stopped,
    stopGrepEarly: input.settings.stopGrepEarly === true,
    onFileChange: (event, relPath) => {
      currentEmit?.({ type: 'file-change', event, path: relPath });
    },
  });

  function settlePendingToolResults(reason: string): void {
    for (const pending of pendingToolResults.values()) {
      pending.resolve({ output: { error: reason }, isError: true });
    }
    pendingToolResults.clear();
    earlyToolResults.clear();
    translatorState?.activeHostToolCalls.clear();
  }

  function isDuplicateToolCall(toolCallId: string): boolean {
    return translatorState?.duplicateToolCallIds.has(toolCallId) ?? false;
  }

  /*
   * A call that ends without running (an extension hook blocked it) never
   * used the result the host submitted early; nothing of it may stay for a
   * later call with the same id, and the projection must show Pi's own
   * result. Runs before the end event is translated.
   */
  function dropUnusedEarlyToolResult(toolCallId: string): void {
    if (earlyToolResults.delete(toolCallId)) {
      translatorState?.hostToolResults.delete(toolCallId);
    }
  }

  function failDuplicateToolCall(toolCallId: string): void {
    earlyToolResults.delete(toolCallId);
    const pending = pendingToolResults.get(toolCallId);
    if (!pending) return;
    pendingToolResults.delete(toolCallId);
    pending.resolve(DUPLICATE_TOOL_CALL_RESULT);
  }

  async function persistSessionFile(): Promise<void> {
    if (!hostSessionFile || !sessionFileName) return;
    if (newWorkspace) {
      const journal = await readFile(hostSessionFile);
      newWorkspace.saveJournal(
        input.settings.keepCompactedToolResults === false
          ? trimCompactedToolResults(journal)
          : journal,
      );
      return;
    }
    await persistSessionFileToSandbox({
      sandbox,
      sessionWorkDir: input.sessionWorkDir,
      hostSessionFile,
      sessionFileName,
      keepCompactedToolResults: input.settings.keepCompactedToolResults,
    });
  }

  /*
   * Releases what this process holds for the session: the Pi session and its
   * subscription, the VFS mount and the host mirror lease. Runs once, so a
   * destroy that arrives while stop still waits on the sandbox releases them
   * and stop's late completion does not release them again.
   */
  let localTeardown: Promise<void> | undefined;
  function releaseLocalResources(): Promise<void> {
    localTeardown ??= (async () => {
      unsubscribe?.();
      unsubscribe = undefined;
      await emitPiSessionShutdown(piSession, 'quit');
      try {
        piSession?.dispose();
      } finally {
        // The harness swallows destroy errors, and a later run can use the same
        // mount point, so a failed dispose must not leave it mounted.
        piSession = undefined;
        workspaceVfs.unmount();
        await releaseHostDirs();
      }
    })();
    return localTeardown;
  }

  function createPromptControl(input: {
    done: Promise<void>;
    abortSignal?: AbortSignal;
  }): HarnessV1PromptControl {
    const turnState = translatorState;
    const abortHandler = () => {
      silentAbort = input.abortSignal?.reason === PI_SILENT_TURN_ABORT_REASON;
      piSession?.abort().catch(() => {});
    };
    if (input.abortSignal?.aborted) {
      abortHandler();
    } else if (input.abortSignal) {
      input.abortSignal.addEventListener('abort', abortHandler, {
        once: true,
      });
      void input.done.then(
        () => {
          input.abortSignal?.removeEventListener('abort', abortHandler);
        },
        () => {
          input.abortSignal?.removeEventListener('abort', abortHandler);
        },
      );
    }

    return {
      /*
       * The first result settles the call, for the model and for the caller.
       * A call leaves `activeHostToolCalls` when it has its result, so a later
       * delivery finds nothing to settle. Ids repeat between turns, so a
       * control settles only calls of its own turn.
       */
      async submitToolResult(args) {
        if (turnState !== translatorState) return;
        if (isDuplicateToolCall(args.toolCallId)) return;
        const result = { output: args.output, isError: args.isError === true };
        const pending = pendingToolResults.get(args.toolCallId);
        if (!pending) {
          if (translatorState?.activeHostToolCalls.delete(args.toolCallId)) {
            keepHostToolResult(translatorState, args.toolCallId, args.output);
            earlyToolResults.set(args.toolCallId, result);
          } else {
            translatorState?.awaitedHostToolResults.delete(args.toolCallId);
          }
          return;
        }
        pendingToolResults.delete(args.toolCallId);
        translatorState?.activeHostToolCalls.delete(args.toolCallId);
        /*
         * Preserve the original output so the result projection can surface it
         * unchanged. The tool handler stringifies the output for the runtime
         * (so the model reads it), and Pi echoes that text back — without this
         * the consumer-facing result would be the serialized string instead of
         * the original object.
         */
        if (translatorState) {
          keepHostToolResult(translatorState, args.toolCallId, args.output);
        }
        pending.resolve(result);
      },
      async submitUserMessage(text) {
        await piSession?.steer(text);
      },
      done: input.done,
    };
  }

  function buildToolDefinitions(
    userTools: ReadonlyArray<HarnessV1ToolSpec>,
  ): ToolDefinition[] {
    return [
      ...PI_NATIVE_BUILTIN_NAMES.map(native => {
        const definition = waitForSandboxFirst(
          buildBuiltinToolDefinition({
            native,
            remoteOps,
            pi,
          }),
          newWorkspace,
          () => {
            sandboxUsed = true;
          },
          input.settings.onSandboxUse,
        );
        return native === 'read' && newWorkspace
          ? readSeededFilesFirst(definition, { newWorkspace, seededFiles, pi })
          : definition;
      }),
      ...userTools.map(spec =>
        buildUserToolDefinition(spec, {
          pending: pendingToolResults,
          early: earlyToolResults,
          isDuplicate: isDuplicateToolCall,
          settleOnAbort: () => !silentAbort,
          onAborted: toolCallId => {
            translatorState?.activeHostToolCalls.delete(toolCallId);
          },
          defineTool,
        }),
      ),
    ];
  }

  async function rebuildPiSession(
    userTools: ReadonlyArray<HarnessV1ToolSpec>,
    isFirstBuild: boolean,
  ): Promise<void> {
    if (piSession) {
      unsubscribe?.();
      unsubscribe = undefined;
      await emitPiSessionShutdown(piSession, 'reload');
      piSession.dispose();
      piSession = undefined;
      // Original adapter waits 25 ms here to let Pi's teardown microtasks
      // settle before the next createAgentSession. Port verbatim.
      // TODO(pi-0.77): verify the race still exists; original SDK had a
      // teardown microtask the host needed to wait on.
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    const customTools = buildToolDefinitions(userTools);

    /*
     * Extension-vs-extension shadowing follows Pi semantics, but a name shared
     * with an adapter tool — the sandbox-backed builtins or an AI SDK user
     * tool — is rejected outright: Pi silently resolves that collision in the
     * adapter's favor, which would leave the extension's tool mysteriously
     * dead. Checked against what extensions *registered*, not what won.
     */
    const adapterToolNames = new Set([
      ...customTools.map(tool => tool.name),
      FILE_CHANGE_TOOL_NAME,
    ]);
    for (const extension of resourceLoader.getExtensions().extensions) {
      for (const name of extension.tools.keys()) {
        if (adapterToolNames.has(name)) {
          throw new PiExtensionError(
            `Pi extension tool "${name}" collides with a reserved or user tool.`,
          );
        }
      }
    }

    const explicitToolNames = customTools.map(t => t.name);
    const activateAllExtensionTools =
      input.settings.activateAllExtensionTools ?? false;

    // SessionManager: open the resumed file on the first build of a resumed
    // session; create fresh otherwise.
    const resumedSessionFile = isFirstBuild ? resumeSessionFilePath : undefined;
    const sessionManager = resumedSessionFile
        ? SessionManager.open(
            resumedSessionFile,
            hostSessionDir,
            sessionWorkDir,
          )
        : SessionManager.create(
            sessionWorkDir,
            hostSessionDir,
            input.settings.providerSessionId
              ? { id: input.settings.providerSessionId }
              : undefined,
          );

    boundExtensionRuntime = resourceLoader.getExtensions().runtime;
    const { session } = await createAgentSession({
      cwd: sessionWorkDir,
      agentDir: hostAgentDir,
      modelRuntime,
      sessionManager,
      settingsManager,
      resourceLoader,
      customTools,
      ...(activateAllExtensionTools ? {} : { tools: explicitToolNames }),
      ...(input.settings.thinkingLevel
        ? { thinkingLevel: input.settings.thinkingLevel }
        : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
    });
    if (activateAllExtensionTools) {
      session.setActiveToolsByName([
        ...new Set([
          ...explicitToolNames,
          ...session.getAllTools().map(tool => tool.name),
        ]),
      ]);
    }
    piSession = session;

    // Pick up the actual session file path so doStop can persist it. A resumed
    // session keeps its name verbatim, including the extension. Pi names a new
    // file by time and session id, which two sessions of one conversation can
    // share, so a new session gets a unique name in the sandbox.
    hostSessionFile = sessionManager.getSessionFile();
    if (hostSessionFile) {
      sessionFileName = resumedSessionFile
        ? path.basename(hostSessionFile)
        : `${liveSessionId}.jsonl`;
    }

    translatorState = createPiTranslatorState({
      builtinToolNames: PI_NATIVE_BUILTIN_NAMES,
      hostToolNames: userTools.map(spec => spec.name),
      nativeToCommon: NATIVE_TO_COMMON,
    });

    unsubscribe = piSession.subscribe(rawEvent => {
      const observation = engineObservation(rawEvent);
      if (observation) emitObservation(gateHolder.onEngineEvent, observation);
      if (!translatorState) return;
      const event = parseNativeEvent(rawEvent);
      if (!event) return;
      if (newWorkspace?.expectSandbox && willUseSandbox(event)) {
        newWorkspace.expectSandbox();
      }
      if (event.type === 'tool_execution_end' && event.toolCallId) {
        dropUnusedEarlyToolResult(event.toolCallId);
      }
      if (
        event.type === 'message_start' &&
        event.message?.role === 'assistant'
      ) {
        attemptTextIds = [];
      }
      for (const part of translatePiEvent(event, translatorState)) {
        if (
          part.type === 'text-delta' &&
          part.delta &&
          !attemptTextIds.includes(part.id)
        ) {
          attemptTextIds.push(part.id);
        }
        if (currentEmit) {
          currentEmit(part);
        } else if (part.type === 'compaction') {
          // No active turn: defer compaction observations to the next turn.
          pendingCompactionParts.push(part);
        }
        // Other event types outside a turn have no consumer and are dropped.
      }
      if (
        event.type === 'tool_execution_start' &&
        event.toolCallId &&
        isDuplicateToolCall(event.toolCallId)
      ) {
        failDuplicateToolCall(event.toolCallId);
      }
    });
  }

  /**
   * Whether the model is writing a call that will use the sandbox and that no
   * extension can block.
   */
  function willUseSandbox(event: PiSessionEvent): boolean {
    const call = streamedToolCall(event);
    if (!PI_NATIVE_BUILTIN_NAMES.some(builtin => builtin === call?.name)) {
      return false;
    }
    if (call?.name === 'read' && !seededFiles.isEmpty) {
      // Until the arguments are complete, the path can still become a seeded
      // one.
      const { file_path } = (call.arguments ?? {}) as { file_path?: unknown };
      if (!call.isComplete || seededFiles.find(file_path) !== undefined) {
        return false;
      }
    }
    return (
      !resourceLoader
        .getExtensions()
        .extensions.some(({ handlers }) => handlers.get('tool_call')?.length)
    );
  }

  /** Whether `model` gains from real turns and no extension code can miss them. */
  function realTurnsAllowed(
    model: NonNullable<AgentSession['model']>,
    { extensions } = resourceLoader.getExtensions(),
  ): boolean {
    return (
      cachesWholeBlocks(model) &&
      extensionsOnlyConfigureProviders(
        extensions,
        modelRuntime,
        providerExtensionPaths,
      )
    );
  }

  /**
   * An extension that keeps `pi` can add code or change the model at any time.
   * The earlier turns are in the journal of `session` by then, so its requests
   * must stop, on later prompts too.
   */
  function stopWhenRealTurnsBecomeUnsafe(session: AgentSession): void {
    // A reload replaces the loader's extensions, but not those of the session.
    const loaded = resourceLoader.getExtensions();
    installProviderRequestCheck(modelRuntime, model => {
      // A rebuilt Pi session starts with an empty journal.
      if (piSession === session && !realTurnsAllowed(model, loaded)) {
        throw new Error(
          'A Pi extension registered code, or selected a model that does not ' +
            'get real turns, after the `messages` history was prepared for ' +
            'Claude. Register all handlers, tools and commands in the ' +
            'extension factory, and choose the model in the agent options.',
        );
      }
    });
  }

  /*
   * Drive one turn against the Pi session and return the control surface.
   * Shared by `doPromptTurn` (a fresh user prompt) and `doContinueTurn` (an empty
   * prompt that asks Pi to continue its own thread after a rerun resume).
   */
  async function runTurn(turnOpts: {
    /** Runs right before the prompt, when model and extensions are known. */
    preparePrompt: (session: AgentSession) => {
      text: string;
      /** Turns to send before `text`, which then does not contain them. */
      turns?: PiPriorTurns['turns'];
    };
    tools: ReadonlyArray<HarnessV1ToolSpec>;
    emit: (part: HarnessV1StreamPart) => void;
    abortSignal?: AbortSignal;
    /** Runs once Pi has the prompt; a cancelled setup never gets there. */
    onPromptStart?: () => void;
  }): Promise<HarnessV1PromptControl> {
    if (stopped) {
      throw new Error('Pi session has been stopped.');
    }
    /*
     * A cancelled turn settles like an aborted one — `error` part, clean
     * close — rather than rejecting: the harness logs a failed turn start to
     * stderr even for the caller's own signal, but not an in-stream error.
     */
    const settleCancelled = (signal: AbortSignal): HarnessV1PromptControl => {
      turnOpts.emit({ type: 'stream-start' });
      turnOpts.emit({ type: 'error', error: signal.reason });
      return createPromptControl({ done: Promise.resolve() });
    };
    if (turnOpts.abortSignal?.aborted) {
      return settleCancelled(turnOpts.abortSignal);
    }

    const userTools = turnOpts.tools;
    const signature = JSON.stringify(userTools.map(t => t.name).sort());
    const needsRebuild = piSession == null || signature !== lastToolsSignature;

    if (mirrorFresh) {
      mirrorFresh = false;
    } else if (sandboxUsed) {
      await syncHostWorkspace();
    }
    const { mirrorVersion } = hostRootState;
    if (
      mirrorVersion !== loadedMirrorVersion ||
      (needsRebuild &&
        boundExtensionRuntime === resourceLoader.getExtensions().runtime)
    ) {
      await resourceLoader.reload();
      loadedMirrorVersion = mirrorVersion;
    }

    if (needsRebuild) {
      await rebuildPiSession(userTools, piSession == null);
      lastToolsSignature = signature;
    }

    /*
     * The abort listener is installed on the prompt control, after setup. A
     * signal aborted during the remote calls above would otherwise never
     * reach Pi and the prompt would run to completion.
     */
    if (turnOpts.abortSignal?.aborted) {
      return settleCancelled(turnOpts.abortSignal);
    }

    currentEmit = turnOpts.emit;
    silentAbort = false;
    // Fresh translator state for the new turn — keep the tool sets the
    // session was built with.
    translatorState = createPiTranslatorState({
      builtinToolNames: PI_NATIVE_BUILTIN_NAMES,
      hostToolNames: userTools.map(spec => spec.name),
      nativeToCommon: NATIVE_TO_COMMON,
    });

    turnOpts.emit({ type: 'stream-start' });
    for (const part of pendingCompactionParts.splice(0)) {
      turnOpts.emit(part);
    }
    // After the parts above, whose receiver can still register a handler.
    const { text, turns } = turnOpts.preparePrompt(piSession!);
    if (turns) stopWhenRealTurnsBecomeUnsafe(piSession!);
    turnOpts.onPromptStart?.();

    const turnPromise = (async () => {
      let terminalError: string | undefined;
      const session = piSession!;

      // We subscribed in rebuild, but the translator may need to detect
      // terminal errors too — wrap a second listener that records them.
      const unsubErr = session.subscribe(raw => {
        const ev = parseNativeEvent(raw);
        if (!ev) return;
        // Pi ignores `abort()` while it runs input hooks and auth checks,
        // because no agent run exists yet. Repeat it at the two points that
        // precede a model request: the start of the run, and the start of a
        // compaction, which can come before the run.
        if (
          (ev.type === 'agent_start' || ev.type === 'compaction_start') &&
          turnOpts.abortSignal?.aborted
        ) {
          void session.abort().catch(() => {});
        }
        if (ev.type === 'auto_retry_start') {
          // Pi is retrying the attempt whose `stopReason: 'error'` we just
          // latched. The retry's own `message_end` / `auto_retry_end` decides
          // the turn's outcome, so a recovered transient must not fail the run.
          // Reasoning and tool calls do not block this: a partial reasoning
          // block is closed on its own and never reaches the result text, and
          // Pi runs no tools from a failed message.
          // Text is different: the host already has it, and the retry answers
          // from the start.
          const textIds = attemptTextIds;
          attemptTextIds = [];
          if (
            textIds.length > 0 &&
            gateHolder.onTextDropped?.(textIds) !== 'replace'
          ) {
            // Pi begins its wait right after this event. `abort()` also stops
            // the compaction and the queued messages that Pi would send after
            // `abortRetry()`. The error latched above ends the turn.
            queueMicrotask(() => {
              void session.abort().catch(() => {});
            });
            return;
          }
          terminalError = undefined;
          return;
        }
        if (ev.type === 'auto_retry_end' && ev.success === false) {
          // The final failed attempt normally re-latches its own
          // `message_end` error; a retry cancelled during backoff has no such
          // message, so fall back to Pi's final error.
          terminalError ??= ev.finalError ?? 'Retry cancelled';
          return;
        }
        const err = getPiTerminalError(ev);
        if (err && !terminalError) {
          terminalError = err;
        }
      });

      // Snapshot cumulative session stats so the finish parts report this
      // turn's delta rather than session-lifetime totals (a resumed or
      // multi-run session accumulates prior turns in `getSessionStats()`).
      const startStats = snapshotStats(session);

      // Compute this turn's stats delta and emit the closing `finish-step` +
      // `finish` parts. Shared by the natural stop path and the intentional
      // structured-result abort, whose turn tokens must still be reported.
      const emitTurnFinish = () => {
        const endStats = snapshotStats(session);
        const finishReason = {
          unified: 'stop' as const,
          raw: undefined,
        };
        // V4 usage semantics: `total` covers every prompt token (cached or
        // not); `noCache` is the share billed at the full input rate. Pi's
        // `tokens.input` excludes cache buckets, so it maps to `noCache`.
        const noCache = endStats.inputTokens - startStats.inputTokens;
        const cacheRead = endStats.cacheReadTokens - startStats.cacheReadTokens;
        const cacheWrite =
          endStats.cacheWriteTokens - startStats.cacheWriteTokens;
        const usage = {
          inputTokens: {
            total: noCache + cacheRead + cacheWrite,
            noCache,
            cacheRead,
            cacheWrite,
          },
          outputTokens: {
            total: endStats.outputTokens - startStats.outputTokens,
            text: undefined,
            reasoning: undefined,
          },
        };
        // Pi computes dollar cost from its models.dev-derived catalog
        // (including tiered pricing), so the turn's cost is the stats delta.
        // `LanguageModelV4Usage` has no cost slot; ride `harnessMetadata`.
        const harnessMetadata = {
          pi: { costUsd: endStats.costUsd - startStats.costUsd },
        };
        // `finish-step` populates the step's finishReason + usage (the
        // agent's result builder reads this); `finish` marks the turn end
        // with totalUsage.
        currentEmit?.({
          type: 'finish-step',
          finishReason,
          usage,
          harnessMetadata,
        });
        currentEmit?.({
          type: 'finish',
          finishReason,
          totalUsage: usage,
          harnessMetadata,
        });
      };

      const stopInsertingPriorTurns = turns
        ? insertPriorTurns(session, turns)
        : undefined;

      try {
        // With history, a message that starts with "/" stays plain text, as it
        // does inside a transcript.
        await session.prompt(
          text,
          turns ? { expandPromptTemplates: false } : undefined,
        );

        // Pi can surface an abort or a provider error as a resolved prompt
        // with a recorded terminal error.
        if (terminalError) throw new Error(terminalError);

        emitTurnFinish();
      } catch (err) {
        // A `doSuspendTurn` aborts the in-flight turn on purpose — settle silently
        // so the stream closes cleanly without a spurious `error` chunk; the
        // next slice rerun-continues from the persisted journal. Only swallow
        // the abort we caused; surface anything unanticipated.
        if (
          (suspending ||
            turnOpts.abortSignal?.reason === PI_SILENT_TURN_ABORT_REASON) &&
          isAbortError(err)
        ) {
          // The structured-result abort ends the run here, so it still reports
          // the turn's usage. A suspend rerun-continues the same turn later, so
          // it must not emit finish parts mid-flight.
          if (!suspending) {
            emitTurnFinish();
          }
          return;
        }
        currentEmit?.({ type: 'error', error: err });
      } finally {
        stopInsertingPriorTurns?.();
        unsubErr();
        // Record the turn's stats delta regardless of how the turn ended
        // (natural stop, error, abort, suspend slice). This feeds the
        // authoritative per-session totals that survive stream paths where
        // finish parts — and their cost metadata — are lost.
        accumulateSessionUsageTotals(
          sessionUsageTotals,
          startStats,
          snapshotStats(session),
        );
      }
    })();

    const done: Promise<void> = turnPromise.finally(() => {
      if (activeTurn === done) {
        activeTurn = undefined;
      }
      currentEmit = undefined;
      earlyToolResults.clear();
      // A call that the turn left behind must not accept a result any more.
      translatorState?.activeHostToolCalls.clear();
    });
    activeTurn = done;

    return createPromptControl({
      done,
      abortSignal: turnOpts.abortSignal,
    });
  }

  const doStop = async (): Promise<HarnessV1ResumeSessionState> => {
    if (stopped) {
      throw new Error('Pi session has been stopped.');
    }
    stopped = true;
    parkedPiSessions.delete(parkKey(input.sessionId, sessionFileName));
    settlePendingToolResults('Pi session stopped');

    // Persist the Pi session file into the sandbox so a future process
    // can pick it up after `provider.resumeSession({ sessionId })` reattaches.
    // A journal is named only once the sandbox holds this session's bytes:
    // on a resumed session the sandbox still has the journal from before
    // this run, and naming it would hand that stale history to the next run.
    let persistedSessionFileName: string | undefined;
    if (sessionFileName) {
      try {
        await persistSessionFile();
        persistedSessionFileName = sessionFileName;
      } catch {
        // Best-effort: a missing session file means resume returns to a
        // fresh conversation rather than failing stop.
      }
    }

    await releaseLocalResources();

    return {
      type: 'resume-session',
      harnessId: HARNESS_ID,
      specificationVersion: 'harness-v1',
      data: persistedSessionFileName
        ? { sessionFileName: persistedSessionFileName }
        : {},
    };
  };

  const sessionImpl: PiHarnessSession = {
    sessionId: input.sessionId,
    [PI_SESSION_USAGE_TOTALS]: () => ({ ...sessionUsageTotals }),
    [PI_UNFINISHED_TURN]: () => activeTurn,
    [PI_REPLACE_PROVIDER_GATE]: (
      gate,
      onRequest,
      onEngineEvent,
      onResponse,
      onTextDropped,
    ) => {
      if (
        (gate && !gated) ||
        (onRequest && !observed) ||
        (onResponse && !wrapped)
      ) {
        return false;
      }
      gateHolder.current = gate;
      gateHolder.onRequest = onRequest;
      gateHolder.onEngineEvent = onEngineEvent;
      gateHolder.onResponse = onResponse;
      gateHolder.onTextDropped = onTextDropped;
      return true;
    },
    isResume: input.isResume,
    // The model Pi actually resolves to (the configured id, or its default when
    // unset) — `gen_ai.request.model`.
    ...(resolvedModel?.id ? { modelId: resolvedModel.id } : {}),

    // Pi has no bridge to attach to and no on-disk event log to replay; its
    // only resume path is restoring the session file on a fresh/snapshotted
    // sandbox, i.e. `rerun`.

    doPromptTurn: async (
      promptOpts: HarnessV1PromptTurnOptions,
    ): Promise<HarnessV1PromptControl> => {
      const promptText = extractUserText(promptOpts.prompt);

      return runTurn({
        preparePrompt: session => {
          const { model } = session;
          const priorTurns =
            !instructionsApplied &&
            input.settings.priorTurns &&
            model &&
            // The directory is stated in the first user message, but the last
            // statement counts, and a later turn can quote one.
            !input.settings.cwdInUserMessages &&
            realTurnsAllowed(model) &&
            priorTurnsFit(
              input.settings.priorTurns,
              model.contextWindow,
              settingsManager.getCompactionReserveTokens(model),
            )
              ? input.settings.priorTurns
              : undefined;
          const text = priorTurns?.prompt ?? promptText;
          return {
            text:
              !instructionsApplied && promptOpts.instructions
                ? frameInstructions(promptOpts.instructions, text)
                : text,
            ...(priorTurns?.turns.length ? { turns: priorTurns.turns } : {}),
          };
        },
        tools: promptOpts.tools ?? [],
        emit: promptOpts.emit,
        abortSignal: promptOpts.abortSignal,
        // A turn cancelled before Pi saw the prompt sent no instructions, so
        // the next prompt on this session must still carry them.
        onPromptStart: () => {
          instructionsApplied = true;
        },
      });
    },

    doContinueTurn: async (
      continueOpts: HarnessV1ContinueTurnOptions,
    ): Promise<HarnessV1PromptControl> => {
      if (activeTurn != null) {
        currentEmit = continueOpts.emit;
        return createPromptControl({
          done: activeTurn,
          abortSignal: continueOpts.abortSignal,
        });
      }

      /*
       * Pi runs the model on the host, so there is no live turn in the sandbox
       * to attach to — the previous slice's turn died with its process.
       * Rerun-continue: re-drive the agent from the journal restored on resume.
       * An empty prompt asks Pi to continue its own thread. Lossy — any work in
       * flight at the slice boundary is recomputed because a host-resident
       * runtime cannot do a lossless attach.
       */
      return runTurn({
        preparePrompt: () => ({ text: '' }),
        tools: continueOpts.tools ?? [],
        emit: continueOpts.emit,
        abortSignal: continueOpts.abortSignal,
      });
    },

    doCompact: async (customInstructions?: string) => {
      if (stopped) {
        throw new Error('Pi session has been stopped.');
      }
      /*
       * Pi owns the compaction. We just request it; the resulting
       * `compaction_end` event is observed by the session subscription and
       * translated into a `compaction` stream part. The returned
       * `CompactionResult` is intentionally discarded here.
       */
      await piSession?.compact(customInstructions);
    },

    doDestroy: async () => {
      if (!stopped) {
        stopped = true;
        parkedPiSessions.delete(parkKey(input.sessionId, sessionFileName));
        settlePendingToolResults('Pi session stopped');
      }
      // Stop sets `stopped` before it persists the journal; a sandbox write
      // that never resolves must not keep the host resources until exit.
      await releaseLocalResources();
    },

    doStop,

    doDetach: async (): Promise<HarnessV1ResumeSessionState> => {
      if (activeTurn != null || pendingToolResults.size > 0) {
        silentAbort = false;
        parkPiSession(parkKey(input.sessionId, sessionFileName), sessionImpl);
        // The parked in-process session is the authoritative continuation path
        // while the live turn is waiting on host input. Persistence is only a
        // fallback for later non-live resumes.
        if (sessionFileName) await persistSessionFile().catch(() => {});
        return {
          type: 'resume-session',
          harnessId: HARNESS_ID,
          specificationVersion: 'harness-v1',
          data: sessionFileName ? { sessionFileName } : {},
        };
      }
      return doStop();
    },

    doSuspendTurn: async (): Promise<HarnessV1ContinueTurnState> => {
      if (stopped) {
        throw new Error('Pi session has been stopped.');
      }
      if (activeTurn != null && pendingToolResults.size > 0) {
        silentAbort = false;
        parkPiSession(parkKey(input.sessionId, sessionFileName), sessionImpl);
        // While waiting on host input, the live parked session is the
        // authoritative same-process continuation path. The sandbox copy
        // remains a best-effort fallback for a later cold resume.
        if (sessionFileName) await persistSessionFile().catch(() => {});
        return {
          type: 'continue-turn',
          harnessId: HARNESS_ID,
          specificationVersion: 'harness-v1',
          data: sessionFileName ? { sessionFileName } : {},
        };
      }
      /*
       * Pi's model runs in this host process, which is about to be suspended at
       * the slice boundary — the in-flight turn cannot survive it. Abort it (the
       * turn settles silently via the `suspending` guard so the stream closes
       * cleanly), persist the journal into the sandbox, and tear down host-side
       * resources. The sandbox itself is left running; the next slice pulls the
       * journal after `provider.resumeSession({ sessionId })` and rerun-continues. The
       * tail in flight at the boundary is recomputed — Pi cannot freeze a live
       * turn the way a bridge adapter can.
       */
      suspending = true;
      await Promise.resolve(piSession?.abort()).catch(() => {});

      // Best-effort: a missing/failed copy leaves the previously persisted
      // journal in place, so the next slice resumes from a slightly older
      // (still valid) state.
      if (sessionFileName) await persistSessionFile().catch(() => {});

      stopped = true;
      parkedPiSessions.delete(parkKey(input.sessionId, sessionFileName));
      settlePendingToolResults('Pi session suspended');
      await releaseLocalResources();

      return {
        type: 'continue-turn',
        harnessId: HARNESS_ID,
        specificationVersion: 'harness-v1',
        data: sessionFileName ? { sessionFileName } : {},
      };
    },
  };

  return sessionImpl;
}

/**
 * Whether a turn's error is an abort — the expected result of
 * `doSuspendTurn` aborting the in-flight turn. Only these are safe to swallow
 * while `suspending`; any other error is unanticipated and must surface as an
 * `error` chunk.
 */
function isAbortError(value: unknown): boolean {
  if (value == null) return false;
  if (
    typeof value === 'object' &&
    (value as { name?: unknown }).name === 'AbortError'
  ) {
    return true;
  }
  const text =
    typeof value === 'string'
      ? value
      : value instanceof Error
        ? value.message
        : String(value);
  return /\baborted\b|AbortError|operation was aborted/i.test(text);
}

function asPiToolResult(text: string): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text }],
    details: undefined,
  };
}

const LINE_FEED = 0x0a;

/** Line count as Pi's truncation helpers count it: a trailing newline ends the last line rather than starting an empty one. */
function countBufferLines(buffer: Buffer): number {
  if (buffer.length === 0) return 0;
  let count = 0;
  let cursor = 0;
  while ((cursor = buffer.indexOf(LINE_FEED, cursor)) !== -1) {
    count += 1;
    cursor += 1;
  }
  return buffer[buffer.length - 1] === LINE_FEED ? count : count + 1;
}

/** Pi's own limits and helpers. Taken from the loaded engine, never imported. */
type PiTruncation = Pick<
  PiCodingAgentModule,
  | 'DEFAULT_MAX_BYTES'
  | 'DEFAULT_MAX_LINES'
  | 'formatSize'
  | 'truncateHead'
  | 'truncateTail'
>;

/*
 * The model-visible `read` contract is Pi's stock one: at most
 * DEFAULT_MAX_LINES / DEFAULT_MAX_BYTES of the requested range, then a notice
 * that says how to continue with `offset`. Lines are located on the raw bytes
 * so a large file is never decoded as a whole; only the window handed to
 * `truncateHead` (the selected lines, up to one past each cap) becomes a
 * string.
 */
function formatReadOutput(input: {
  pi: PiTruncation;
  buffer: Buffer;
  filePath: string;
  offset?: number;
  limit?: number;
}): string {
  const { buffer, offset, limit } = input;
  const { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } =
    input.pi;
  const totalLines = countBufferLines(buffer);
  if (totalLines === 0) return '';
  const startLine = offset ? Math.max(0, offset - 1) : 0;
  if (startLine >= totalLines) {
    return `[File has ${totalLines} lines; offset ${offset} is past the end.]`;
  }
  const selectedLines =
    limit === undefined
      ? totalLines - startLine
      : Math.max(0, Math.min(limit, totalLines - startLine));

  const oversizedLineNotice = (lineBytes: number): string =>
    `[Line ${startLine + 1} is ${formatSize(lineBytes)}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLine + 1}p' ${input.filePath} | head -c ${DEFAULT_MAX_BYTES}]`;

  let startByte = 0;
  for (let line = 0; line < startLine; line += 1) {
    startByte = buffer.indexOf(LINE_FEED, startByte) + 1;
  }
  /*
   * Stop one line past the line cap (two, because `truncateHead` drops a
   * trailing empty line) or at the first line that crosses the byte cap, so
   * the window still proves truncation without decoding the rest.
   */
  const windowLines = Math.min(selectedLines, DEFAULT_MAX_LINES + 2);
  let endByte = startByte;
  let cursor = startByte;
  let lineCount = 0;
  while (lineCount < windowLines && endByte - startByte <= DEFAULT_MAX_BYTES) {
    const newline = buffer.indexOf(LINE_FEED, cursor);
    endByte = newline === -1 ? buffer.length : newline;
    cursor = endByte + 1;
    lineCount += 1;
    if (lineCount === 1 && endByte - startByte > DEFAULT_MAX_BYTES) {
      return oversizedLineNotice(endByte - startByte);
    }
  }

  const window = buffer.toString('utf8', startByte, endByte);
  const truncation = truncateHead(window);
  if (truncation.firstLineExceedsLimit) {
    // Invalid UTF-8 grows when decoded (one byte becomes a 3-byte U+FFFD), so
    // a binary line can pass the raw check above and still not fit.
    const [firstLine = ''] = window.split('\n', 1);
    return oversizedLineNotice(Buffer.byteLength(firstLine, 'utf8'));
  }
  if (truncation.truncated) {
    const firstShown = startLine + 1;
    const lastShown = startLine + truncation.outputLines;
    const limitNote =
      truncation.truncatedBy === 'bytes'
        ? ` (${formatSize(DEFAULT_MAX_BYTES)} limit)`
        : '';
    return `${truncation.content}\n\n[Showing lines ${firstShown}-${lastShown} of ${totalLines}${limitNote}. Use offset=${lastShown + 1} to continue.]`;
  }
  if (offset === undefined && limit === undefined) {
    // The whole file fits: hand it over byte-for-byte, trailing newline included.
    return buffer.toString('utf8');
  }
  const selectedEnd = startLine + selectedLines;
  if (limit !== undefined && selectedEnd < totalLines) {
    return `${truncation.content}\n\n[${totalLines - selectedEnd} more lines in file. Use offset=${selectedEnd + 1} to continue.]`;
  }
  return truncation.content;
}

type TailTruncation = ReturnType<PiTruncation['truncateTail']>;

/** Which part of `output` its cut tail shows. */
function describeTail(
  { formatSize }: PiTruncation,
  output: string,
  truncation: TailTruncation,
): string {
  const firstShown = truncation.totalLines - truncation.outputLines + 1;
  if (truncation.lastLinePartial) {
    // Blank lines may follow the cut line, so look it up by number.
    const cutLine = output.split('\n')[firstShown - 1] ?? '';
    return `last ${formatSize(truncation.outputBytes)} of line ${firstShown} (line is ${formatSize(Buffer.byteLength(cutLine, 'utf8'))})`;
  }
  const lines = `lines ${firstShown}-${truncation.totalLines} of ${truncation.totalLines}`;
  return truncation.truncatedBy === 'lines'
    ? lines
    : `${lines} (${formatSize(truncation.maxBytes)} limit)`;
}

/*
 * Pi's stock `bash` contract: keep the tail (errors and final results live
 * there) and tell the model what was cut. Stderr comes after stdout, so a
 * common tail could be all progress output and lose the result: when both
 * have text, each keeps its own tail, of half the caps or what the other
 * leaves. The exit-code suffix stays after the notice so it is never
 * truncated away.
 */
function formatBashOutput(
  pi: PiTruncation,
  { stdout, stderr }: { stdout: string; stderr: string },
  exitCode: number | null,
): string {
  const output = `${stdout}${stderr}`;
  const whole = pi.truncateTail(output);
  let text = whole.content;
  if (whole.truncated) {
    const summary = `Output was ${pi.formatSize(whole.totalBytes)}; if the command is safe to repeat, rerun with head/tail/grep to see other parts.`;
    if (stdout.trim() === '' || stderr.trim() === '') {
      text += `\n\n[Showing ${describeTail(pi, output, whole)}. ${summary}]`;
    } else {
      const tailBeside = (own: string, other: string) => {
        const { totalBytes, totalLines } = pi.truncateTail(other);
        const tail = pi.truncateTail(own, {
          maxBytes: Math.max(
            pi.DEFAULT_MAX_BYTES / 2,
            pi.DEFAULT_MAX_BYTES - totalBytes,
          ),
          maxLines: Math.max(
            pi.DEFAULT_MAX_LINES / 2,
            pi.DEFAULT_MAX_LINES - totalLines,
          ),
        });
        const shown = tail.truncated
          ? `showing ${describeTail(pi, own, tail)}`
          : 'complete';
        return { content: tail.content, shown };
      };
      const out = tailBeside(stdout, stderr);
      const err = tailBeside(stderr, stdout);
      text = `${out.content}\n\n[stdout: ${out.shown}.]\n\n${err.content}\n\n[stderr: ${err.shown}. ${summary}]`;
    }
  }
  return `${text}${exitCode != null ? `\n\n(exit ${exitCode})` : ''}`.trim();
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

/**
 * The image type a file's leading bytes declare, so a text file with an
 * image extension stays text and an image with no extension is still seen.
 */
function detectImageMimeType(
  bytes: Buffer,
): ToolContentImageMediaType | undefined {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes.subarray(0, 3).equals(JPEG_SIGNATURE)) return 'image/jpeg';
  const ascii = bytes.subarray(0, 12).toString('latin1');
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) {
    return 'image/gif';
  }
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function readImageToolResult(
  bytes: Buffer,
  mimeType: ToolContentImageMediaType,
): AgentToolResult<unknown> {
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return asPiToolResult(
      `Image file [${mimeType}] is ${bytes.byteLength} bytes; images over ${MAX_IMAGE_BYTES} bytes (5 MB) cannot be read.`,
    );
  }
  return {
    content: [
      {
        type: 'text',
        text: `Read image file [${mimeType}] (${bytes.byteLength} bytes)`,
      },
      { type: 'image', data: bytes.toString('base64'), mimeType },
    ],
    details: undefined,
  };
}

/** Keeps the wait for a starting sandbox out of the tool's own time limit. */
function waitForSandboxFirst(
  definition: ToolDefinition,
  newWorkspace: PiNewWorkspace | undefined,
  onUse: () => void,
  onSandboxUse: (() => void) | undefined,
): ToolDefinition {
  if (!newWorkspace && !onSandboxUse) return definition;
  return {
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      onUse();
      await newWorkspace?.waitForSandbox(toolCallId, signal);
      onSandboxUse?.();
      return definition.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}

/**
 * Serves a `read` of a seeded file from the bytes on the host while no sandbox
 * was started, so that a run that only reads such files needs none.
 */
function readSeededFilesFirst(
  definition: ToolDefinition,
  {
    newWorkspace,
    seededFiles,
    pi,
  }: {
    newWorkspace: PiNewWorkspace;
    seededFiles: PiSeededFiles;
    pi: PiCodingAgentModule;
  },
): ToolDefinition {
  return {
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const input = params as ReadToolInput;
      const path = seededFiles.find(input.file_path);
      const content =
        path === undefined
          ? undefined
          : newWorkspace.claimHostRead(toolCallId, path);
      if (content === undefined) {
        return definition.execute(toolCallId, params, signal, onUpdate, ctx);
      }
      const buffer =
        typeof content === 'string'
          ? Buffer.from(content, 'utf8')
          : // Not a copy: a file can be large, and `read` does not change it.
            Buffer.from(content.buffer, content.byteOffset, content.byteLength);
      return toReadToolResult(pi, buffer, input);
    },
  };
}

interface ReadToolInput {
  file_path: string;
  offset?: number;
  limit?: number;
}

function toReadToolResult(
  pi: PiCodingAgentModule,
  buffer: Buffer,
  { file_path: filePath, ...range }: ReadToolInput,
): AgentToolResult<unknown> {
  const imageMimeType = detectImageMimeType(buffer);
  if (imageMimeType) return readImageToolResult(buffer, imageMimeType);
  return asPiToolResult(formatReadOutput({ ...range, pi, buffer, filePath }));
}

function buildBuiltinToolDefinition(input: {
  native: (typeof PI_NATIVE_BUILTIN_NAMES)[number];
  remoteOps: PiRemoteOps;
  pi: PiCodingAgentModule;
}): ToolDefinition {
  const { defineTool, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } = input.pi;
  switch (input.native) {
    case 'read':
      return defineTool({
        name: 'read',
        label: 'read',
        description: `Read file contents. PNG, JPEG, GIF and WebP files are returned as images you can see. Text is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
        parameters: ObjectType({
          file_path: StringType(),
          offset: Optional(
            NumberType({
              description: 'Line number to start reading from (1-indexed).',
            }),
          ),
          limit: Optional(
            NumberType({ description: 'Maximum number of lines to read.' }),
          ),
        }),
        async execute(_toolCallId, params) {
          const buffer = await input.remoteOps.readBuffer(params.file_path);
          return toReadToolResult(input.pi, buffer, params);
        },
      });
    case 'write':
      return defineTool({
        name: 'write',
        label: 'write',
        description: 'Write content to a file.',
        parameters: ObjectType({
          file_path: StringType(),
          content: StringType(),
        }),
        async execute(_toolCallId, params, signal) {
          await input.remoteOps.writeFile(
            params.file_path,
            params.content,
            signal,
          );
          return asPiToolResult(`Wrote ${params.file_path}`);
        },
      });
    case 'edit':
      return defineTool({
        name: 'edit',
        label: 'edit',
        description:
          'Edit a file by exact-string replacement. old_string must match exactly one place in the file.',
        parameters: ObjectType({
          file_path: StringType(),
          old_string: StringType(),
          new_string: StringType(),
        }),
        async execute(_toolCallId, params, signal) {
          await input.remoteOps.editFile(
            params.file_path,
            params.old_string,
            params.new_string,
            signal,
          );
          return asPiToolResult(`Edited ${params.file_path}`);
        },
      });
    case 'bash':
      return defineTool({
        name: 'bash',
        label: 'bash',
        description: `Execute a shell command. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first); when both are long, the end of each is kept. If you will need all of a long output, redirect it to a file under /tmp and page through that with head/tail/sed.`,
        parameters: ObjectType({
          command: StringType(),
          timeout: Optional(
            NumberType({ description: 'Timeout in seconds.' }),
          ),
        }),
        async execute(_toolCallId, params, signal) {
          const output = { stdout: '', stderr: '' };
          const result = await input.remoteOps.exec(params.command, '.', {
            onData(data, stream) {
              output[stream] = data.toString('utf8');
            },
            ...(signal ? { signal } : {}),
            ...(typeof params.timeout === 'number'
              ? { timeout: params.timeout }
              : {}),
          });
          return asPiToolResult(
            formatBashOutput(input.pi, output, result.exitCode),
          );
        },
      });
    case 'grep':
      return defineTool({
        name: 'grep',
        label: 'grep',
        description:
          'Search file contents with regex. glob filters basenames only; use path to select a directory.',
        parameters: ObjectType({
          pattern: StringType(),
          path: Optional(StringType()),
          glob: Optional(StringType()),
          ignoreCase: Optional(BooleanType()),
          literal: Optional(BooleanType()),
          context: Optional(NumberType()),
          limit: Optional(NumberType()),
        }),
        async execute(_toolCallId, params) {
          const out = await input.remoteOps.grepFiles(params.pattern, params);
          return asPiToolResult(out);
        },
      });
    case 'find':
      return defineTool({
        name: 'find',
        label: 'find',
        description: 'Find files matching a glob pattern.',
        parameters: ObjectType({
          pattern: StringType(),
          path: Optional(StringType()),
          limit: Optional(NumberType()),
        }),
        async execute(_toolCallId, params) {
          const matches = await input.remoteOps.findFiles(
            params.pattern,
            params.path ?? '.',
            params.limit ?? 1_000,
          );
          return asPiToolResult(matches.join('\n'));
        },
      });
    case 'ls':
      return defineTool({
        name: 'ls',
        label: 'ls',
        description: 'List directory entries.',
        parameters: ObjectType({
          path: Optional(StringType()),
          limit: Optional(NumberType()),
        }),
        async execute(_toolCallId, params) {
          const entries = await input.remoteOps.listDirectory(
            params.path ?? '.',
            params.limit ?? 500,
          );
          return asPiToolResult(entries.join('\n'));
        },
      });
  }
}

function buildUserToolDefinition(
  spec: HarnessV1ToolSpec,
  {
    pending,
    early,
    isDuplicate,
    settleOnAbort,
    onAborted,
    defineTool,
  }: {
    pending: Map<string, PendingToolResult>;
    early: Map<string, HostToolResult>;
    isDuplicate: (toolCallId: string) => boolean;
    settleOnAbort: () => boolean;
    /** The abort settled the call, so it takes no host result any more. */
    onAborted: (toolCallId: string) => void;
    defineTool: PiCodingAgentModule['defineTool'];
  },
): ToolDefinition {
  const schema = spec.inputSchema ?? {
    type: 'object',
    properties: {},
    additionalProperties: true,
  };
  return defineTool({
    name: spec.name,
    label: spec.name,
    description: spec.description ?? `User-registered tool ${spec.name}`,
    // Pi treats `parameters` as opaque schema metadata at runtime.
    parameters: Unsafe(schema as object),
    async execute(toolCallId, _params, signal) {
      if (isDuplicate(toolCallId)) {
        return toPiUserToolResult(DUPLICATE_TOOL_CALL_RESULT);
      }
      const earlyResult = early.get(toolCallId);
      if (earlyResult) {
        early.delete(toolCallId);
        return toPiUserToolResult(earlyResult);
      }
      return new Promise<HostToolResult>(resolve => {
        // Pi aborts this signal when the turn is aborted and then waits for
        // the tool to return; a result that never arrives must not hold it.
        const abort = () => {
          if (!settleOnAbort()) return;
          pending.delete(toolCallId);
          onAborted(toolCallId);
          resolve({ output: { error: 'Operation aborted' }, isError: true });
        };
        pending.set(toolCallId, {
          resolve: result => {
            signal?.removeEventListener('abort', abort);
            resolve(result);
          },
        });
        if (signal?.aborted) {
          abort();
        } else {
          signal?.addEventListener('abort', abort, { once: true });
        }
      }).then(toPiUserToolResult);
    },
  });
}

/*
 * `toolContent(...)` envelopes are the explicit opt-in for multi-part
 * (image-capable) results: map them to Pi's native content shape so the model
 * receives real image blocks. Every other output keeps the legacy path —
 * stringified into a single text part. A failed host tool keeps its content
 * but is flagged so Pi reports it to the model as an error.
 */
function toPiUserToolResult({
  output,
  isError,
}: HostToolResult): AgentToolResult<unknown> {
  const result = isToolContent(output)
    ? toPiToolResultContent(output)
    : asPiToolResult(serializeToolOutput(output));
  return isError ? { ...result, isError: true } : result;
}
