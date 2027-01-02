import type { HarnessAgentResumeSessionState } from '@ai-sdk/harness/agent';
import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import { shellQuote } from './shell.js';
import { gzipSync, gunzipSync } from 'node:zlib';
import {
  asSchema,
  jsonSchema,
  tool,
  type Experimental_SandboxSession,
  type FlexibleSchema,
  type ToolSet,
} from '@ai-sdk/provider-utils';
import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from '@standard-schema/spec';
import {
  createConcurrentCalls,
  createPi,
  forEachConcurrent,
  getPiSessionUsageTotals,
  getUnfinishedPiTurn,
  loadPiCodingAgent,
  PI_SILENT_TURN_ABORT_REASON,
  type PiCredentialStore,
  type PiEngineEvent,
  type PiHarnessSettings,
  type PiPriorTurns,
  type PiProviderRequestGate,
  type PiProviderResponse,
  type PiSessionUsageTotals,
  type PiThinkingLevel,
} from '@local/harness-pi-raw';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ResolvedAgentConfig } from './create-agent.js';
import {
  credentialPlanSources,
  type AuthBlob,
  type ConcreteCredentialPlan,
  type CredentialAccount,
  type CredentialLease,
  type CredentialPool,
  type CredentialStore,
} from './credentials.js';
import type { ConcurrencyEvent } from './concurrency.js';
import {
  combineRunConcurrency,
  createRunConcurrency,
  isInstance,
  type RunConcurrency,
} from './concurrency-controller.js';
import {
  ConcurrencyTimeoutError,
  CredentialError,
  defineUsage,
  ExtensionError,
  IncompleteResultError,
  InvalidOptionError,
  TurnError,
  type ConcurrencyError,
} from './errors.js';
import {
  createRunContext,
  runInContext,
  type RunContext,
} from './run-context.js';
import { unlessAborted } from './abort.js';
import { normalizeFiles, type NormalizedFile } from './files.js';
import {
  createReadPdfPagesTool,
  isPdfFile,
  loadPdfPageRenderer,
  READ_PDF_PAGES_TOOL_NAME,
} from './pdf-pages.js';
import { assertSafeWorkspacePath } from './paths.js';
import {
  createSandboxProvider,
  fileCallLimitsFor,
  ownWorkingDirectory,
  predictableWorkDirCheck,
  resolveSandboxConfig,
  type FileCallLimits,
  type SandboxConfig,
  type SandboxProvider,
} from './sandbox.js';
import {
  createReusedSandboxProvider,
  getSandboxInternals,
} from './sandbox-handle.js';
import { safeEmit } from './safe-emit.js';
import {
  observeSandbox,
  trackSandbox,
  type TrackedSandbox,
} from './sandbox-events.js';
import {
  knownWorkingDirectory,
  rememberWorkingDirectory,
  startSandbox,
  WorkingDirectoryChangedError,
  workingDirectoryKey,
  type StartingSandbox,
} from './sandbox-start.js';
import {
  appendThreadMessages,
  getThreadInternals,
  renderThreadContext,
  type ThreadContinuation,
} from './thread.js';
import type {
  AgentEvents,
  AgentOptions,
  AgentSchema,
  ChangedFile,
  CredentialSelectedEvent,
  InferSchemaOutput,
  RunOptionsBase,
  RunResult,
  RunUsage,
  ToolDefinition,
  ToolExecuteContext,
} from './types.js';
import { isTooLargeError, vercelWriteFiles } from './vercel-files.js';
import { leaseThreadWorkDir, leaseWorkDir } from './workdir-lease.js';

// `createAgent` validates and normalizes before calling the runtime, so a
// `messages` history has already been folded into a concrete prompt here.
type RuntimeRunOptions = RunOptionsBase & {
  prompt: string;
  schema?: AgentSchema;
  repairInstructions?: string;
};

/**
 * What `createAgent` passes for a `messages` history. Kept out of
 * {@link RuntimeRunInput}, which the published declarations include.
 */
export type MessagesRunOptions = RuntimeRunOptions & {
  /** The history as real turns; `prompt` holds it as a transcript. */
  priorTurns?: PiPriorTurns;
};

export interface RuntimeRunInput {
  agentOptions: AgentOptions;
  config: ResolvedAgentConfig;
  runOptions: RuntimeRunOptions;
  /** Optional sink for streamed text deltas (used by `agent.stream`). */
  onTextDelta?: (delta: string) => void;
  /**
   * Optional sink for every normalized stream part, in order, across all
   * turns of the run (used by `agent.stream` for UI message streams).
   */
  onStreamPart?: (part: { type: string; [key: string]: unknown }) => void;
  /**
   * Internal: the credential source for this attempt (a chain's current
   * hop) and the attempt's side-effect tracker. Set by the attempt loop.
   */
  attempt?: RunAttempt;
  /**
   * Internal: lineage, budget, cancellation, and concurrency for the run. Set
   * once per run by the attempt loop so credential fallbacks share it.
   */
  context?: RunContext;
}

interface RunAttempt {
  credentials: SessionCredentials;
  progress: AttemptProgress;
  onProviderResponse?: CredentialLease['onResponse'];
  /** Called when a provider request of this attempt completes. */
  onAnswered?: () => void;
  /** The limit of the login that this attempt uses. */
  concurrency?: CredentialLease['concurrency'];
  /** The account of the login that this attempt uses. */
  account?: CredentialAccount;
  /**
   * Whether the run continues with another login after this failure. When
   * true, the attempt's failure is not emitted to `onError` (the fallback
   * event carries it instead).
   */
  willRetry: (failure: unknown) => boolean | Promise<boolean>;
  /** Usage of the run's earlier attempts, which this attempt adds to its own. */
  priorUsage?: RunUsage;
}

/** What the attempt loop adds to the input of each attempt. */
interface AttemptInput {
  attempt: RunAttempt;
  context: RunContext;
}

/** Usage of the attempts a run retried, kept across chain and pool hops. */
interface RetriedUsage {
  usage: RunUsage | undefined;
}

/** The leases a run was lent so far, kept across the pools of a chain. */
interface LeaseSelection {
  /** Number of leases acquired, pool and chain hops included. */
  count: number;
  /** The last lease whose attempt failed, for the next selection event. */
  previous?: CredentialSelectedEvent['previous'];
}

function recordRetriedAttempt(
  retried: RetriedUsage,
  progress: AttemptProgress,
): void {
  // Only an attempt whose session ran has reconciled usage; a lease,
  // preflight or session-setup failure adds nothing, whatever the thrown
  // value carries.
  if (progress.usage) {
    retried.usage = progress.usage;
  }
}

/**
 * The run's own usage records never leave it: an error, event or lease
 * release gets a copy, so whatever its receiver does to it cannot change
 * what a later attempt adds to.
 */
function copyUsage(usage: RunUsage | undefined): RunUsage | undefined {
  return usage && { ...usage };
}

/** What an attempt already did that a retry would repeat. */
interface AttemptProgress {
  /** Set once any tool other than submitResult has executed. */
  toolExecuted: boolean;
  textProduced: boolean;
  /** Whether the attempt failed because of its sandbox, not its login. */
  sandboxFailed?: boolean;
  /** The attempt's reconciled usage, earlier attempts included, once its session ran. */
  usage?: RunUsage;
}

/** Credentials of one harness session: a pool is resolved to a lease first. */
type SessionCredentials = Exclude<ConcreteCredentialPlan, { mode: 'pool' }>;

export interface RuncellRuntime {
  run(input: RuntimeRunInput): Promise<RunResult<unknown>>;
}

interface SandboxContext {
  session: Experimental_SandboxSession;
  workDir: string;
}

export const defaultRuntime: RuncellRuntime = {
  async run(input) {
    const sources = credentialPlanSources(input.config.credentials);
    const events = mergeEvents(
      input.agentOptions.events,
      input.runOptions.events,
    );
    const { context, dispose } = createRunContext({
      concurrency: input.agentOptions.concurrency,
      runConcurrency: input.runOptions.concurrency,
      timeoutMs: input.runOptions.timeoutMs,
      signal: input.runOptions.signal,
    });
    try {
      return await runCredentialAttempts(
        { ...input, context },
        sources,
        events,
      );
    } finally {
      dispose();
    }
  },
};

async function runCredentialAttempts(
  input: RuntimeRunInput & { context: RunContext },
  sources: readonly ConcreteCredentialPlan[],
  events: AgentEvents | undefined,
): Promise<RunResult<unknown>> {
  const retried: RetriedUsage = { usage: undefined };
  const selection: LeaseSelection = { count: 0 };
  for (const [index, source] of sources.entries()) {
    const next = sources[index + 1];
    let progress = newProgress();
    // A credentials chain retries the run on the next source when the
    // failure is a credential error and no tool has executed yet;
    // retrying after a tool ran would repeat its side effects.
    const canFallBack = (error: unknown) =>
      next !== undefined &&
      !progress.toolExecuted &&
      !progress.sandboxFailed &&
      isCredentialFailure(error);
    try {
      if (source.mode === 'pool') {
        return await runPoolAttempts(input, source.pool, events, {
          start: () => (progress = newProgress()),
          canFallBack,
          retried,
          selection,
        });
      }
      const attempt: RunAttempt = {
        credentials: source,
        progress,
        willRetry: canFallBack,
        ...(retried.usage ? { priorUsage: retried.usage } : {}),
      };
      return await runWithHarness({ ...input, attempt });
    } catch (error) {
      if (next !== undefined && canFallBack(error)) {
        recordRetriedAttempt(retried, progress);
        safeEmit(events?.onCredentialFallback, {
          from: source.mode,
          to: next.mode,
          cause: error,
        });
        continue;
      }
      if (isInstance(error, ExtensionError)) {
        throw error;
      }
      const extensionError = findPiExtensionError(error);
      if (extensionError) {
        throw new ExtensionError(extensionError.message, {
          cause: error,
          usage: copyUsage(retried.usage),
        });
      }
      throw error;
    }
  }
  // Unreachable: the loop returns or throws on the last source.
  throw new Error('credentials chain exhausted without a result.');
}

function newProgress(): AttemptProgress {
  return { toolExecuted: false, textProduced: false };
}

/**
 * Run on logins from a pool. The pool decides after each failure whether the
 * login caused it. The run moves to another login only while it has no
 * visible effects: no text and no executed tool.
 */
async function runPoolAttempts(
  input: RuntimeRunInput & { context: RunContext },
  pool: CredentialPool,
  events: AgentEvents | undefined,
  chain: {
    /** Begin tracking a new attempt. */
    start: () => AttemptProgress;
    /** Whether the chain's next source takes over after this error. */
    canFallBack: (error: unknown) => boolean;
    retried: RetriedUsage;
    selection: LeaseSelection;
  },
): Promise<RunResult<unknown>> {
  const { context } = input;
  const { selection } = chain;
  const provider = input.config.model.split('/', 1)[0] ?? '';
  const triedKeys: string[] = [];
  for (;;) {
    const progress = chain.start();
    const lease = await acquireLease(
      input,
      pool,
      provider,
      { attempt: selection.count + 1, triedKeys },
      chain.retried.usage,
    ).catch((error: unknown) => {
      if (!chain.canFallBack(error)) safeEmit(events?.onError, error);
      throw error;
    });
    triedKeys.push(lease.key);
    selection.count += 1;
    const account = leaseAccount(lease);
    context.credentialLease = {
      pool,
      provider,
      key: lease.key,
      workload: lease.concurrency?.workload,
    };
    safeEmit(events?.onCredentialSelected, {
      runId: context.runId,
      parentRunId: context.parentRunId,
      provider,
      attempt: selection.count,
      account: copyAccount(account),
      ...(selection.previous ? { previous: selection.previous } : {}),
    });

    let answered = false;
    let settled: Promise<boolean> | undefined;
    /** Release the lease once. Returns whether to try another login. */
    const settle = (outcome: { error?: unknown }) =>
      (settled ??= (async () => {
        context.credentialLease = undefined;
        try {
          const decision = await lease.release({
            // The pool would read an authentication error of the sandbox
            // service as a lost login.
            ...(progress.sandboxFailed ? {} : outcome),
            answered,
          });
          return (
            decision?.retry === true &&
            !progress.toolExecuted &&
            !progress.textProduced &&
            context.signal?.aborted !== true
          );
        } catch {
          return false;
        }
      })());

    try {
      const result = await runWithHarness({
        ...input,
        attempt: {
          credentials: { mode: 'shared', key: lease.key, store: lease.store },
          progress,
          ...(lease.onResponse
            ? { onProviderResponse: response => lease.onResponse?.(response) }
            : {}),
          onAnswered: () => {
            answered = true;
          },
          ...(lease.concurrency ? { concurrency: lease.concurrency } : {}),
          ...(account ? { account } : {}),
          willRetry: async error =>
            (await settle({ error })) || chain.canFallBack(error),
          ...(chain.retried.usage ? { priorUsage: chain.retried.usage } : {}),
        },
      });
      await settle({});
      return result;
    } catch (error) {
      // Whether this pool or the chain's next source goes on, the next
      // selection names this lease and its failure.
      selection.previous = { account: copyAccount(account), cause: error };
      if (!(await settle({ error }))) throw error;
      recordRetriedAttempt(chain.retried, progress);
      safeEmit(events?.onCredentialFallback, {
        from: 'pool',
        to: 'pool',
        cause: error,
      });
    }
  }
}

async function acquireLease(
  {
    context,
    runOptions,
    onTextDelta,
  }: RuntimeRunInput & { context: RunContext },
  pool: CredentialPool,
  provider: string,
  { attempt, triedKeys }: { attempt: number; triedKeys: readonly string[] },
  retriedUsage: RunUsage | undefined,
): Promise<CredentialLease> {
  const parentLease = context.parent?.credentialLease;
  const parent =
    parentLease?.pool === pool && parentLease.provider === provider
      ? {
          key: parentLease.key,
          ...(parentLease.workload === undefined
            ? {}
            : { workload: parentLease.workload }),
        }
      : undefined;
  const lease = await pool.acquire({
    provider,
    runId: context.runId,
    ...(context.parentRunId === undefined
      ? {}
      : { parentRunId: context.parentRunId }),
    attempt,
    triedKeys: [...triedKeys],
    ...(parent ? { parent } : {}),
    streaming: onTextDelta !== undefined,
    continuesThread:
      (getThreadInternals(runOptions.thread)?.messages.length ?? 0) > 0,
    ...(context.signal ? { signal: context.signal } : {}),
  });
  if (triedKeys.includes(lease.key)) {
    await lease.release({ answered: false });
    throw new CredentialError(
      `The credential pool returned "${lease.key}" again after it failed.`,
      { usage: copyUsage(retriedUsage) },
    );
  }
  return lease;
}

/** Only the account's id and name leave the lease, whatever else it carries. */
function leaseAccount(lease: CredentialLease): CredentialAccount | undefined {
  const { account } = lease;
  if (!account) return undefined;
  return {
    id: account.id,
    ...(account.name === undefined ? {} : { name: account.name }),
  };
}

/** Each receiver of the account gets its own copy, as with usage. */
function copyAccount(
  account: CredentialAccount | undefined,
): CredentialAccount | undefined {
  return account && { ...account };
}

/**
 * Whether a failure means the credential source itself cannot authenticate:
 * the preflight `CredentialError`, a dead OAuth refresh, a missing key for
 * the resolved provider, or a provider `401`. Walks the cause chain because
 * the runtime wraps engine errors in `TurnError`.
 */
function isCredentialFailure(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  try {
    while (current instanceof Error && !seen.has(current)) {
      seen.add(current);
      if (current instanceof CredentialError) {
        return true;
      }
      if (
        /OAuth refresh failed|No API key|\b401\b|Unauthorized|invalid_grant|authentication_error/i.test(
          current.message,
        )
      ) {
        return true;
      }
      current = current.cause;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Find a harness `PiExtensionError` anywhere in an error's cause chain. The
 * harness may surface it directly (session init) or wrapped in a turn error
 * (tool-collision check on the first turn). Cyclic or uninspectable chains
 * report “not found”; the caller then wraps the error without inspecting it.
 */
function findPiExtensionError(error: unknown): { message: string } | undefined {
  const seen = new Set<object>();
  let current: unknown = error;
  try {
    while (current instanceof Error && !seen.has(current)) {
      seen.add(current);
      if (current.name === 'PiExtensionError') {
        const { message } = current;
        return {
          message:
            typeof message === 'string' ? message : 'Pi extension failed.',
        };
      }
      current = current.cause;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

type HarnessAgentModule = typeof import('@ai-sdk/harness/agent');

let harnessAgentModule: Promise<HarnessAgentModule> | undefined;

/**
 * `@ai-sdk/harness/agent` pulls in the `ai` SDK and workflow packages; only
 * runs need it, so it is imported on the first run instead of at import time.
 * A rejected load is not cached: the next run retries the import.
 */
function loadHarnessAgent(): Promise<HarnessAgentModule> {
  harnessAgentModule ??= import('@ai-sdk/harness/agent').catch(
    (error: unknown) => {
      harnessAgentModule = undefined;
      throw error;
    },
  );
  return harnessAgentModule;
}

async function runWithHarness(
  input: RuntimeRunInput & AttemptInput,
): Promise<RunResult<unknown>> {
  const isTaken = stableWorkDirCheck(input);
  if (!isTaken) {
    return runWithExpectedWorkDir(input);
  }
  // Released here, after the attempt has disposed its session and sandbox, so
  // every failure path frees the name. A run can end while an extension tool
  // still runs, and that tool reaches whichever run holds the name, so the name
  // stays leased until the tool returns.
  const { thread, conversationId } = input.runOptions;
  const lease = thread
    ? leaseThreadWorkDir(
        getThreadInternals(thread)?.continuation?.workDir,
        isTaken,
      )
    : leaseWorkDir(conversationId, isTaken);
  let adapterSession: object | undefined;
  try {
    return await runWithExpectedWorkDir({
      ...input,
      workDirName: lease.name,
      onAdapterSession: session => {
        adapterSession = session;
      },
    });
  } finally {
    const unfinishedTurn =
      adapterSession && getUnfinishedPiTurn(adapterSession);
    if (unfinishedTurn) {
      void unfinishedTurn.then(lease.release, lease.release);
    } else {
      lease.release();
    }
  }
}

/**
 * A run that started before its sandbox told the model a directory that the
 * sandbox may not have. The sandbox's report is remembered by then, so the run
 * starts again with it, unless it already has visible effects.
 */
async function runWithExpectedWorkDir(
  input: Parameters<typeof runAttemptInWorkDir>[0],
): Promise<RunResult<unknown>> {
  try {
    return await runAttemptInWorkDir({ ...input, mayRestart: true });
  } catch (error) {
    const { progress } = input.attempt;
    if (!canRestart(error, progress)) throw error;
    const { signal } = input.context;
    if (signal?.aborted) {
      // Cancelled after the attempt left the report of its failure to this
      // restart, which would reject before it reports anything.
      const failure = new TurnError(failureMessage(signal.reason), {
        cause: signal.reason,
        usage: copyUsage(progress.usage),
      });
      if (input.attempt.account) withAccount(failure, input.attempt.account);
      const events = mergeEvents(
        input.agentOptions.events,
        input.runOptions.events,
      );
      safeEmit(events?.onError, failure);
      throw failure;
    }
    progress.sandboxFailed = false;
    return runAttemptInWorkDir({
      ...input,
      attempt: {
        ...input.attempt,
        ...(progress.usage ? { priorUsage: progress.usage } : {}),
      },
    });
  }
}

function canRestart(error: unknown, progress: AttemptProgress): boolean {
  return (
    isInstance(error, TurnError) &&
    isInstance((error as TurnError).cause, WorkingDirectoryChangedError) &&
    !progress.textProduced &&
    !progress.toolExecuted
  );
}

/**
 * The check for names a run cannot use as its predictable working directory,
 * or nothing if it needs a directory of its own. Explicit session ids and
 * sandbox handles keep the directory named after their session.
 */
function stableWorkDirCheck({
  config,
  runOptions,
}: RuntimeRunInput): ((name: string) => boolean) | undefined {
  if (
    runOptions.sessionId !== undefined ||
    getSandboxInternals(runOptions.sandbox)
  ) {
    return undefined;
  }
  return predictableWorkDirCheck(runSandboxConfig({ config, runOptions }));
}

async function runAttemptInWorkDir({
  agentOptions,
  config,
  runOptions: requestedRunOptions,
  onTextDelta,
  onStreamPart,
  attempt: runAttempt,
  context: runContext,
  workDirName,
  onAdapterSession,
  mayRestart = false,
}: RuntimeRunInput &
  AttemptInput & {
    /** Leased directory name. The harness derives one from the session if unset. */
    workDirName?: string;
    onAdapterSession?: (session: object) => void;
    /** Whether the caller starts the attempt again when `canRestart` says so. */
    mayRestart?: boolean;
  }): Promise<RunResult<unknown>> {
  // The run signal also carries parent cancellation and the run deadline.
  const runOptions: RuntimeRunOptions = runContext.signal
    ? { ...requestedRunOptions, signal: runContext.signal }
    : requestedRunOptions;
  const { credentials, account } = runAttempt;
  const files = normalizeFiles(runOptions.files ?? []);
  const changedFiles = new Map<string, ChangedFile>();
  // One entry for each text part, so that the part of a failed request can be
  // left out when the request is repeated.
  const textParts = new Map<string, string>();
  const droppedTextIds = new Set<string>();
  let finishReason: string;
  const usage: PiSessionUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
  let sandboxContext: SandboxContext | undefined;
  const submission: { hasValue: boolean; data: unknown } = {
    hasValue: false,
    data: undefined,
  };
  let rejectedSubmissionIssues: string | undefined;
  let activeTurnAbortController: AbortController | undefined;

  const schema = runOptions.schema;
  const events = mergeEvents(agentOptions.events, runOptions.events);
  const isTextRead =
    onTextDelta !== undefined ||
    onStreamPart !== undefined ||
    // The merged events always have every callback.
    agentOptions.events?.onText !== undefined ||
    runOptions.events?.onText !== undefined;
  const threadInternals = getThreadInternals(runOptions.thread);
  const outcome = { succeeded: false };
  let interrupted = false;
  let graceEnded = false;
  // The failure this run raised itself keeps its identity; every other
  // thrown value is wrapped.
  let ownFailure: TurnError | IncompleteResultError | undefined;
  const emitConcurrency = (event: ConcurrencyEvent) => {
    safeEmit(events?.onConcurrency, event);
  };
  const loginLimit = runAttempt.concurrency;
  const concurrency: RunConcurrency | undefined = combineRunConcurrency(
    [
      runContext.concurrency,
      loginLimit && {
        limiter: loginLimit.limiter,
        workload: loginLimit.workload,
        metadata: {
          ...runContext.concurrency?.metadata,
          ...loginLimit.metadata,
        },
      },
    ]
      .filter(limit => limit !== undefined)
      .map(limit =>
        createRunConcurrency(
          { ...runContext, concurrency: limit },
          emitConcurrency,
        ),
      ),
  );

  // PDFs cannot be viewed through the engine's read tool (it reads text and
  // images), so seeded PDFs get a built-in page-rendering tool when the
  // optional renderer (pdfjs-dist + @napi-rs/canvas) is installed.
  const pdfFiles = new Map(
    files
      .filter(
        (file): file is NormalizedFile & { kind: 'binary' } =>
          file.kind === 'binary' && isPdfFile(file),
      )
      .map(file => [file.path, file.bytes]),
  );
  const pdfRenderer =
    pdfFiles.size > 0 ? await loadPdfPageRenderer() : undefined;

  const tools = createTools({
    tools: agentOptions.tools,
    runContext,
    schema,
    builtinTools: pdfRenderer
      ? {
          [READ_PDF_PAGES_TOOL_NAME]: createReadPdfPagesTool(
            pdfFiles,
            pdfRenderer,
          ),
        }
      : undefined,
    onSubmit: data => {
      // A caller cancellation that wins the race stays authoritative. If the
      // validated submission arrived first, preserve it and stop only the
      // active Pi turn with the adapter's silent terminal reason.
      // Before a submission only a failed read-back aborts the turn itself, and
      // that fails the run.
      if (
        runOptions.signal?.aborted ||
        activeTurnAbortController?.signal.aborted ||
        submission.hasValue
      ) {
        return;
      }
      submission.data = data;
      submission.hasValue = true;
      activeTurnAbortController?.abort(PI_SILENT_TURN_ABORT_REASON);
    },
    onReject: issues => {
      rejectedSubmissionIssues = issues;
    },
    repairInstructions: runOptions.repairInstructions,
  });

  // Read before the engine loads, so that the run keeps the keys it started with.
  const providerEnv =
    credentials.mode === 'env' ? collectProviderEnv(process.env) : {};
  await assertFileCredentialsPresent(credentials, runAttempt.priorUsage);

  const {
    provider,
    tracked,
    sessionId: pinnedSessionId,
    ownsSandbox,
    outlivesRun,
    fileCallLimits,
    stopGrepEarly,
    workingDirectoryKey: directoryKey,
    statedWorkingDirectory,
    ownWorkingDirectory: ownDirectory,
    eagerStart = false,
  } = resolveRunSandbox({ config, runOptions, workDirName });
  const sandboxObserver = observeSandbox(
    tracked,
    events?.onSandbox,
    runContext,
  );
  const sandboxProvider = ownsSandbox
    ? sandboxObserver.observeStart(provider)
    : provider;
  const expectedDirectory =
    directoryKey === undefined
      ? statedWorkingDirectory
      : (knownWorkingDirectory(directoryKey) ?? ownDirectory);

  // A thread carries its own compressed journal, so it can resume the exact
  // conversation in any sandbox. Without one, or with one whose bytes no
  // longer decode, fall back to neutral replay.
  const storedContinuation = readPiContinuation(threadInternals?.continuation);
  const decoded = decodePiContinuation(storedContinuation);
  const continuation = decoded && {
    ...decoded,
    resume: withOwnJournalFile(decoded.resume),
  };
  const resumeFrom = continuation?.resume;
  const threadContext =
    threadInternals && continuation === undefined
      ? renderThreadContext(threadInternals.messages)
      : undefined;

  const { HarnessAgent } = await loadHarnessAgent();

  // The framework wraps the adapter session it hands back from
  // createSession, so Pi's per-session usage totals are read from the
  // adapter session the harness reports at start.
  let adapterSession: object | undefined;
  const sessionUsageTotals = () =>
    adapterSession ? getPiSessionUsageTotals(adapterSession) : undefined;

  /** Whether the run was aborted while its files were written. */
  const setup = { aborted: false };

  let startingSandbox: StartingSandbox | undefined;
  let savedJournal: Uint8Array | undefined;
  /**
   * Calls the caller saw, and those that changed nothing if the sandbox fails:
   * they waited for it, or read a seeded file on the host before it started.
   */
  const seenToolCalls = new Set<string>();
  const repeatableToolCalls = new Set<string>();
  const filesByPath = new Map(files.map(file => [file.path, file]));
  /** The files whose bytes are a copy, because a read got them on the host. */
  const hostReadFiles = new Set<NormalizedFile>();
  const pi = createPi({
    ...(await createPiSettings(
      { ...config, credentials, maxConcurrentReads: fileCallLimits.reads },
      providerEnv,
      runOptions.pi?.thinkingLevel,
      concurrency?.gate,
      runOptions.conversationId ?? runOptions.thread?.id,
      events,
      runAttempt.onProviderResponse,
      runAttempt.onAnswered,
      session => {
        adapterSession = session;
        onAdapterSession?.(session);
      },
      textIds => {
        // Text that someone already read cannot be taken back. A schema
        // run goes on, because its result is the submitted value.
        if (isTextRead && schema === undefined) return 'fail';
        for (const id of textIds) droppedTextIds.add(id);
        return 'replace';
      },
      (runOptions as MessagesRunOptions).priorTurns,
      // Neither a leased name nor a pinned id: the directory is new per run.
      workDirName === undefined && pinnedSessionId === undefined,
    )),
    stopGrepEarly,
    onSandboxUse: () => {
      if (!startingSandbox?.failure) sandboxObserver.used();
    },
    ...(expectedDirectory === undefined
      ? {}
      : {
          newWorkspace: {
            files: files.map(file => ({
              path: file.path,
              content: file.kind === 'text' ? file.text : file.bytes,
            })),
            ...(continuation ? { journal: continuation.journal } : {}),
            waitForSandbox: async (toolCallId, abortSignal) => {
              repeatableToolCalls.add(toolCallId);
              await startingSandbox?.settled(abortSignal);
            },
            claimHostRead: (toolCallId, filePath) => {
              if (!startingSandbox || startingSandbox.isStarted) {
                return undefined;
              }
              const file = filesByPath.get(filePath);
              if (!file) return undefined;
              repeatableToolCalls.add(toolCallId);
              if (file.kind === 'text') return file.text;
              if (!hostReadFiles.has(file)) {
                // The caller can change its array. Later reads, and a sandbox
                // that starts after this one, must have the same content.
                file.bytes = new Uint8Array(file.bytes);
                hostReadFiles.add(file);
              }
              return file.bytes;
            },
            expectSandbox: () => {
              startingSandbox?.start();
            },
            saveJournal: journal => {
              savedJournal = journal;
            },
          },
        }),
  });

  const harnessAgent = new HarnessAgent({
    id: 'runcell',
    harness: {
      ...pi,
      doStart: options => {
        startingSandbox?.attach(options.sandboxSession);
        return pi.doStart(options);
      },
    },
    permissionMode: 'allow-all',
    instructions: schema
      ? 'When the task is complete, call submitResult with the structured result.'
      : '',
    tools,
    sandboxConfig: {
      ...(workDirName !== undefined ? { workDir: workDirName } : {}),
      onSession: async ({ session, sessionWorkDir }) => {
        sandboxContext = { session, workDir: sessionWorkDir };
        const write = async (abortSignal: AbortSignal | undefined) => {
          // Re-materialize the journal so a fresh sandbox resumes. A run that
          // starts before its sandbox has read the journal already.
          if (continuation && !startingSandbox) {
            await writeJournal({
              session,
              workDir: sessionWorkDir,
              continuation,
              abortSignal,
            });
          }
          await seedFiles({
            session,
            workDir: sessionWorkDir,
            files,
            limits: fileCallLimits,
            abortSignal,
          });
          abortSignal?.throwIfAborted();
        };
        if (startingSandbox) {
          await startingSandbox.setUp(write);
          return;
        }
        try {
          // The harness defers this setup and then calls it without a signal.
          await write(runOptions.signal);
        } catch (error) {
          setup.aborted = runOptions.signal?.aborted === true;
          runAttempt.progress.sandboxFailed = !setup.aborted;
          throw error;
        }
      },
    },
  });

  // A caller-owned sandbox pins the session id so every run shares one
  // workspace directory. Every other run needs a new id, also when it resumes a
  // thread: the id names the host mirror, the journal directory, and the
  // sandbox, and copies of one thread can run at the same time.
  // runcell acquires the sandbox and passes it to the harness, so the id is
  // generated here to name both the sandbox and the harness session.
  const sessionId = pinnedSessionId ?? randomUUID();
  let sandboxSession: HarnessV1NetworkSandboxSession | undefined;
  // An earlier attempt of the run can have left its own.
  runContext.sandboxFailure = undefined;
  if (expectedDirectory !== undefined) {
    const sandboxFailure = new AbortController();
    runContext.sandboxFailure = sandboxFailure.signal;
    startingSandbox = startSandbox({
      provider: sandboxProvider,
      disposeSession: sandboxObserver.dispose,
      sessionId,
      workingDirectory: expectedDirectory,
      ownWorkDir:
        workDirName !== undefined && expectedDirectory === ownDirectory
          ? path.posix.join(expectedDirectory, workDirName)
          : undefined,
      eager: eagerStart,
      abortSignal: runOptions.signal,
      onWorkingDirectory: directory => {
        if (directoryKey !== undefined) {
          rememberWorkingDirectory(directoryKey, directory);
        } else if (directory !== expectedDirectory) {
          // Another attempt would expect the same directory again.
          throw new InvalidOptionError(
            `The custom sandbox reports the default working directory ${directory}, but its option "defaultWorkingDirectory" is ${expectedDirectory}.`,
          );
        }
      },
      onFailure: () => {
        // Tools and nested runs see this reason. The error itself could look
        // to a nested run like a failure of its model login.
        const reason = new DOMException(
          'The sandbox of the run did not start.',
          'AbortError',
        );
        // Ends the turn before a waiting tool call fails: its error would
        // otherwise go to the model as the result of the call.
        activeTurnAbortController?.abort(reason);
        sandboxFailure.abort(reason);
      },
    });
  } else {
    try {
      sandboxSession = await acquireSandboxSession(sandboxProvider, {
        sessionId,
        // Only an id from the caller can name a sandbox that already exists. The
        // thread brings its own journal, so its turns do not need the old one.
        resume: pinnedSessionId !== undefined && resumeFrom !== undefined,
        // Only a `vercel` sandbox with an id that is new has such a key.
        isVercelWithNewId: directoryKey !== undefined,
        disposeSession: sandboxObserver.dispose,
        ...(runOptions.signal ? { abortSignal: runOptions.signal } : {}),
      });
    } catch (error) {
      runAttempt.progress.sandboxFailed = !runOptions.signal?.aborted;
      throw error;
    }
    if (!ownsSandbox) sandboxObserver.reused();
    if (directoryKey !== undefined) {
      rememberWorkingDirectory(
        directoryKey,
        sandboxSession.defaultWorkingDirectory,
      );
    }
  }
  const throwIfSandboxFailed = () => {
    if (!startingSandbox?.failure || runOptions.signal?.aborted) return;
    const { error } = startingSandbox.failure;
    const { progress } = runAttempt;
    // Set here and not when the start fails: by then the run can already have
    // decided to go on with another login.
    progress.sandboxFailed = true;
    if (
      isInstance(error, WorkingDirectoryChangedError) &&
      [...seenToolCalls].every(id => repeatableToolCalls.has(id))
    ) {
      // The run never got this sandbox, so these calls can happen again.
      progress.toolExecuted = false;
    }
    ownFailure = new TurnError(
      `The sandbox did not start: ${failureMessage(error)}`,
      { cause: error },
    );
    throw ownFailure;
  };
  // Later runs and the caller can see the files of a sandbox that outlives this
  // run, so the thread's journal is there only while it is handed over. A run
  // that started before its sandbox never writes the journal there.
  const removeJournal = async (
    resume: Promise<HarnessAgentResumeSessionState>,
  ) => {
    if (!outlivesRun || startingSandbox || !sandboxContext) return;
    const { session: sandbox, workDir } = sandboxContext;
    const removal = resume.then(async state => {
      const file = journalPath(workDir, state);
      if (file) await sandbox.run({ command: `rm -f -- ${shellQuote(file)}` });
    });
    await bestEffort(() => withTimeout(removal, REMOVE_JOURNAL_TIMEOUT_MS));
  };
  // The harness never stops or destroys a sandbox it was handed, so runcell
  // disposes the sandboxes it owns.
  const endSandboxUse = async () => {
    if (!ownsSandbox) {
      sandboxObserver.released();
      return;
    }
    await bestEffort(async () => {
      if (startingSandbox) await startingSandbox.dispose();
      else if (sandboxSession) {
        await sandboxObserver.dispose(sandboxSession);
      }
    });
  };
  /** Report the error that the run rejects with. */
  const reportFailure = async (failure: Error) => {
    if (account) withAccount(failure, account);
    // A credential failure that the chain will retry on the next source is
    // reported through onCredentialFallback instead of onError.
    if (!(await runAttempt.willRetry(failure))) {
      safeEmit(events?.onError, failure);
    }
  };
  let session: Awaited<ReturnType<typeof harnessAgent.createSession>>;
  let resumedJournalRemoval: Promise<void> | undefined;
  try {
    session = await harnessAgent.createSession({
      sessionId,
      sandboxSession: startingSandbox?.creator ?? sandboxSession,
      ...(resumeFrom ? { resumeFrom } : {}),
      ...(runOptions.signal ? { abortSignal: runOptions.signal } : {}),
    });
    // Pi has read the journal by now. The turn does not wait for the removal.
    if (resumeFrom) {
      resumedJournalRemoval = removeJournal(Promise.resolve(resumeFrom));
    }
  } catch (error) {
    await concurrency?.dispose();
    if (resumeFrom) await removeJournal(Promise.resolve(resumeFrom));
    await endSandboxUse();
    // An abort fails the run as during the turn. Pi reads the journal of a
    // resumed thread after `onSession`; an abort there throws the reason itself.
    const abortReason: unknown = runOptions.signal?.reason;
    const aborted =
      setup.aborted ||
      (runOptions.signal?.aborted === true && error === abortReason);
    if (!aborted) throw error;
    const failure = toRunFailure(
      abortReason,
      withPriorUsage(runAttempt.priorUsage, toRunUsage(usage)),
      undefined,
    );
    await reportFailure(failure);
    throw failure;
  }

  // Authoritative usage accounting: snapshot the adapter's cumulative
  // per-session totals now and diff at return time. Stream finish parts can
  // lose their cost metadata on synthetic harness completion paths (errors,
  // aborts, pauses); Pi's session stats pair tokens and cost atomically, so
  // the interval delta survives every completion path. The stream-accumulated
  // usage remains the fallback when no totals are recorded.
  const usageBaseline = sessionUsageTotals();
  const runUsage = () =>
    withPriorUsage(
      runAttempt.priorUsage,
      finalizeRunUsage(usage, usageBaseline, sessionUsageTotals()),
    );

  const complete = (data: unknown): RunResult<unknown> => {
    const text = [...textParts]
      .filter(([id]) => !droppedTextIds.has(id))
      .map(([, part]) => part)
      .join('');
    recordThreadTurn(threadInternals, runOptions.prompt, text, data);
    outcome.succeeded = true;
    return {
      data,
      text,
      files: [...changedFiles.values()],
      finishReason,
      sessionId: session.sessionId,
      usage: runUsage(),
      ...(account ? { account: copyAccount(account) } : {}),
    };
  };

  try {
    const maxAttempts = schema ? config.maxRepairs : 0;
    for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
      throwIfSandboxFailed();
      finishReason = 'stop';
      const turnFinishState = { emitted: false };

      if (attempt > 0) {
        safeEmit(events?.onRepair, {
          attempt,
          reason: 'missing or invalid structured result',
        });
      }

      const turnAbortController = new AbortController();
      const turnAbortSignal = runOptions.signal
        ? AbortSignal.any([runOptions.signal, turnAbortController.signal])
        : turnAbortController.signal;
      activeTurnAbortController = turnAbortController;
      // An accepted submission makes the run succeed, so a later abort gives
      // the other calls of its message, and the read-back of the files they
      // changed, a grace period before the run returns without them.
      const readBackAbortController = new AbortController();
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let endGrace!: () => void;
      const graceEnd = new Promise<never>((_resolve, reject) => {
        endGrace = () => {
          graceEnded = true;
          readBackAbortController.abort(runOptions.signal?.reason);
          reject(new Error('The grace period of the submission ended.'));
        };
      });
      const onRunAbort = () => {
        if (submission.hasValue) {
          graceTimer = setTimeout(endGrace, SUBMISSION_GRACE_MS);
        } else {
          readBackAbortController.abort(runOptions.signal?.reason);
        }
      };
      runOptions.signal?.addEventListener('abort', onRunAbort, { once: true });

      let streamError: { cause: unknown } | undefined;
      let streamThrown: unknown;
      let didStreamThrow = false;
      const readBack = { failed: false };
      let endFailedReadBack!: () => void;
      const readBackFailure = new Promise<void>(resolve => {
        endFailedReadBack = resolve;
      }).then(() => fileChanges.settled());
      const fileChanges = createFileChangeReader({
        getSandboxContext: () => sandboxContext,
        changedFiles,
        maxConcurrentReads: fileCallLimits.reads,
        abortSignal: readBackAbortController.signal,
        isRunOver: () => graceEnded,
        mayFail: () => submission.hasValue,
        onFileChange: events?.onFileChange,
        onFailure(error) {
          readBack.failed = true;
          turnAbortController.abort(error);
          // After a caller abort the failed read alone does not end the run. The
          // thread keeps the interrupted conversation only if the turn has ended
          // when the run leaves the stream.
          if (!runOptions.signal?.aborted) endFailedReadBack();
        },
      });
      const readStream = async () => {
        const result = await harnessAgent.stream({
          session,
          prompt:
            attempt === 0
              ? joinSections(threadContext, runOptions.prompt)
              : repairPrompt(
                  rejectedSubmissionIssues,
                  runOptions.repairInstructions,
                ),
          abortSignal: turnAbortSignal,
        });

        for await (const part of result.stream) {
          if (graceEnded || readBack.failed) break;
          if (isSyntheticCompactionPart(part)) {
            continue;
          }
          onStreamPart?.(part);
          await handleStreamPart({
            part,
            events,
            fileChanges,
            sessionId: session.sessionId,
            appendText(id, delta) {
              textParts.set(id, (textParts.get(id) ?? '') + delta);
              runAttempt.progress.textProduced = true;
              onTextDelta?.(delta);
            },
            setFinishReason(reason) {
              finishReason = reason;
              turnFinishState.emitted = true;
            },
            addUsage(turnUsage) {
              addUsageTotals(usage, turnUsage);
            },
            setStreamError(cause) {
              streamError ??= { cause };
            },
            markToolExecuted(toolCallId) {
              seenToolCalls.add(toolCallId);
              runAttempt.progress.toolExecuted = true;
            },
          }).catch((error: unknown) => {
            // Leaving the loop would end the session and drop the edits that
            // still wait, although the run succeeds.
            if (!submission.hasValue) throw error;
          });
        }
      };
      try {
        // The run needs every changed file. A failed read ended the turn, so it
        // replaces whatever the stream threw after it. It also ends the run when
        // the stream does not end, because a tool in Pi ignores the abort.
        // One race for the whole loop: a race per part would keep every part
        // in memory until `graceEnd` settles.
        await Promise.race([
          readStream().finally(() => fileChanges.settled()),
          readBackFailure,
          graceEnd,
        ]);
      } catch (error) {
        streamThrown = error;
        didStreamThrow = true;
      } finally {
        runOptions.signal?.removeEventListener('abort', onRunAbort);
        clearTimeout(graceTimer);
        // Do not let a callback from this completed attempt cancel a repair.
        if (activeTurnAbortController === turnAbortController) {
          activeTurnAbortController = undefined;
        }
      }

      // A submission takes precedence over trailing abort, timeout, or
      // transport failures. submitResult.execute already validated and
      // transformed this exact accepted output.
      if (schema !== undefined && submission.hasValue) {
        if (!turnFinishState.emitted) {
          safeEmit(events?.onFinish, {
            sessionId: session.sessionId,
            finishReason,
          });
        }
        return complete(submission.data);
      }

      // A finished answer did not need the sandbox.
      if (didStreamThrow || streamError || !turnFinishState.emitted) {
        throwIfSandboxFailed();
      }

      if (didStreamThrow) {
        throw streamThrown;
      }

      // A denied request or lost lease always fails the run, even when Pi
      // settled the turn quietly (for example as an abort).
      const concurrencyFailure = concurrency?.failure();
      if (concurrencyFailure) {
        throw concurrencyFailure;
      }
      // Cancellation (caller, parent, or run budget) never yields a result.
      if (runOptions.signal?.aborted) {
        throw runOptions.signal.reason;
      }

      // Terminal for the turn: fail the run with the real error instead of
      // dissolving into an empty result. Thrown after the stream drains so
      // the iterator closes cleanly.
      if (streamError) {
        const { cause } = streamError;
        ownFailure = new TurnError(failureMessage(cause), { cause });
        throw ownFailure;
      }

      // No schema: the turn's text is the output; return after one turn.
      if (schema === undefined) {
        return complete(undefined);
      }
    }

    ownFailure = new IncompleteResultError(
      'Agent finished without submitting a valid structured result.',
    );
    throw ownFailure;
  } catch (error) {
    // Once caller cancellation is observable it is authoritative, even when
    // the harness or stream lost the race by throwing a different error. The
    // abort reason travels as `cause` of the thrown TurnError.
    const callerAborted = runOptions.signal?.aborted === true;
    interrupted = callerAborted;
    const runError: unknown = callerAborted
      ? (runOptions.signal?.reason as unknown)
      : error;
    // A concurrency failure means the request was denied or its lease was
    // lost; it outranks the generic turn error Pi reports for it. A slot
    // timeout caused by the run budget outranks that abort too.
    const concurrencyFailure = concurrency?.failure();
    const useConcurrencyFailure =
      concurrencyFailure !== undefined &&
      (!callerAborted ||
        isInstance(concurrencyFailure, ConcurrencyTimeoutError));
    const extensionError =
      callerAborted || useConcurrencyFailure
        ? undefined
        : findPiExtensionError(runError);
    const failureUsage = runUsage();
    runAttempt.progress.usage = copyUsage(failureUsage);
    const failure = useConcurrencyFailure
      ? withUsage(concurrencyFailure, failureUsage)
      : extensionError
        ? new ExtensionError(extensionError.message, {
            cause: runError,
            usage: failureUsage,
          })
        : toRunFailure(runError, failureUsage, ownFailure);
    const { progress } = runAttempt;
    // The caller starts such a run again and reports nothing.
    if (!(mayRestart && canRestart(failure, progress))) {
      // runcell stopped the turn itself, so a thread keeps its tool calls as
      // after an abort. Without any, it stays as it was before the run.
      if (progress.sandboxFailed && progress.toolExecuted) interrupted = true;
      await reportFailure(failure);
    }
    throw failure;
  } finally {
    await concurrency?.dispose();
    // The capture writes a resumed journal under the same name again.
    await resumedJournalRemoval;
    // An interrupted turn is kept too, so the next run on the thread picks
    // the conversation up where the caller stopped it.
    if ((outcome.succeeded || interrupted) && threadInternals) {
      // A failed capture destroys the session, and an owned sandbox is
      // disposed regardless of how the capture went.
      const captured = await bestEffort(() =>
        captureContinuation({
          session,
          readJournalBytes: resume =>
            startingSandbox
              ? Promise.resolve(savedJournal)
              : readJournalFromSandbox(sandboxContext, resume),
          interrupted: interrupted || graceEnded,
          // A stored journal that did not decode must not be extended.
          previous: continuation && storedContinuation,
          removeJournal,
          previousJournal: continuation?.journal,
        }),
      );
      if (captured) {
        threadInternals.continuation = {
          ...captured,
          ...(workDirName !== undefined ? { workDir: workDirName } : {}),
        };
      } else {
        // A completed turn outdates the previous journal, so neutral replay
        // replaces it. The messages of an interrupted turn are unchanged, so
        // the previous journal still matches them and stays.
        if (outcome.succeeded) {
          threadInternals.continuation = undefined;
        }
        await bestEffort(() => session.destroy());
      }
    } else {
      await bestEffort(() => session.destroy());
    }
    await endSandboxUse();
  }
}

function withUsage(error: ConcurrencyError, usage: RunUsage): ConcurrencyError {
  if (error.usage === undefined) {
    defineUsage(error, usage);
  }
  return error;
}

function withAccount(error: Error, account: CredentialAccount): void {
  Object.defineProperty(error, 'account', {
    value: copyAccount(account),
    configurable: true,
    enumerable: true,
  });
}

/**
 * Turn a post-session failure into the error the run rejects with. The error
 * this run raised itself (`ownFailure`) carries the reconciled usage directly
 * and keeps its identity; every other value — harness errors, tool errors,
 * caller abort reasons, even instances of runcell's own error classes from
 * elsewhere — is wrapped in a `TurnError` that carries the usage, with the
 * original as `cause`. Foreign objects are never mutated or inspected.
 */
function toRunFailure(
  error: unknown,
  usage: RunUsage,
  ownFailure: TurnError | IncompleteResultError | undefined,
): Error {
  if (ownFailure !== undefined && error === ownFailure) {
    defineUsage(ownFailure, usage);
    return ownFailure;
  }
  return new TurnError(failureMessage(error), { cause: error, usage });
}

function failureMessage(error: unknown): string {
  let message: string;
  try {
    if (error instanceof Error && typeof error.message === 'string') {
      message = error.message;
    } else {
      message = String(error);
    }
  } catch {
    return 'Agent turn failed.';
  }
  return appendCredentialGuidance(message);
}

/**
 * Fail a `local`/`agentDir` run before any model work when nothing could
 * possibly authenticate: the directory has no `auth.json` and the
 * environment has no provider keys. The error says exactly what to do,
 * because this is the failure AI coding agents hit when they configure
 * `credentials: 'local'` without the one-time interactive human login.
 */
async function assertFileCredentialsPresent(
  plan: ConcreteCredentialPlan,
  retriedUsage: RunUsage | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (plan.mode !== 'local' && plan.mode !== 'agentDir') {
    return;
  }
  const dir =
    plan.mode === 'local'
      ? (plan.agentDir ?? (await loadPiCodingAgent()).getAgentDir())
      : plan.path;
  const authFile = path.join(dir, 'auth.json');
  if (existsSync(authFile)) {
    return;
  }
  if (Object.keys(collectProviderEnv(env)).length > 0) {
    // Provider env keys can still authenticate this run.
    return;
  }
  throw new CredentialError(
    `No credentials found: ${authFile} does not exist and the environment ` +
      'has no provider API keys. Either a human runs `npx pi` and types ' +
      '/login once (interactive; an AI agent cannot do this step), or set ' +
      'a provider API key such as ANTHROPIC_API_KEY. ' +
      'See https://runcell.run/credentials',
    { usage: copyUsage(retriedUsage) },
  );
}

/**
 * Append actionable guidance to the two credential failures Pi reports at
 * request time. The error message is the documentation the caller — human
 * or AI agent — actually reads.
 */
function appendCredentialGuidance(message: string): string {
  if (message.includes('runcell.run/credentials')) {
    return message;
  }
  // Pi words this "for provider: x", "for \"x\"" or, from its preflight,
  // "for x."; a model it could not resolve reads "for the selected model".
  const noKey =
    /No API key (?:found )?for (?:provider:? )?(?!the selected model)"?([\w-]+)"?/.exec(
      message,
    );
  if (noKey?.[1]) {
    return (
      `${message} — set ${providerToEnvPrefix(noKey[1])} in the ` +
      "environment, or use credentials: 'local' after a human runs " +
      '`npx pi` and types /login. See https://runcell.run/credentials'
    );
  }
  const refresh = /OAuth refresh failed for ([\w-]+)/.exec(message);
  if (refresh?.[1]) {
    return (
      `${message} — the stored ${refresh[1]} login can no longer refresh. ` +
      'A human must run `npx pi` and /login again, or switch to an API ' +
      `key (${providerToEnvPrefix(refresh[1])}). ` +
      'See https://runcell.run/credentials'
    );
  }
  return message;
}

const INTERRUPTED_CAPTURE_TIMEOUT_MS = 10_000;
/** How long a run waits for each removal of its journal from the sandbox. */
const REMOVE_JOURNAL_TIMEOUT_MS = 5_000;

/**
 * How long an aborted run still waits for the message of its accepted
 * submission: as long as an interrupted run waits for its sandbox.
 */
const SUBMISSION_GRACE_MS = INTERRUPTED_CAPTURE_TIMEOUT_MS;

/**
 * Flush Pi's journal into the sandbox (leaves it running), or take it directly
 * from the harness when no sandbox reads it, and return it as the thread's
 * continuation. The stream loop of an interrupted run can end
 * before Pi's abort has settled the turn; detaching then would freeze the
 * turn and the stored state would refuse every later prompt, so such a turn
 * is not captured. An interrupted run also stops waiting for a sandbox that
 * no longer answers, so its cancellation still settles the run.
 */
async function captureContinuation({
  session,
  readJournalBytes,
  interrupted,
  previous,
  removeJournal,
  previousJournal,
}: {
  session: {
    hasUnfinishedTurn(): boolean;
    detach(): Promise<HarnessAgentResumeSessionState>;
  };
  readJournalBytes: (
    resume: HarnessAgentResumeSessionState,
  ) => Promise<Uint8Array | null | undefined>;
  interrupted: boolean;
  /** The capture this run resumed from; only its new bytes are compressed. */
  previous: PiContinuation | undefined;
  removeJournal: (
    resume: Promise<HarnessAgentResumeSessionState>,
  ) => Promise<void>;
  /** The journal `previous` decodes to. */
  previousJournal: Uint8Array | undefined;
}): Promise<PiContinuation | undefined> {
  if (interrupted && session.hasUnfinishedTurn()) {
    return undefined;
  }
  const detached = session.detach();
  const capture = detached.then(async resume => {
    const bytes = await readJournalBytes(resume);
    if (!bytes) {
      return undefined;
    }
    // The harness rewrites the journal when a compaction made old tool results
    // unused, so the previous capture may no longer be a prefix of it.
    const appendedOnly =
      previousJournal !== undefined &&
      Buffer.compare(
        bytes.subarray(0, previousJournal.length),
        previousJournal,
      ) === 0;
    return {
      engine: 'pi' as const,
      resume,
      ...captureJournal(bytes, appendedOnly ? previous : undefined),
    };
  });
  try {
    return await (interrupted
      ? withTimeout(capture, INTERRUPTED_CAPTURE_TIMEOUT_MS)
      : capture);
  } finally {
    // Outside the capture timeout, so a slow removal does not lose a capture.
    await removeJournal(detached);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Capture did not complete within ${ms} ms.`));
      }, ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Teardown is best-effort: a failure only degrades the next run and yields
 * `undefined`.
 */
async function bestEffort<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

/** Combine agent-level and per-run callbacks; each side stays best-effort. */
function mergeEvents(
  agent: AgentEvents | undefined,
  run: AgentEvents | undefined,
): AgentEvents | undefined {
  if (!agent || !run) {
    return agent ?? run;
  }
  // Field list must track AgentEvents; a missing key would silently drop
  // that callback's run-level side.
  const both =
    <TArgs extends unknown[]>(
      a: ((...args: TArgs) => void) | undefined,
      b: ((...args: TArgs) => void) | undefined,
    ) =>
    (...args: TArgs) => {
      safeEmit(a, ...args);
      safeEmit(b, ...args);
    };
  return {
    onText: both(agent.onText, run.onText),
    onToolCall: both(agent.onToolCall, run.onToolCall),
    onToolResult: both(agent.onToolResult, run.onToolResult),
    onFileChange: both(agent.onFileChange, run.onFileChange),
    onRepair: both(agent.onRepair, run.onRepair),
    onFinish: both(agent.onFinish, run.onFinish),
    onError: both(agent.onError, run.onError),
    onCredentialFallback: both(
      agent.onCredentialFallback,
      run.onCredentialFallback,
    ),
    onCredentialSelected: both(
      agent.onCredentialSelected,
      run.onCredentialSelected,
    ),
    onConcurrency: both(agent.onConcurrency, run.onConcurrency),
    onSandbox: both(agent.onSandbox, run.onSandbox),
    onModelRequest: both(agent.onModelRequest, run.onModelRequest),
    onEngineEvent: both(agent.onEngineEvent, run.onEngineEvent),
  };
}

/**
 * A compressed Pi journal plus what it encodes: `journalGz` is a gzip stream
 * of `journalMembers` concatenated members for the journal's first
 * `journalBytes` bytes, identified by `journalPrefixHash` (see
 * `hashJournalPrefix`). `journalFullGzBytes` is the stream's size the last
 * time it was a single member. The cache fields let the next capture gzip
 * only the bytes Pi appended, and decide when to re-gzip the whole journal.
 */
interface CapturedJournal {
  journalGz: string;
  journalBytes: number;
  journalPrefixHash: string;
  journalMembers: number;
  journalFullGzBytes: number;
}

/** Bytes hashed at each end of a captured journal to recognise it next turn. */
const JOURNAL_HASH_WINDOW_BYTES = 64 * 1024;
/**
 * A capture re-gzips the whole journal as one member once the stream would
 * hold more than this many members, or would exceed its last single-member
 * size by more than this factor. Every member restarts gzip's 32 KiB window,
 * so an unbounded stream of small turns compresses noticeably worse than one
 * member; the growth factor bounds that overhead, the member count bounds the
 * stream for many tiny appends, and the full gzip stays amortised. Exported
 * for testing.
 */
export const JOURNAL_MAX_MEMBERS = 64;
export const JOURNAL_REGZIP_GROWTH = 1.25;

interface PiContinuation extends Partial<CapturedJournal> {
  engine: 'pi';
  resume: HarnessAgentResumeSessionState;
  journalGz: string;
}

/** A continuation whose journal decoded, ready to re-materialize. */
interface DecodedPiContinuation {
  resume: HarnessAgentResumeSessionState;
  journal: Uint8Array;
}

/**
 * Decode a stored journal, or `undefined` when its bytes are damaged. gunzip
 * accepts a stream cut between two members and ignores a later member whose
 * first bytes are damaged, so the length must match `journalBytes` too. A
 * thread written before that field existed has one member and no length.
 */
function decodePiContinuation(
  continuation: PiContinuation | undefined,
): DecodedPiContinuation | undefined {
  if (!continuation) {
    return undefined;
  }
  const { resume, journalGz, journalBytes } = continuation;
  try {
    const journal = gunzipFromBase64(journalGz);
    return journalBytes === undefined || journal.length === journalBytes
      ? { resume, journal }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read a Pi continuation from a thread's opaque state, or `undefined` when
 * absent or malformed. A resume state that froze an unfinished turn is
 * unusable too: the harness would refuse a new prompt on it until the turn
 * is continued, so it falls back to replay. The incremental-capture cache
 * fields are optional so a thread written before they existed still resumes
 * (its next capture is a full gzip). Exported for testing.
 */
export function readPiContinuation(
  continuation: ThreadContinuation | undefined,
): PiContinuation | undefined {
  if (
    continuation?.engine === 'pi' &&
    typeof continuation.journalGz === 'string' &&
    continuation.resume != null &&
    (continuation.resume as { continueFrom?: unknown }).continueFrom == null
  ) {
    const {
      journalBytes,
      journalPrefixHash,
      journalMembers,
      journalFullGzBytes,
    } = continuation;
    const cache =
      isCount(journalBytes) &&
      typeof journalPrefixHash === 'string' &&
      isCount(journalMembers) &&
      journalMembers >= 1 &&
      isCount(journalFullGzBytes)
        ? {
            journalBytes,
            journalPrefixHash,
            journalMembers,
            journalFullGzBytes,
          }
        : {};
    return {
      engine: 'pi',
      resume: continuation.resume as HarnessAgentResumeSessionState,
      journalGz: continuation.journalGz,
      ...cache,
    };
  }
  return undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Copies of a thread store the same journal file name and can run at the same
 * time in one workspace, so every run reads and writes its own file.
 */
function withOwnJournalFile(
  resume: HarnessAgentResumeSessionState,
): HarnessAgentResumeSessionState {
  const data = resume.data as { sessionFileName?: unknown } | undefined;
  return typeof data?.sessionFileName === 'string'
    ? {
        ...resume,
        data: { ...data, sessionFileName: `${randomUUID()}.jsonl` },
      }
    : resume;
}

function journalPath(
  workDir: string,
  resume: HarnessAgentResumeSessionState,
): string | undefined {
  const sessionFileName = (resume as { data?: { sessionFileName?: unknown } })
    .data?.sessionFileName;
  return typeof sessionFileName === 'string'
    ? `${workDir}/.pi-sessions/${sessionFileName}`
    : undefined;
}

async function writeJournal({
  session,
  workDir,
  continuation,
  abortSignal,
}: {
  session: Experimental_SandboxSession;
  workDir: string;
  continuation: DecodedPiContinuation;
  abortSignal?: AbortSignal;
}): Promise<void> {
  const path = journalPath(workDir, continuation.resume);
  if (!path) {
    return;
  }
  await session.writeBinaryFile({
    path,
    content: continuation.journal,
    ...(abortSignal ? { abortSignal } : {}),
  });
}

async function readJournalFromSandbox(
  sandboxContext: SandboxContext | undefined,
  resume: HarnessAgentResumeSessionState,
): Promise<Uint8Array | null | undefined> {
  if (!sandboxContext) {
    return undefined;
  }
  const path = journalPath(sandboxContext.workDir, resume);
  if (!path) {
    return undefined;
  }
  return sandboxContext.session.readBinaryFile({ path });
}

/**
 * Compress a journal, reusing the previous capture when the journal still
 * starts with the bytes it encodes: only the appended tail is gzipped and
 * added as a new gzip member, so per-turn cost tracks the turn, not the whole
 * conversation. Any mismatch (journal rewritten, truncated, or no cache
 * fields) and the member/growth limits fall back to a full gzip. The result
 * always decodes with a plain `gunzipSync`. Exported for testing.
 */
export function captureJournal(
  bytes: Uint8Array,
  previous: Partial<CapturedJournal> | undefined,
): CapturedJournal {
  const prefixLength = previous?.journalBytes;
  if (
    previous?.journalGz !== undefined &&
    previous.journalPrefixHash !== undefined &&
    previous.journalMembers !== undefined &&
    previous.journalFullGzBytes !== undefined &&
    prefixLength !== undefined &&
    prefixLength <= bytes.length &&
    hashJournalPrefix(bytes, prefixLength) === previous.journalPrefixHash
  ) {
    if (prefixLength === bytes.length) {
      return {
        journalGz: previous.journalGz,
        journalBytes: prefixLength,
        journalPrefixHash: previous.journalPrefixHash,
        journalMembers: previous.journalMembers,
        journalFullGzBytes: previous.journalFullGzBytes,
      };
    }
    if (previous.journalMembers < JOURNAL_MAX_MEMBERS) {
      const stream = Buffer.concat([
        Buffer.from(previous.journalGz, 'base64'),
        gzipSync(bytes.subarray(prefixLength)),
      ]);
      if (
        stream.length <=
        previous.journalFullGzBytes * JOURNAL_REGZIP_GROWTH
      ) {
        return {
          journalGz: stream.toString('base64'),
          journalBytes: bytes.length,
          journalPrefixHash: hashJournalPrefix(bytes, bytes.length),
          journalMembers: previous.journalMembers + 1,
          journalFullGzBytes: previous.journalFullGzBytes,
        };
      }
    }
  }
  const journalGz = gzipSync(bytes);
  return {
    journalGz: journalGz.toString('base64'),
    journalBytes: bytes.length,
    journalPrefixHash: hashJournalPrefix(bytes, bytes.length),
    journalMembers: 1,
    journalFullGzBytes: journalGz.length,
  };
}

/**
 * Identify the first `length` bytes of a journal by hashing a bounded window
 * at each end, so the per-turn check costs O(window), not O(journal). This
 * relies on how Pi's `SessionManager` writes its session file: it creates the
 * file once and then only appends entries (`appendFileSync`); its one in-place
 * rewrite, the version migration on open, changes the header line, which the
 * leading window covers; branching only moves the in-memory leaf and appends;
 * forks and new sessions go to a different file name, with a different header
 * on its first line. A truncation shrinks the file below `length`, and a
 * truncate-then-append changes the trailing window. Only a same-length
 * rewrite confined to the bytes between the two windows would go unnoticed,
 * and nothing in Pi writes the file that way. The harness can shorten old
 * tool results in the stored copy after a compaction, both in the sandbox and
 * in the direct hand-over; `captureContinuation` compares
 * the bytes themselves and drops the previous capture then.
 */
function hashJournalPrefix(bytes: Uint8Array, length: number): string {
  const hash = createHash('sha256');
  if (length <= 2 * JOURNAL_HASH_WINDOW_BYTES) {
    hash.update(bytes.subarray(0, length));
  } else {
    hash.update(bytes.subarray(0, JOURNAL_HASH_WINDOW_BYTES));
    hash.update(bytes.subarray(length - JOURNAL_HASH_WINDOW_BYTES, length));
  }
  return hash.digest('hex');
}

/**
 * Get the sandbox session for a run: reattach to the sandbox `sessionId` names
 * when `resume` is set and the provider supports it, otherwise create one.
 */
async function acquireSandboxSession(
  provider: SandboxProvider,
  {
    sessionId,
    resume,
    isVercelWithNewId,
    disposeSession,
    abortSignal,
  }: {
    sessionId: string;
    resume: boolean;
    isVercelWithNewId: boolean;
    disposeSession: (session: HarnessV1NetworkSandboxSession) => Promise<void>;
    abortSignal?: AbortSignal;
  },
): Promise<HarnessV1NetworkSandboxSession> {
  if (isVercelWithNewId && abortSignal) {
    abortSignal.throwIfAborted();
    // Without the signal: Vercel can still create the sandbox of a cancelled
    // request, and nothing would know that it exists. No other run knows the
    // new id, so the sandbox can be destroyed once it exists. With an id from
    // the caller, another process could be using the sandbox by then.
    const creation = Promise.resolve(provider.createSession({ sessionId }));
    try {
      return await unlessAborted(creation, abortSignal);
    } catch (error) {
      if (abortSignal.aborted) {
        creation.then(disposeSession).catch(() => undefined);
      }
      throw error;
    }
  }
  const options = { sessionId, ...(abortSignal ? { abortSignal } : {}) };
  return resume && provider.resumeSession
    ? provider.resumeSession(options)
    : provider.createSession(options);
}

function gunzipFromBase64(data: string): Uint8Array {
  return new Uint8Array(gunzipSync(Buffer.from(data, 'base64')));
}

/**
 * Choose the sandbox provider and session id for a run. A live sandbox handle
 * is reused (its lifecycle stays with the caller) and pins a stable session id
 * so repeated runs share the same workspace; otherwise a provider is created
 * from the per-run or agent-level sandbox option.
 */
export function resolveRunSandbox({
  config,
  runOptions,
  workDirName,
}: {
  config: ResolvedAgentConfig;
  runOptions: RuntimeRunOptions;
  workDirName?: string | undefined;
}): {
  provider: SandboxProvider;
  tracked: TrackedSandbox;
  sessionId: string | undefined;
  ownsSandbox: boolean;
  /** Whether the workspace files can still exist after the run. */
  outlivesRun: boolean;
  fileCallLimits: FileCallLimits;
  stopGrepEarly: boolean;
  /**
   * Set when the run may start before its sandbox: a Vercel sandbox created for
   * this run, so that its workspace starts empty even with a snapshot.
   */
  workingDirectoryKey?: string | undefined;
  /**
   * Set when the run may start before its `custom` sandbox: the directory that
   * the caller says every session of the provider reports.
   */
  statedWorkingDirectory?: string | undefined;
  /** Where runcell puts the workspace without asking such a sandbox. */
  ownWorkingDirectory?: string | undefined;
  /** Whether such a sandbox is created before anything needs it. */
  eagerStart?: boolean;
} {
  const reused = getSandboxInternals(runOptions.sandbox);
  if (reused) {
    return {
      provider: createReusedSandboxProvider(reused),
      tracked: reused.tracked,
      sessionId: reused.sessionToken,
      ownsSandbox: false,
      outlivesRun: true,
      fileCallLimits: reused.fileCallLimits,
      stopGrepEarly: reused.stopGrepEarly,
    };
  }

  const sandboxConfig = runSandboxConfig({ config, runOptions });
  return {
    provider: createSandboxProvider(sandboxConfig, workDirName),
    tracked: trackSandbox(sandboxConfig.type, 'run'),
    sessionId: runOptions.sessionId,
    ownsSandbox: true,
    outlivesRun:
      sandboxConfig.type === 'host' || sandboxConfig.type === 'custom',
    fileCallLimits: fileCallLimitsFor(sandboxConfig),
    stopGrepEarly: sandboxConfig.type === 'virtual',
    ...(sandboxConfig.type === 'vercel' && runOptions.sessionId === undefined
      ? {
          workingDirectoryKey: workingDirectoryKey(sandboxConfig),
          ownWorkingDirectory: ownWorkingDirectory(sandboxConfig),
          eagerStart: sandboxConfig.eagerStart === true,
        }
      : {}),
    ...(sandboxConfig.type === 'custom' && runOptions.sessionId === undefined
      ? { statedWorkingDirectory: sandboxConfig.defaultWorkingDirectory }
      : {}),
  };
}

function runSandboxConfig({
  config,
  runOptions,
}: Pick<RuntimeRunInput, 'config' | 'runOptions'>): SandboxConfig {
  return runOptions.sandbox !== undefined
    ? resolveSandboxConfig(runOptions.sandbox)
    : config.sandbox;
}

function recordThreadTurn(
  threadInternals: ReturnType<typeof getThreadInternals>,
  prompt: string,
  text: string,
  data: unknown,
): void {
  if (!threadInternals) {
    return;
  }
  appendThreadMessages(threadInternals, [
    { role: 'user', content: prompt },
    { role: 'agent', content: text, data },
  ]);
}

const REPAIR_ISSUES_MAX_LENGTH = 4000;

/** A long issue list is cut, so what the model reads stays bounded. */
function boundIssues(issues: string): string {
  return issues.length > REPAIR_ISSUES_MAX_LENGTH
    ? `${issues.slice(0, REPAIR_ISSUES_MAX_LENGTH)} […]`
    : issues;
}

/**
 * The repair turn names the fields of the last rejected submission so the
 * model corrects them instead of guessing.
 */
function repairPrompt(
  rejectedIssues: string | undefined,
  instructions: string | undefined,
): string {
  const base =
    'Call submitResult now with a valid structured result for the previous task.';
  return joinSections(
    rejectedIssues === undefined
      ? base
      : `${base} The previous submitResult call was rejected by schema validation: ${rejectedIssues}`,
    instructions,
  );
}

function createTools({
  tools,
  runContext,
  schema,
  builtinTools,
  onSubmit,
  onReject,
  repairInstructions,
}: {
  tools: AgentOptions['tools'];
  runContext: RunContext;
  schema: AgentSchema | undefined;
  builtinTools?: AgentOptions['tools'];
  onSubmit: (value: unknown) => void;
  onReject: (issues: string) => void;
  repairInstructions: string | undefined;
}): ToolSet {
  const out: ToolSet = {};

  for (const [name, definition] of Object.entries(tools ?? {})) {
    out[name] = createHostTool(definition, runContext);
  }
  // Built-in tool names are reserved, so these never collide with user tools.
  for (const [name, definition] of Object.entries(builtinTools ?? {})) {
    out[name] = createHostTool(definition, runContext);
  }

  if (schema) {
    out['submitResult'] = tool({
      description: 'Submit the final structured result for this run.',
      inputSchema: toUnvalidatedToolInputSchema(schema),
      execute(input) {
        // Harness may execute a parsed tool call even when it marked the call
        // invalid, so inputSchema is not an enforcement boundary. Validate
        // here before accepting the terminal submission. Keep synchronous
        // schemas synchronous; async Standard Schema validators are awaited by
        // Harness before their tool result is submitted to Pi.
        const validation = schema['~standard'].validate(input);
        const accept = (result: StandardSchemaV1.Result<unknown>) => {
          if (result.issues !== undefined) {
            const issues = boundIssues(
              formatStandardSchemaIssues(result.issues),
            );
            onReject(issues);
            throw new Error(joinSections(issues, repairInstructions));
          }
          onSubmit(result.value);
          return { ok: true };
        };
        return isPromiseLike(validation)
          ? Promise.resolve(validation).then(accept)
          : accept(validation);
      },
    });
  }

  return out;
}

function toUnvalidatedToolInputSchema<TSchema extends AgentSchema>(
  schema: TSchema,
): FlexibleSchema<InferSchemaOutput<TSchema>> {
  // Preserve the model-facing JSON Schema while leaving execute as the sole
  // user-schema validation boundary. Harness executes invalid parsed calls so
  // submitResult can report a tool error and let the model correct itself.
  const projected = asSchema(toToolInputSchema(schema));
  return jsonSchema<InferSchemaOutput<TSchema>>(() => projected.jsonSchema);
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  if (
    (typeof value !== 'object' || value === null) &&
    typeof value !== 'function'
  ) {
    return false;
  }
  return typeof (value as { then?: unknown }).then === 'function';
}

/**
 * Host tools execute inside their run's context, so a RunCell agent started
 * from a tool becomes a child run (lineage, concurrency limit, budget, cancellation).
 * No provider permit is held while a tool runs.
 */
function createHostTool(
  definition: ToolDefinition,
  runContext: RunContext,
): ToolSet[string] {
  return tool({
    description: definition.description,
    inputSchema: toToolInputSchema(definition.schema),
    execute(input, { toolCallId, abortSignal }) {
      // The harness passes the turn signal: the run signal (caller, parent,
      // time budget) plus the end of the turn. Its type leaves it optional.
      const turnSignal =
        abortSignal ?? runContext.signal ?? new AbortController().signal;
      const controller = new AbortController();
      const abort = () => {
        controller.abort(toolAbortReason(turnSignal.reason));
      };
      if (turnSignal.aborted) {
        abort();
      } else {
        turnSignal.addEventListener('abort', abort, { once: true });
      }
      const release = () => {
        turnSignal.removeEventListener('abort', abort);
      };
      const context: ToolExecuteContext = {
        toolCallId,
        abortSignal: controller.signal,
      };
      let result: unknown;
      try {
        result = runInContext(runContext, () =>
          definition.execute(input, context),
        );
      } catch (error) {
        release();
        throw error;
      }
      if (isPromiseLike(result)) {
        return Promise.resolve(result).finally(release);
      }
      release();
      return result;
    },
  });
}

/**
 * The turn's silent abort after an accepted submitResult is an internal
 * sentinel; a tool still running then sees an ordinary AbortError.
 */
function toolAbortReason(reason: unknown): unknown {
  return reason === PI_SILENT_TURN_ABORT_REASON
    ? new DOMException(
        'The run finished before the tool completed.',
        'AbortError',
      )
    : reason;
}

function toToolInputSchema<TSchema extends AgentSchema>(
  schema: TSchema,
): FlexibleSchema<InferSchemaOutput<TSchema>> {
  if (isZodSchema(schema) || hasStandardJsonSchema(schema)) {
    return schema;
  }

  return jsonSchema<InferSchemaOutput<TSchema>>(
    {},
    {
      validate: async value => {
        const result = await schema['~standard'].validate(value);
        if (result.issues !== undefined) {
          return {
            success: false,
            error: new Error(formatStandardSchemaIssues(result.issues)),
          };
        }
        return {
          success: true,
          value: result.value as InferSchemaOutput<TSchema>,
        };
      },
    },
  );
}

function isZodSchema(schema: AgentSchema): boolean {
  return schema['~standard'].vendor === 'zod';
}

function hasStandardJsonSchema(
  schema: AgentSchema,
): schema is AgentSchema & StandardJSONSchemaV1 {
  const standard = schema['~standard'] as StandardSchemaV1.Props & {
    jsonSchema?: { input?: unknown };
  };
  return typeof standard.jsonSchema?.input === 'function';
}

function formatStandardSchemaIssues(
  issues: readonly StandardSchemaV1.Issue[],
): string {
  if (issues.length === 0) {
    return 'Schema validation failed.';
  }
  return issues
    .map(issue => {
      const path = issue.path?.map(formatPathSegment).join('.') ?? '';
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
}

function formatPathSegment(
  segment: PropertyKey | StandardSchemaV1.PathSegment,
): string {
  if (typeof segment === 'object' && 'key' in segment) {
    return String(segment.key);
  }
  return String(segment);
}

/**
 * Directories per `mkdir -p` command when seeding files. Bounds the command
 * length so deep trees with long names stay well under shell argument limits.
 */
const SEED_MKDIR_BATCH_SIZE = 200;

async function seedFiles({
  session,
  workDir,
  files,
  limits,
  abortSignal,
}: {
  session: SandboxContext['session'];
  workDir: string;
  files: NormalizedFile[];
  limits: FileCallLimits;
  abortSignal?: AbortSignal;
}): Promise<void> {
  // Every `session.run` is a shell spawn (host) or an HTTP round trip
  // (remote), so create all parent directories in a few commands up front
  // instead of one per file. Directories are created explicitly because not
  // every sandbox backend creates parents on write.
  const parentDirs = [
    ...new Set(
      files.map(file =>
        path.posix.dirname(path.posix.join(workDir, file.path)),
      ),
    ),
  ];
  let madeParentDirs = true;
  for (let i = 0; i < parentDirs.length; i += SEED_MKDIR_BATCH_SIZE) {
    // Checked here too, because not every session honours the signal.
    abortSignal?.throwIfAborted();
    const batch = parentDirs.slice(i, i + SEED_MKDIR_BATCH_SIZE);
    const { exitCode } = await session.run({
      command: `mkdir -p ${batch.map(shellQuote).join(' ')}`,
      ...(abortSignal ? { abortSignal } : {}),
    });
    if (exitCode !== 0) madeParentDirs = false;
  }

  const writeSeedFile = async (file: NormalizedFile): Promise<void> => {
    abortSignal?.throwIfAborted();
    const filePath = path.posix.join(workDir, file.path);
    if (file.kind === 'text') {
      await session.writeTextFile({
        path: filePath,
        content: file.text,
        ...(abortSignal ? { abortSignal } : {}),
      });
    } else {
      await session.writeBinaryFile({
        path: filePath,
        content: file.bytes,
        ...(abortSignal ? { abortSignal } : {}),
      });
    }
  };
  // The call for a single file makes its parent directory again, so it is also
  // the way to write if a directory is missing.
  const { batch: batchLimits, writes: maxConcurrentWrites } = limits;
  const writeFiles =
    batchLimits && madeParentDirs ? vercelWriteFiles(session) : undefined;
  const rounds = maxConcurrentWrites === 1 ? [files] : toSeedRounds(files);
  for (const round of rounds) {
    if (!batchLimits || !writeFiles) {
      await forEachConcurrent(round, maxConcurrentWrites, writeSeedFile);
      continue;
    }
    await forEachConcurrent(
      toSeedBatches(round, batchLimits),
      maxConcurrentWrites,
      async batch => {
        abortSignal?.throwIfAborted();
        try {
          await writeFiles(
            batch.map(file => ({
              path: path.posix.join(workDir, file.path),
              content:
                file.kind === 'text' ? Buffer.from(file.text) : file.bytes,
            })),
            abortSignal ? { signal: abortSignal } : undefined,
          );
        } catch (error) {
          if (!isTooLargeError(error)) throw error;
          for (const file of batch) await writeSeedFile(file);
        }
      },
    );
  }
}

/** A file above the byte limit gets a batch of its own. */
function toSeedBatches(
  files: NormalizedFile[],
  limits: { files: number; bytes: number },
): NormalizedFile[][] {
  const batches: NormalizedFile[][] = [];
  let batch: NormalizedFile[] = [];
  let batchBytes = 0;
  for (const file of files) {
    const bytes =
      file.kind === 'text'
        ? Buffer.byteLength(file.text)
        : file.bytes.byteLength;
    if (
      batch.length === 0 ||
      batch.length === limits.files ||
      batchBytes + bytes > limits.bytes
    ) {
      batch = [];
      batchBytes = 0;
      batches.push(batch);
    }
    batch.push(file);
    batchBytes += bytes;
  }
  return batches;
}

/**
 * Split files into rounds that are written one after the other. Paths that
 * differ only in case or Unicode form go into different rounds: a filesystem
 * that stores them as one file keeps the last one, whatever finishes first.
 */
function toSeedRounds(files: NormalizedFile[]): NormalizedFile[][] {
  const rounds: NormalizedFile[][] = [];
  const roundsByPath = new Map<string, number>();
  for (const file of files) {
    const key = file.path.normalize('NFC').toLowerCase();
    const round = roundsByPath.get(key) ?? 0;
    roundsByPath.set(key, round + 1);
    (rounds[round] ??= []).push(file);
  }
  return rounds;
}

/**
 * `costMeasured` is `false` only when tokens were consumed but no cost could
 * be attributed (an unpriced model — cost loss in transit is repaired by
 * {@link finalizeRunUsage}).
 */
function toRunUsage({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  costUsd,
}: PiSessionUsageTotals): RunUsage {
  const totalTokens =
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd,
    costMeasured: totalTokens === 0 || costUsd > 0,
  };
}

/**
 * Produce the run's final usage. When the adapter recorded per-session
 * totals, the run's interval delta over them is authoritative: Pi's session
 * stats pair tokens and cost atomically per assistant message, so the delta
 * is immune to stream completion paths that drop finish-part metadata. The
 * stream-accumulated usage is the fallback when no totals exist.
 */
function finalizeRunUsage(
  streamUsage: PiSessionUsageTotals,
  baseline: PiSessionUsageTotals | undefined,
  totals: PiSessionUsageTotals | undefined,
): RunUsage {
  if (!totals) {
    return toRunUsage(streamUsage);
  }
  const delta = (field: keyof PiSessionUsageTotals) =>
    Math.max(0, totals[field] - (baseline?.[field] ?? 0));
  return toRunUsage({
    inputTokens: delta('inputTokens'),
    outputTokens: delta('outputTokens'),
    cacheReadTokens: delta('cacheReadTokens'),
    cacheWriteTokens: delta('cacheWriteTokens'),
    costUsd: delta('costUsd'),
  });
}

/** The usage of this attempt on top of the run's retried attempts. */
function withPriorUsage(
  prior: RunUsage | undefined,
  current: RunUsage,
): RunUsage {
  if (!prior) {
    return current;
  }
  const total = { ...prior };
  addUsageTotals(total, current);
  return {
    ...toRunUsage(total),
    costMeasured: prior.costMeasured && current.costMeasured,
  };
}

function addUsageTotals(
  target: PiSessionUsageTotals,
  delta: PiSessionUsageTotals,
): void {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.cacheReadTokens += delta.cacheReadTokens;
  target.cacheWriteTokens += delta.cacheWriteTokens;
  target.costUsd += delta.costUsd;
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Read one turn's usage delta from a `finish` stream part. The harness
 * normalizes the adapter's V4 usage into AI SDK's flat shape before it
 * reaches this stream: `inputTokens`/`outputTokens` are totals, the cache
 * buckets live under `inputTokenDetails`, and the adapter's
 * `harnessMetadata` (carrying the turn's catalog-priced dollar cost under
 * `pi.costUsd`) is renamed to `providerMetadata`.
 */
function readTurnUsage(part: Record<string, unknown>): PiSessionUsageTotals {
  const totalUsage = asRecord(part['totalUsage']);
  const inputDetails = asRecord(totalUsage?.['inputTokenDetails']);

  const cacheRead = asCount(inputDetails?.['cacheReadTokens']);
  const cacheWrite = asCount(inputDetails?.['cacheWriteTokens']);
  const inputTotal = asCount(totalUsage?.['inputTokens']);
  const noCache = inputDetails?.['noCacheTokens'];
  const input =
    typeof noCache === 'number' && Number.isFinite(noCache)
      ? noCache
      : Math.max(0, inputTotal - cacheRead - cacheWrite);
  const output = asCount(totalUsage?.['outputTokens']);

  const metadata = asRecord(part['providerMetadata']);
  const costUsd = asCount(asRecord(metadata?.['pi'])?.['costUsd']);

  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    costUsd,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The harness reports a context compaction as a provider-executed tool pair
 * named `compaction` with a generated id. It is lifecycle telemetry
 * (`onEngineEvent` reports it), not a tool the model called, so it is kept
 * out of the tool events, the UI stream and the attempt's tool record. A
 * user tool named `compaction` has a model-issued id and is not affected.
 */
function isSyntheticCompactionPart(part: {
  type: string;
  [key: string]: unknown;
}): boolean {
  return (
    (part.type === 'tool-call' || part.type === 'tool-result') &&
    part['toolName'] === 'compaction' &&
    part['providerExecuted'] === true &&
    typeof part['toolCallId'] === 'string' &&
    part['toolCallId'].startsWith('harness-compaction-')
  );
}

async function handleStreamPart({
  part,
  events,
  fileChanges,
  sessionId,
  appendText,
  setFinishReason,
  addUsage,
  setStreamError,
  markToolExecuted,
}: {
  part: { type: string; [key: string]: unknown };
  events: AgentOptions['events'];
  fileChanges: FileChangeReader;
  sessionId: string;
  appendText: (id: string, delta: string) => void;
  setFinishReason: (reason: string) => void;
  addUsage: (usage: PiSessionUsageTotals) => void;
  setStreamError: (cause: unknown) => void;
  markToolExecuted: (toolCallId: string) => void;
}): Promise<void> {
  switch (part.type) {
    case 'text-delta': {
      const delta = typeof part['text'] === 'string' ? part['text'] : '';
      appendText(typeof part['id'] === 'string' ? part['id'] : '', delta);
      safeEmit(events?.onText, delta);
      return;
    }

    case 'tool-call': {
      const name = typeof part['toolName'] === 'string' ? part['toolName'] : '';
      if (name && name !== 'submitResult') {
        // Any real tool (including fileChange, which reports a sandbox write)
        // means the attempt has side effects; a credentials fallback must
        // not re-run it.
        const id =
          typeof part['toolCallId'] === 'string' ? part['toolCallId'] : '';
        markToolExecuted(id);
        const input = part['input'];
        safeEmit(events?.onToolCall, {
          id,
          name,
          // The harness shares the flat fileChange payload with the result
          // part, so observers get their own copy.
          input:
            name === 'fileChange' && isFileChangePayload(input)
              ? { ...input }
              : input,
        });
      }
      return;
    }

    case 'tool-result': {
      const name = typeof part['toolName'] === 'string' ? part['toolName'] : '';
      if (name === 'fileChange') {
        if (isFileChangePayload(part['output'])) {
          await fileChanges.add(part['output']);
        }
        return;
      }
      if (name && name !== 'submitResult') {
        fileChanges.reportAfterChanges(() => {
          safeEmit(events?.onToolResult, {
            id:
              typeof part['toolCallId'] === 'string' ? part['toolCallId'] : '',
            name,
            output: part['output'],
          });
        });
      }
      return;
    }

    case 'finish': {
      const reason =
        typeof part['finishReason'] === 'string'
          ? part['finishReason']
          : 'unknown';
      addUsage(readTurnUsage(part));
      // `onFinish` reports a turn whose file changes are all reported. A failed
      // read throws before `setFinishReason` marks `onFinish` as emitted.
      await fileChanges.settled();
      setFinishReason(reason);
      safeEmit(events?.onFinish, { sessionId, finishReason: reason });
      return;
    }

    case 'error':
      setStreamError(part['error']);
      return;
  }
}

interface FileChangeReader {
  /** Read a changed file back. With a limit of 1 it resolves when that is done. */
  add(change: FileChangePayload): Promise<void>;
  /** Call `report` when every change added so far is recorded and reported. */
  reportAfterChanges(report: () => void): void;
  /** Resolves when every change is recorded, or rejects with a failed read. */
  settled(): Promise<void>;
}

/**
 * Reads changed files back from the sandbox, and records and reports them in the
 * order of the changes. With a limit above 1 the stream goes on meanwhile.
 */
function createFileChangeReader({
  getSandboxContext,
  changedFiles,
  maxConcurrentReads,
  abortSignal,
  isRunOver,
  mayFail,
  onFileChange,
  onFailure,
}: {
  getSandboxContext: () => SandboxContext | undefined;
  changedFiles: Map<string, ChangedFile>;
  maxConcurrentReads: number;
  abortSignal?: AbortSignal;
  /** Whether the run returned while a file was read. */
  isRunOver: () => boolean;
  /** Whether the run succeeds without a file that cannot be read. */
  mayFail: () => boolean;
  onFileChange?: (file: ChangedFile) => void;
  onFailure: (error: unknown) => void;
}): FileChangeReader {
  const read = async (
    change: FileChangePayload,
  ): Promise<Uint8Array | null> => {
    // `isRunOver`: a queued read must not start on a sandbox that the run left.
    const sandboxContext = getSandboxContext();
    if (!sandboxContext || change.event === 'delete' || isRunOver()) {
      return null;
    }
    return sandboxContext.session.readBinaryFile({
      path: path.posix.join(
        sandboxContext.workDir,
        assertSafeWorkspacePath(change.path),
      ),
      ...(abortSignal ? { abortSignal } : {}),
    });
  };
  const record = (bytes: Uint8Array | null, change: FileChangePayload) => {
    if (change.event === 'delete') {
      changedFiles.delete(change.path);
      return;
    }
    if (bytes == null) {
      return;
    }
    const safePath = assertSafeWorkspacePath(change.path);
    const previous = changedFiles.get(safePath);
    const file: ChangedFile = {
      path: safePath,
      change: previous?.change === 'create' ? 'create' : change.event,
      bytes,
    };
    changedFiles.set(safePath, file);
    safeEmit(onFileChange, file);
  };

  if (maxConcurrentReads === 1) {
    return {
      async add(change) {
        const bytes = await read(change);
        if (!isRunOver()) record(bytes, change);
      },
      reportAfterChanges(report) {
        report();
      },
      settled: () => Promise.resolve(),
    };
  }

  interface PendingChange {
    change: FileChangePayload;
    reports: (() => void)[];
  }
  let latest: PendingChange | undefined;
  const reads = createConcurrentCalls<PendingChange, Uint8Array | null>({
    limit: maxConcurrentReads,
    onFailure,
    call: pending =>
      read(pending.change).catch((error: unknown) => {
        if (mayFail()) return null;
        throw error;
      }),
    consume: (bytes, pending) => {
      if (isRunOver()) return;
      record(bytes, pending.change);
      if (latest === pending) latest = undefined;
      for (const report of pending.reports) report();
    },
  });
  return {
    add(change) {
      latest = { change, reports: [] };
      reads.add(latest);
      return Promise.resolve();
    },
    reportAfterChanges(report) {
      if (latest) latest.reports.push(report);
      else report();
    },
    async settled() {
      await reads.settled();
      // The run already reported `onFinish`.
      if (isRunOver()) throw new Error('The run is over.');
    },
  };
}

interface FileChangePayload {
  event: 'create' | 'modify' | 'delete';
  path: string;
}

function isFileChangePayload(value: unknown): value is FileChangePayload {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const event = (value as { event?: unknown }).event;
  const filePath = (value as { path?: unknown }).path;
  return (
    (event === 'create' || event === 'modify' || event === 'delete') &&
    typeof filePath === 'string'
  );
}

async function createPiSettings(
  config: Omit<ResolvedAgentConfig, 'credentials'> & {
    credentials: SessionCredentials;
    maxConcurrentReads: number;
  },
  providerEnv: Record<string, string>,
  runThinkingLevel?: PiThinkingLevel,
  providerRequestGate?: PiProviderRequestGate,
  conversationId?: string,
  events?: AgentEvents,
  onProviderResponse?: CredentialLease['onResponse'],
  onAnswered?: () => void,
  onSessionStart?: PiHarnessSettings['onSessionStart'],
  onTextDropped?: PiHarnessSettings['onTextDropped'],
  priorTurns?: PiPriorTurns,
  cwdInUserMessages?: boolean,
): Promise<PiHarnessSettings> {
  const { credentials, model, systemPrompt, extensions } = config;
  const thinkingLevel = runThinkingLevel ?? config.thinkingLevel;
  // A WebSocket reports no responses, so a pool that observes them gets SSE
  // unless the caller chose a transport.
  const transport =
    config.transport ?? (onProviderResponse ? 'sse' : undefined);
  const base = {
    model,
    maxConcurrentReads: config.maxConcurrentReads,
    ...(conversationId !== undefined
      ? {
          // Keep application identifiers out of provider keys and journal paths.
          providerSessionId: createHash('sha256')
            .update('runcell:conversation:v1\0')
            .update(conversationId)
            .digest('hex'),
        }
      : {}),
    ...(priorTurns ? { priorTurns } : {}),
    ...(providerRequestGate ? { providerRequestGate } : {}),
    ...(onProviderResponse
      ? {
          onProviderResponse: ({ status, headers }: PiProviderResponse) => {
            safeEmit(onProviderResponse, { status, headers });
          },
        }
      : {}),
    ...(events?.onModelRequest || onAnswered
      ? {
          onProviderRequest: (
            event: Parameters<
              NonNullable<PiHarnessSettings['onProviderRequest']>
            >[0],
          ) => {
            if (event.outcome === 'completed') onAnswered?.();
            if (!events?.onModelRequest) return;
            const { usage: measured, ...request } = event;
            const usage = measured
              ? toRunUsage({
                  inputTokens: measured.input,
                  outputTokens: measured.output,
                  cacheReadTokens: measured.cacheRead,
                  cacheWriteTokens: measured.cacheWrite,
                  costUsd: measured.cost.total,
                })
              : undefined;
            safeEmit(events.onModelRequest, {
              ...request,
              ...(usage ? { usage } : {}),
            });
          },
        }
      : {}),
    ...(events?.onEngineEvent
      ? {
          onEngineEvent: (event: PiEngineEvent) => {
            safeEmit(events.onEngineEvent, event);
          },
        }
      : {}),
    ...(onSessionStart ? { onSessionStart } : {}),
    ...(onTextDropped ? { onTextDropped } : {}),
    ...(cwdInUserMessages ? { cwdInUserMessages } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(transport ? { transport } : {}),
    ...(config.httpIdleTimeoutMs !== undefined
      ? { httpIdleTimeoutMs: config.httpIdleTimeoutMs }
      : {}),
    // Removes data for good, so only an explicit `false` may do it.
    ...(config.keepCompactedToolResults === false
      ? { keepCompactedToolResults: false }
      : {}),
    ...(systemPrompt
      ? {
          appendSystemPromptOverride: (sections: string[]) => [
            ...sections,
            systemPrompt,
          ],
        }
      : {}),
    ...(extensions.length > 0
      ? {
          extensionFactories: extensions,
          // Importing the extension is the trust decision — its tools just
          // work. Discovery from ~/.pi and project dirs stays off.
          activateAllExtensionTools: true,
        }
      : {}),
  } satisfies PiHarnessSettings;

  switch (credentials.mode) {
    case 'env':
      return { ...base, auth: { customEnv: providerEnv } };

    case 'apiKeys':
      return { ...base, auth: { apiKeys: credentials.keys } };

    case 'local':
      return {
        ...base,
        agentDir:
          credentials.agentDir ?? (await loadPiCodingAgent()).getAgentDir(),
      };

    case 'agentDir':
      return { ...base, agentDir: credentials.path };

    case 'shared':
      return {
        ...base,
        piCredentials: createSharedCredentialStore(
          credentials.key,
          credentials.store,
          providerRequestGate !== undefined,
        ),
      };
  }
}

function collectProviderEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!value) {
      continue;
    }
    if (
      key.endsWith('_API_KEY') ||
      key.endsWith('_BASE_URL') ||
      key === 'ANTHROPIC_AUTH_TOKEN' ||
      key === 'VERCEL_OIDC_TOKEN'
    ) {
      out[key] = value;
    }
  }
  return out;
}

function providerToEnvPrefix(provider: string): string {
  const normalized = provider.toUpperCase().replace(/[- ]/g, '_');
  if (normalized === 'VERCEL_AI_GATEWAY') {
    return 'AI_GATEWAY_API_KEY';
  }
  return `${normalized}_API_KEY`;
}

/*
 * Adapt runcell's shared {@link CredentialStore} (a whole-blob store with a
 * distributed lock) to pi-ai's per-provider `CredentialStore` contract, which
 * is what Pi 0.80's `ModelRuntime` consumes.
 *
 * Blob compatibility: runcell's `AuthBlob` is `Record<providerId,
 * StoredCredential>` and `StoredCredential` is assignable to pi-ai's
 * `Credential` (`{ type: 'api_key', key?, env? }` / `{ type: 'oauth', access,
 * refresh, expires, ... }`), which is also the on-disk shape of Pi's `auth.json`.
 * Blobs written by runcell ≤ 1.1.x (through Pi 0.79's AuthStorage) therefore
 * keep working unchanged — no migration step.
 *
 * Every write runs under the store's lock on the whole blob, so `modify`'s
 * read-modify-write is atomic across processes exactly as pi-ai requires (an
 * OAuth refresh in one deployment cannot clobber a rotation in another).
 * Reads use the store's `readShared` when it has one, else the lock.
 *
 * A run with a limiter always reads under the lock. Otherwise parallel runs
 * would ask for a slot all at once, and a limiter that keeps its slots in the
 * same database loses them while their holders wait for a connection.
 *
 * Pi reads credentials on every request, so concurrent reads share one
 * read of the blob. A write drops the shared read before and after it
 * runs, so a read that starts after the write never sees older data.
 */
function createSharedCredentialStore(
  key: string,
  store: CredentialStore,
  hasLimiter: boolean,
): PiCredentialStore {
  let sharedRead: Promise<AuthBlob | undefined> | undefined;
  const readLocked = (): Promise<AuthBlob | undefined> =>
    store.withLock(key, current => Promise.resolve({ result: current }));
  const readBlob = (): Promise<AuthBlob | undefined> => {
    if (!sharedRead) {
      const stored =
        store.readShared && !hasLimiter
          ? store.readShared(key).then(blob => blob ?? readLocked())
          : readLocked();
      const read: Promise<AuthBlob | undefined> = stored.finally(() => {
        if (sharedRead === read) {
          sharedRead = undefined;
        }
      });
      sharedRead = read;
    }
    return sharedRead;
  };
  const writeBlob = async <T>(
    fn: (
      current: AuthBlob | undefined,
    ) => Promise<{ result: T; next?: AuthBlob }>,
  ): Promise<T> => {
    sharedRead = undefined;
    try {
      return await store.withLock(key, fn);
    } finally {
      sharedRead = undefined;
    }
  };

  return {
    async read(providerId) {
      const current = await readBlob();
      return current?.[providerId];
    },

    async list() {
      const current = await readBlob();
      return Object.entries(current ?? {}).map(([providerId, credential]) => ({
        providerId,
        type: credential.type,
      }));
    },

    modify(providerId, fn) {
      return writeBlob(async current => {
        const existing = current?.[providerId];
        const updated = await fn(existing);
        // `undefined` means "leave the entry unchanged" per the pi-ai contract.
        if (updated === undefined) {
          return { result: existing };
        }
        const next: AuthBlob = {
          ...current,
          [providerId]: updated,
        };
        return { result: updated, next };
      });
    },

    async delete(providerId) {
      await writeBlob(current => {
        if (!current || !(providerId in current)) {
          return Promise.resolve({ result: undefined });
        }
        const { [providerId]: _removed, ...rest } = current;
        return Promise.resolve({ result: undefined, next: rest });
      });
    },
  };
}

function joinSections(...sections: (string | undefined)[]): string {
  return sections
    .map(section => section?.trim())
    .filter((section): section is string => Boolean(section))
    .join('\n\n');
}
