import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import { forEachConcurrent, HARNESS_ID } from '@local/harness-pi-raw';
import { unlessAborted } from './abort.js';
import { InvalidOptionError, SandboxAttachError } from './errors.js';
import type { NormalizedFile } from './files.js';
import {
  createSandboxProvider,
  createVirtualSandboxProvider,
  fileCallLimitsFor,
  findSandboxSession,
  resolveSandboxConfig,
  unsupportedAttach,
  type FileCallLimits,
  type SandboxConfig,
  type SandboxOption,
  type SandboxProvider,
} from './sandbox.js';
import {
  observeSandbox,
  trackSandbox,
  type SandboxObserver,
  type TrackedSandbox,
} from './sandbox-events.js';
import {
  parseSandboxReference,
  type SandboxReference,
} from './sandbox-reference.js';
import { assertSafeWorkspacePath } from './paths.js';
import {
  expectedWorkingDirectory,
  makeWorkDir,
  rememberWorkingDirectory,
  workingDirectoryKey,
} from './sandbox-start.js';
import { seedFiles } from './seed-files.js';
import { shellQuote } from './shell.js';
import type { AgentEvents } from './types.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

/** Directory holding the internal agent session journal; hidden from snapshots. */
const AGENT_STATE_DIR = '.pi-sessions';

/** Files above 1 MiB, in the 512-byte blocks that `find -size` counts. */
const SNAPSHOT_LARGE_FILE_BLOCKS = 2048;

/**
 * A live, mutable sandbox resource. Usable directly with no agent: run
 * commands, read/write files, snapshot, and dispose. The same handle can be
 * passed to {@link Agent.run} via the `sandbox` option, in which case the
 * caller owns its lifecycle and runcell never destroys it.
 *
 * Backed by a provider session, so one interface spans the in-memory virtual
 * sandbox, hosted providers, and custom providers. Capabilities that a backend
 * cannot support are reported through {@link Sandbox.capabilities}.
 */
export interface Sandbox {
  /** Stable identifier for the underlying sandbox resource. */
  readonly id: string;
  /** What this backend can do beyond the universal primitives. */
  readonly capabilities: SandboxCapabilities;

  /** Run a shell command and resolve with its result. */
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;

  /** Read a file as raw bytes. Resolves to `null` when it does not exist. */
  readFile(path: string): Promise<Uint8Array | null>;
  /** Read a file as text. Resolves to `null` when it does not exist. */
  readTextFile(path: string): Promise<string | null>;
  /** Write a file, creating parent directories as needed. */
  writeFile(path: string, content: Uint8Array | string): Promise<void>;
  /**
   * Remove a file or directory. No-op when it does not exist; rejects when
   * the path exists but cannot be removed.
   */
  remove(path: string): Promise<void>;

  /**
   * Capture a portable snapshot of the workspace files. This captures files,
   * not running processes. Restore with {@link restoreSandbox}.
   */
  snapshot(): Promise<SandboxSnapshot>;

  /**
   * Resolve a publicly reachable URL for a sandbox-exposed port. Present only
   * when {@link SandboxCapabilities.ports} is `true`.
   */
  exposeUrl?(port: number): Promise<string>;

  /**
   * Run `fn` with exclusive access to `key`, serialized against other `lock`
   * calls for the same key on this handle. An opt-in coordination primitive;
   * runcell never takes this lock on your behalf.
   */
  lock<T>(key: string, fn: () => Promise<T>): Promise<T>;

  /**
   * Name this workspace, so that another process can attach to it with
   * {@link attachSandbox}. The handle stays usable. Rejects with
   * {@link SandboxAttachError} if {@link SandboxCapabilities.resume} is `false`.
   */
  reference(): Promise<SandboxReference>;

  /**
   * Let go of the sandbox without ending it, and resolve with its
   * {@link Sandbox.reference}. Any further operation on this handle rejects, and
   * `destroy` does nothing. The provider can bill the sandbox until somebody
   * attaches to it and destroys it, or until its own timeout.
   */
  detach(): Promise<SandboxReference>;

  /**
   * Dispose the sandbox, also for the other handles that are attached to it.
   * Idempotent; any further operation on the handle rejects with
   * {@link InvalidOptionError}.
   */
  destroy(): Promise<void>;
}

/**
 * What a sandbox backend supports beyond the universal primitives. Lets one
 * interface span providers with very different feature sets.
 */
export interface SandboxCapabilities {
  /** Can expose network ports as public URLs. */
  ports: boolean;
  /** Has a native checkpoint that captures processes, not just files. */
  nativeSnapshot: boolean;
  /** Another process can attach to it with {@link attachSandbox}. */
  resume: boolean;
}

export interface ExecOptions {
  /** Working directory for this command. Defaults to the sandbox workspace. */
  cwd?: string;
  /** Extra environment variables, merged over the sandbox defaults. */
  env?: Record<string, string>;
  /** Abort signal that kills the running command. */
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * A portable, serializable snapshot of a sandbox workspace. File bytes are
 * base64-encoded so the whole value round-trips through `JSON.stringify`.
 */
export interface SandboxSnapshot {
  version: 1;
  files: SnapshotFile[];
}

export interface SnapshotFile {
  /** Workspace-relative path. */
  path: string;
  /** Base64-encoded file bytes. */
  data: string;
}

export interface VirtualSandboxOptions {
  /** Environment variables available to every command. */
  env?: Record<string, string>;
}

export interface CreateSandboxOptions {
  /**
   * Reports the start, the disposal, and your own first use of the sandbox. The
   * runs on it report to the `onSandbox` of their own `events`.
   */
  events?: Pick<AgentEvents, 'onSandbox'>;
}

/**
 * A caller-owned sandbox that starts at its first use: an operation of this
 * handle, a tool of a run that needs the sandbox, or {@link LazySandbox.start}.
 * All of them share one start. After a failed one, the next use tries again
 * with a new sandbox.
 */
export interface LazySandbox extends Omit<
  Sandbox,
  'id' | 'reference' | 'detach'
> {
  /** Identifier of the sandbox, or `undefined` until it has started. */
  readonly id: string | undefined;
  /**
   * Start the sandbox now. Resolves when it is ready, `initialize` included.
   * Does nothing more if it has already started.
   */
  start(): Promise<void>;
  /**
   * Like {@link Sandbox.reference}, or `undefined` until the sandbox has
   * started.
   */
  reference(): Promise<SandboxReference | undefined>;
  /**
   * Like {@link Sandbox.detach}. Waits for a start that has begun. If there is
   * no sandbox, resolves with `undefined`, and the handle is destroyed.
   */
  detach(): Promise<SandboxReference | undefined>;
  /**
   * Dispose the sandbox, also one that is still starting. If nothing started
   * it, nothing starts now. Idempotent, like {@link Sandbox.destroy}.
   */
  destroy(): Promise<void>;
}

export interface LazySandboxOptions extends CreateSandboxOptions {
  /**
   * Prepares the workspace, once, before anything else uses the sandbox. If it
   * fails, the sandbox is destroyed, and the next use starts a new one and
   * calls this again. Use the `sandbox` that it gets and not the handle, which
   * waits for this function. `signal` aborts when the handle is destroyed.
   */
  initialize?: (
    sandbox: Omit<Sandbox, 'reference' | 'detach' | 'destroy'>,
    context: { signal: AbortSignal },
  ) => Promise<void> | void;
}

/**
 * Create a caller-owned sandbox handle on any configured backend. The handle
 * can be passed to multiple {@link Agent.run} calls to share one live
 * workspace; the caller must eventually call {@link Sandbox.destroy}.
 *
 * Defaults to the bundled virtual sandbox.
 */
export async function createSandbox(
  option: SandboxOption = { type: 'virtual' },
  { events }: CreateSandboxOptions = {},
): Promise<Sandbox> {
  const config = resolveSandboxConfig(option);
  return createHandleFromProvider(
    createSandboxProvider(config),
    config,
    config.type === 'virtual',
    events?.onSandbox,
  );
}

export interface AttachSandboxOptions extends CreateSandboxOptions {
  /**
   * What to do if the sandbox or its workspace no longer exists: reject
   * (`'fail'`, the default), or create a new sandbox with an empty workspace
   * (`'create'`). Every other failure always rejects.
   */
  ifMissing?: 'fail' | 'create';
}

export interface AttachedSandbox {
  sandbox: Sandbox;
  /** `true` for a new, empty workspace, which needs `ifMissing: 'create'`. */
  isNew: boolean;
}

/**
 * Attach to the workspace of a caller-owned sandbox, also one of another
 * process. `option` must be the one that created the sandbox: it has the
 * credentials, which the reference does not. The new handle owns the sandbox as
 * much as every other one that is attached to it.
 *
 * @throws {SandboxAttachError} unless the handle has the same workspace.
 */
export async function attachSandbox(
  reference: SandboxReference,
  option: SandboxOption,
  { ifMissing = 'fail', events }: AttachSandboxOptions = {},
): Promise<AttachedSandbox> {
  const isOneOf: readonly unknown[] = ['fail', 'create'];
  if (!isOneOf.includes(ifMissing)) {
    throw new InvalidOptionError('"ifMissing" must be "fail" or "create".');
  }
  const config = resolveSandboxConfig(option);
  if (!capabilitiesFor(config).resume) throw unsupportedAttach(config.type);
  const parsed = parseSandboxReference(reference);
  if (parsed.type !== config.type) {
    throw new InvalidOptionError(
      `The reference names a ${parsed.type} sandbox, but the option is for ${config.type}.`,
    );
  }
  try {
    const sandbox = await attachToWorkspace(parsed, config, events?.onSandbox);
    return { sandbox, isNew: false };
  } catch (error) {
    if (
      ifMissing === 'create' &&
      error instanceof SandboxAttachError &&
      error.reason === 'missing'
    ) {
      const sandbox = await createSandbox(option, events ? { events } : {});
      return { sandbox, isNew: true };
    }
    throw error;
  }
}

async function attachToWorkspace(
  { sandboxId, sessionId, workspace, createdAt }: SandboxReference,
  config: SandboxConfig,
  onSandbox: AgentEvents['onSandbox'],
): Promise<Sandbox> {
  const workDirName = path.posix.basename(workspace);
  const tracked = trackSandbox(config.type, 'caller', {
    id: sandboxId,
    createdAt,
  });
  const observer = observeSandbox(() => tracked, onSandbox);
  const session = await observer.observeResume(() =>
    findSandboxSession(config, workDirName, sessionId),
  );
  try {
    await assertWorkspaceExists(session, config, workspace);
  } catch (error) {
    // Not destroyed: the sandbox can have data elsewhere, or other users.
    observer.detached();
    throw error;
  }
  return registerHandle({
    session,
    workDir: workspace,
    config,
    observer,
    tracked,
    providerSessionId: sessionId,
    // The same for every handle, so that runs put the workspace where it is.
    sessionToken: workDirName.slice(`${HARNESS_ID}-`.length),
    fileCallLimits: fileCallLimitsFor(config),
    stopGrepEarly: false,
  });
}

/**
 * Only the workspace itself has its random name, so a sandbox without it is
 * another one, or was emptied. A `host` workspace is the `rootDir`, which exists
 * on every machine that has such a directory, so `reference` leaves a file there.
 */
async function assertWorkspaceExists(
  session: HarnessV1NetworkSandboxSession,
  config: SandboxConfig,
  workDir: string,
): Promise<void> {
  const test =
    config.type === 'host'
      ? `[ -f ${shellQuote(workspaceMarker(workDir))} ]`
      : `[ -d ${shellQuote(workDir)} ]`;
  let exitCode: number;
  try {
    ({ exitCode } = await session.run({ command: test }));
  } catch (error) {
    throw new SandboxAttachError('The workspace could not be examined.', {
      reason: 'failed',
      cause: error,
    });
  }
  if (exitCode === 0) return;
  throw exitCode === 1
    ? new SandboxAttachError(
        'The sandbox exists, but it does not have the workspace.',
        { reason: 'missing' },
      )
    : new SandboxAttachError('The workspace could not be examined.', {
        reason: 'failed',
        cause: new Error(`The command ended with exit code ${exitCode}.`),
      });
}

function workspaceMarker(workDir: string): string {
  return path.posix.join(
    workDir,
    AGENT_STATE_DIR,
    `workspace-${path.posix.basename(workDir)}`,
  );
}

/**
 * Internal handle state needed to reuse a sandbox inside an agent run. Not part
 * of the public surface.
 */
interface SandboxInternals {
  reusedSession: HarnessV1NetworkSandboxSession;
  tracked: TrackedSandbox;
  sessionToken: string;
  fileCallLimits: FileCallLimits;
  /** `grep` in this sandbox is just-bash's own; see `PiSessionSettings`. */
  stopGrepEarly: boolean;
}

const internalsRegistry = new WeakMap<Sandbox, SandboxInternals>();

/**
 * Retrieve the reuse state for a runcell-created sandbox handle, or `undefined`
 * for anything else (sandbox options, foreign objects). Internal.
 */
export function getSandboxInternals(
  sandbox: unknown,
): SandboxInternals | undefined {
  return typeof sandbox === 'object' && sandbox !== null
    ? internalsRegistry.get(sandbox as Sandbox)
    : undefined;
}

/**
 * Create an in-memory virtual sandbox. Zero-config and bundled: a bare install
 * runs this with no extra dependencies. Has no ports and no native snapshot,
 * but supports portable file snapshots like every other backend.
 */
export async function createVirtualSandbox(
  options: VirtualSandboxOptions = {},
): Promise<Sandbox> {
  const provider = createVirtualSandboxProvider(
    options.env ? { env: options.env } : {},
  );
  return createHandleFromProvider(
    provider,
    { type: 'virtual' },
    // A caller's PATH may put another grep first.
    options.env?.['PATH'] === undefined,
  );
}

async function createHandleFromProvider(
  provider: SandboxProvider,
  config: SandboxConfig,
  stopGrepEarly: boolean,
  onSandbox?: AgentEvents['onSandbox'],
): Promise<Sandbox> {
  const fileCallLimits = fileCallLimitsFor(config);
  const sessionToken = randomUUID();
  const tracked = trackSandbox(config.type, 'caller');
  const observer = observeSandbox(() => tracked, onSandbox);
  const session = await observer
    .observeStart(provider)
    .createSession({ sessionId: sessionToken });
  try {
    return await openWorkspace({
      session,
      root: session.defaultWorkingDirectory,
      config,
      observer,
      tracked,
      providerSessionId: sessionToken,
      sessionToken,
      fileCallLimits,
      stopGrepEarly,
    });
  } catch (error) {
    await observer.dispose(session).catch(() => undefined);
    throw error;
  }
}

interface HandleParts {
  session: HarnessV1NetworkSandboxSession;
  workDir: string;
  config: SandboxConfig;
  observer: SandboxObserver;
  tracked: TrackedSandbox;
  /** The id with which the provider made the sandbox. */
  providerSessionId: string;
  sessionToken: string;
  fileCallLimits: FileCallLimits;
  stopGrepEarly: boolean;
}

/** Make the workspace of a handle in `root` and wrap its session. */
async function openWorkspace({
  root,
  ...parts
}: Omit<HandleParts, 'workDir'> & { root: string }): Promise<SessionSandbox> {
  // Match the working directory the harness composes for this session, so
  // the handle and later agent runs operate on exactly the same files.
  const workDir = path.posix.join(root, workspaceName(parts.sessionToken));
  const setup = await parts.session.run({
    command: `mkdir -p ${shellQuote(workDir)}`,
  });
  if (setup.exitCode !== 0) {
    throw commandError('Failed to create sandbox workspace', setup);
  }
  return registerHandle({ ...parts, workDir });
}

function registerHandle(parts: HandleParts): SessionSandbox {
  const { session, workDir, tracked } = parts;
  const sandbox = new SessionSandbox(parts);
  internalsRegistry.set(sandbox, {
    reusedSession: guardSession(session, path.posix.dirname(workDir)),
    tracked,
    sessionToken: parts.sessionToken,
    fileCallLimits: parts.fileCallLimits,
    stopGrepEarly: parts.stopGrepEarly,
  });
  return sandbox;
}

function workspaceName(sessionToken: string): string {
  return `${HARNESS_ID}-${sessionToken}`;
}

/**
 * Create a caller-owned handle like {@link createSandbox}, without starting a
 * sandbox. Runs on it ask the model first, and only a tool that needs the
 * sandbox starts it.
 */
export function createLazySandbox(
  option: SandboxOption = { type: 'virtual' },
  { initialize, events }: LazySandboxOptions = {},
): LazySandbox {
  if (initialize !== undefined && typeof initialize !== 'function') {
    throw new InvalidOptionError('"initialize" must be a function.');
  }
  return new LazySessionSandbox(
    resolveSandboxConfig(option),
    initialize,
    events?.onSandbox,
  );
}

/** What a run needs of a lazy handle. Internal. */
export interface LazySandboxInternals {
  readonly sessionToken: string;
  readonly fileCallLimits: FileCallLimits;
  readonly stopGrepEarly: boolean;
  /** The sandbox of the latest start. */
  readonly tracked: TrackedSandbox;
  /** Whether a start has begun and has not failed. */
  readonly isStarted: boolean;
  /** The reuse state, once the sandbox is ready. */
  readonly live: SandboxInternals | undefined;
  /**
   * Where the workspace will be, if a run can ask the model before the start.
   * The same for every run from the first one on.
   */
  workingDirectory(): string | undefined;
  /** What the start writes after `initialize`, by path. */
  readonly files: ReadonlyMap<string, NormalizedFile>;
  /** Add the files of a run. Only before the start. */
  addFiles(files: readonly NormalizedFile[]): void;
  /** Start the sandbox, or wait for the start that has begun. */
  open(): Promise<SandboxInternals>;
}

const lazyRegistry = new WeakMap<LazySandbox, LazySandboxInternals>();

/** The state of a handle from {@link createLazySandbox}. Internal. */
export function getLazySandboxInternals(
  sandbox: unknown,
): LazySandboxInternals | undefined {
  return typeof sandbox === 'object' && sandbox !== null
    ? lazyRegistry.get(sandbox as LazySandbox)
    : undefined;
}

/** Whether the caller owns this sandbox, started or not. Internal. */
export function isSandboxHandle(sandbox: unknown): boolean {
  return (
    getSandboxInternals(sandbox) !== undefined ||
    getLazySandboxInternals(sandbox) !== undefined
  );
}

function capabilitiesFor(config: SandboxConfig): SandboxCapabilities {
  switch (config.type) {
    case 'virtual':
      return { ports: false, nativeSnapshot: false, resume: false };
    case 'host':
      return { ports: false, nativeSnapshot: false, resume: true };
    case 'vercel':
      return { ports: true, nativeSnapshot: false, resume: true };
    case 'custom':
      return {
        // The network-session interface always declares getPortUrl, so its
        // mere presence is not a reliable feature signal for custom backends.
        ports: false,
        nativeSnapshot: false,
        resume: config.provider.resumeSession !== undefined,
      };
  }
}

/**
 * Rehydrate a {@link SandboxSnapshot} into a fresh virtual sandbox. Writes the
 * snapshot files back into a new workspace; running processes are not restored.
 */
export async function restoreSandbox(
  snapshot: SandboxSnapshot,
  options: VirtualSandboxOptions = {},
): Promise<Sandbox> {
  const files = validateSnapshot(snapshot);
  const sandbox = await createVirtualSandbox(options);
  try {
    for (const file of files) {
      await sandbox.writeFile(file.path, file.bytes);
    }
  } catch (error) {
    await sandbox.destroy().catch(() => undefined);
    throw error;
  }
  return sandbox;
}

/**
 * Validate a snapshot before any sandbox exists: workspace-safe unique paths
 * and canonical base64. Rejecting up front keeps restore atomic — a hostile or
 * corrupt snapshot never creates a sandbox or writes a single file.
 */
function validateSnapshot(
  snapshot: SandboxSnapshot,
): { path: string; bytes: Uint8Array }[] {
  // Snapshots come from persisted, possibly tampered data; the static types
  // say nothing about what is actually on disk.
  const state: { version?: unknown; files?: unknown } = snapshot;
  if (state.version !== 1 || !Array.isArray(state.files)) {
    throw new InvalidOptionError(
      'Snapshot must be a version 1 SandboxSnapshot.',
    );
  }
  const seen = new Set<string>();
  return snapshot.files.map(file => {
    const safePath = assertSafeWorkspacePath(file.path);
    if (seen.has(safePath)) {
      throw new InvalidOptionError(
        `Snapshot contains duplicate path: ${safePath}`,
      );
    }
    seen.add(safePath);
    const bytes = Buffer.from(file.data, 'base64');
    if (bytes.toString('base64') !== file.data) {
      throw new InvalidOptionError(
        `Snapshot file has invalid base64 data: ${safePath}`,
      );
    }
    return { path: safePath, bytes: new Uint8Array(bytes) };
  });
}

/**
 * Build a sandbox provider that reuses an existing handle's session without
 * ever stopping or destroying it, so the caller keeps ownership. Internal.
 */
export function createReusedSandboxProvider(
  internals: SandboxInternals,
): SandboxProvider {
  return {
    specificationVersion: 'harness-sandbox-v1',
    providerId: 'runcell-reused-sandbox',
    createSession: () => Promise.resolve(internals.reusedSession),
  };
}

/**
 * The same for a lazy handle, which the first session starts. An abort ends
 * only the wait: the start goes on for the other users of the handle, and the
 * handle knows its sandbox. Internal.
 */
export function createLazySandboxProvider(
  internals: LazySandboxInternals,
): SandboxProvider {
  return {
    specificationVersion: 'harness-sandbox-v1',
    providerId: 'runcell-lazy-sandbox',
    createSession: async options => {
      // Before the start, which a cancelled run must not cause.
      options?.abortSignal?.throwIfAborted();
      const opened = internals.open();
      const { reusedSession } = await (options?.abortSignal
        ? unlessAborted(opened, options.abortSignal)
        : opened);
      return reusedSession;
    },
  };
}

/**
 * A view of a session with `stop`/`destroy` neutralized so nothing inside an
 * agent run (harness, adapter, or runcell's own cleanup) can dispose a
 * caller-owned sandbox. All other members forward to the session with the
 * session itself as receiver, so getters backed by `#private` fields keep
 * working, and presence checks (`'restricted' in session`) forward too. The
 * Proxy wraps a fresh target rather than the session: a Proxy must report
 * frozen `stop`/`destroy` properties unchanged, which would defeat the guard.
 */
function guardSession(
  session: HarnessV1NetworkSandboxSession,
  root: string,
): HarnessV1NetworkSandboxSession {
  return new Proxy({} as HarnessV1NetworkSandboxSession, {
    get(_target, prop) {
      if (prop === 'stop' || prop === 'destroy') {
        return () => Promise.resolve();
      }
      // Runs put the workspace below this directory, as the handle did.
      if (prop === 'defaultWorkingDirectory') return root;
      const value = Reflect.get(session, prop, session) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(session)
        : value;
    },
    has(_target, prop) {
      return prop === 'stop' || prop === 'destroy' || prop in session;
    },
  });
}

const DESTROYED = 'Sandbox has been destroyed.';
const DETACHED = 'The sandbox handle has been detached.';

class KeyedLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(fn);
    // Keep the chain alive even if fn rejects, so later calls still run.
    this.tails.set(
      key,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }
}

/**
 * Wraps a provider sandbox session as a public {@link Sandbox}. The session
 * interface is implemented by every backend, so the same wrapper serves the
 * virtual sandbox and hosted/custom providers.
 */
class SessionSandbox implements Sandbox {
  readonly id: string;
  readonly capabilities: SandboxCapabilities;

  readonly workDir: string;
  private readonly session: HarnessV1NetworkSandboxSession;
  private readonly maxConcurrentReads: number;
  private readonly observer: SandboxObserver;
  private readonly locks = new KeyedLocks();
  private endedBy: 'destroy' | 'detach' | undefined;
  private destroyPromise: Promise<void> | undefined;
  private detachPromise: Promise<SandboxReference> | undefined;

  constructor(private readonly parts: HandleParts) {
    const { session, config, workDir, fileCallLimits, observer } = parts;
    const capabilities = capabilitiesFor(config);
    this.session = session;
    this.id = session.id;
    this.capabilities = capabilities;
    this.workDir = workDir;
    this.maxConcurrentReads = fileCallLimits.reads;
    this.observer = observer;
    if (capabilities.ports) {
      this.exposeUrl = async (port: number) => {
        this.beginUse();
        return (await this.session.getPortEndpoint({ port })).url;
      };
    }
  }

  exposeUrl?: (port: number) => Promise<string>;

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    this.beginUse();
    const result = await this.session.run({
      command,
      workingDirectory: options.cwd ?? this.workDir,
      ...(options.env ? { env: options.env } : {}),
      ...(options.signal ? { abortSignal: options.signal } : {}),
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  async readFile(filePath: string): Promise<Uint8Array | null> {
    this.beginUse();
    return this.session.readBinaryFile({ path: this.resolve(filePath) });
  }

  async readTextFile(filePath: string): Promise<string | null> {
    this.beginUse();
    return this.session.readTextFile({ path: this.resolve(filePath) });
  }

  async writeFile(
    filePath: string,
    content: Uint8Array | string,
  ): Promise<void> {
    this.beginUse();
    const target = this.resolve(filePath);
    if (typeof content === 'string') {
      await this.session.writeTextFile({ path: target, content });
    } else {
      await this.session.writeBinaryFile({ path: target, content });
    }
  }

  async remove(filePath: string): Promise<void> {
    this.beginUse();
    const result = await this.session.run({
      command: `rm -rf -- ${shellQuote(this.resolve(filePath))}`,
    });
    if (result.exitCode !== 0) {
      throw commandError(`Failed to remove ${filePath}`, result);
    }
  }

  async snapshot(): Promise<SandboxSnapshot> {
    this.beginUse();
    // NUL-separated so names with whitespace or newlines survive intact. Large
    // files are listed again after an empty record: they are read one at a
    // time, so that concurrent reads do not hold many of them in memory.
    const listFiles = 'find . -type f -print0';
    const listLargeFiles = `find . -type f -size +${SNAPSHOT_LARGE_FILE_BLOCKS} -print0 2>/dev/null`;
    const listing = await this.session.run({
      command:
        this.maxConcurrentReads > 1
          ? `${listFiles} && { printf '\\0'; ${listLargeFiles}; true; }`
          : listFiles,
      workingDirectory: this.workDir,
    });
    if (listing.exitCode !== 0) {
      throw commandError('Failed to list sandbox workspace files', listing);
    }
    const records = listing.stdout.split('\0');
    const emptyRecord = records.indexOf('');
    const separator = emptyRecord === -1 ? records.length : emptyRecord;
    const largePaths = new Set(
      records.slice(separator + 1).map(workspaceRelativePath),
    );
    const paths = records
      .slice(0, separator)
      .map(workspaceRelativePath)
      .filter(entry => !isAgentStatePath(entry))
      .sort();

    const contents = new Map<string, string>();
    const readFiles = (batch: string[], maxConcurrentReads: number) =>
      forEachConcurrent(batch, maxConcurrentReads, async relativePath => {
        const bytes = await this.session.readBinaryFile({
          path: path.posix.join(this.workDir, relativePath),
        });
        if (bytes != null) {
          contents.set(relativePath, Buffer.from(bytes).toString('base64'));
        }
      });
    await readFiles(
      paths.filter(entry => !largePaths.has(entry)),
      this.maxConcurrentReads,
    );
    await readFiles(
      paths.filter(entry => largePaths.has(entry)),
      1,
    );

    const files: SnapshotFile[] = [];
    for (const relativePath of paths) {
      const data = contents.get(relativePath);
      if (data !== undefined) files.push({ path: relativePath, data });
    }
    return { version: 1, files };
  }

  lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    // Checked at execution time: the handle may be destroyed while queued.
    return this.locks.run(key, () => {
      this.assertActive();
      return fn();
    });
  }

  /** The same workspace for its preparation, which is not a use of it. */
  withoutEvents(): SessionSandbox {
    return new SessionSandbox({
      ...this.parts,
      observer: {
        ...this.observer,
        used: () => undefined,
        detached: () => undefined,
        dispose: () => Promise.resolve(),
      },
    });
  }

  async reference(): Promise<SandboxReference> {
    this.assertActive();
    const { config, tracked, providerSessionId } = this.parts;
    const { type } = config;
    if (!this.capabilities.resume || type === 'virtual') {
      throw unsupportedAttach(type);
    }
    if (type === 'host') {
      const marker = shellQuote(workspaceMarker(this.workDir));
      const result = await this.session.run({
        command: `mkdir -p "$(dirname ${marker})" && : > ${marker}`,
      });
      if (result.exitCode !== 0) {
        throw commandError('Failed to mark the sandbox workspace', result);
      }
    }
    const age = performance.now() - (tracked.startedAt ?? performance.now());
    return {
      version: 1,
      type,
      sandboxId: tracked.id,
      sessionId: providerSessionId,
      workspace: this.workDir,
      createdAt: tracked.createdAt ?? Math.round(Date.now() - age),
    };
  }

  detach(): Promise<SandboxReference> {
    if (!this.detachPromise) {
      const detached = this.letGo();
      this.detachPromise = detached;
      detached.catch(() => {
        this.detachPromise = undefined;
      });
    }
    return this.detachPromise;
  }

  private async letGo(): Promise<SandboxReference> {
    const reference = await this.reference();
    // `destroy` can have come first.
    this.assertActive();
    this.endedBy = 'detach';
    internalsRegistry.delete(this);
    this.observer.detached();
    return reference;
  }

  destroy(): Promise<void> {
    // The sandbox can belong to another worker by now.
    if (this.endedBy === 'detach') return Promise.resolve();
    this.destroyPromise ??= (async () => {
      this.endedBy = 'destroy';
      internalsRegistry.delete(this);
      if (this.parts.config.type === 'host') await this.removeMarker();
      await this.observer.dispose(this.session);
    })();
    return this.destroyPromise;
  }

  /** Nobody can attach to a `host` workspace after its end, as elsewhere. */
  private async removeMarker(): Promise<void> {
    const marker = shellQuote(workspaceMarker(this.workDir));
    try {
      await this.session.run({
        command: `[ ! -f ${marker} ] || { rm -f ${marker}; rmdir "$(dirname ${marker})" 2>/dev/null; }`,
      });
    } catch {
      // The files of the caller stay in any case.
    }
  }

  private beginUse(): void {
    this.assertActive();
    this.observer.used();
  }

  private assertActive(): void {
    if (this.endedBy === undefined) return;
    throw new InvalidOptionError(
      this.endedBy === 'destroy' ? DESTROYED : DETACHED,
    );
  }

  private resolve(filePath: string): string {
    return path.posix.join(this.workDir, assertSafeWorkspacePath(filePath));
  }
}

/** The handle whose `initialize` is calling, if any. */
const initializing = new AsyncLocalStorage<{
  handle: LazySandbox;
  isOver: boolean;
}>();

class LazySessionSandbox implements LazySandbox {
  readonly capabilities: SandboxCapabilities;
  exposeUrl?: (port: number) => Promise<string>;

  private readonly provider: SandboxProvider;
  private readonly fileCallLimits: FileCallLimits;
  private readonly stopGrepEarly: boolean;
  private readonly sessionToken = randomUUID();
  private readonly locks = new KeyedLocks();
  private readonly files = new Map<string, NormalizedFile>();
  private readonly end = new AbortController();
  /** Cleanups that the provider did not confirm; `destroy` repeats them. */
  private readonly failedCleanups: (() => Promise<void>)[] = [];
  private tracked: TrackedSandbox;
  private opening: Promise<SessionSandbox> | undefined;
  private live: SessionSandbox | undefined;
  private directory: string | undefined;
  private destroyPromise: Promise<void> | undefined;
  private detachPromise: Promise<SandboxReference | undefined> | undefined;
  private isDetached = false;

  constructor(
    private readonly config: SandboxConfig,
    private readonly initialize: LazySandboxOptions['initialize'],
    private readonly onSandbox: AgentEvents['onSandbox'],
  ) {
    this.capabilities = capabilitiesFor(config);
    this.provider = createSandboxProvider(
      config,
      workspaceName(this.sessionToken),
    );
    this.fileCallLimits = fileCallLimitsFor(config);
    this.stopGrepEarly = config.type === 'virtual';
    this.tracked = trackSandbox(config.type, 'caller');
    if (this.capabilities.ports) {
      this.exposeUrl = async port => {
        const sandbox = await this.open();
        if (!sandbox.exposeUrl) throw new Error('The sandbox has no ports.');
        return sandbox.exposeUrl(port);
      };
    }
    lazyRegistry.set(this, this.internals());
  }

  get id(): string | undefined {
    return this.live?.id;
  }

  async start(): Promise<void> {
    await this.open();
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    return (await this.open()).exec(command, options);
  }

  async readFile(filePath: string): Promise<Uint8Array | null> {
    return (await this.open()).readFile(filePath);
  }

  async readTextFile(filePath: string): Promise<string | null> {
    return (await this.open()).readTextFile(filePath);
  }

  async writeFile(
    filePath: string,
    content: Uint8Array | string,
  ): Promise<void> {
    return (await this.open()).writeFile(filePath, content);
  }

  async remove(filePath: string): Promise<void> {
    return (await this.open()).remove(filePath);
  }

  async snapshot(): Promise<SandboxSnapshot> {
    return (await this.open()).snapshot();
  }

  /** Needs no sandbox, so it starts none. */
  lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.locks.run(key, () => {
      this.end.signal.throwIfAborted();
      return fn();
    });
  }

  async reference(): Promise<SandboxReference | undefined> {
    this.end.signal.throwIfAborted();
    if (!this.capabilities.resume) throw unsupportedAttach(this.config.type);
    return this.live?.reference();
  }

  detach(): Promise<SandboxReference | undefined> {
    if (!this.detachPromise) {
      const detached = this.letGo();
      this.detachPromise = detached;
      detached.catch(() => {
        this.detachPromise = undefined;
      });
    }
    return this.detachPromise;
  }

  private async letGo(): Promise<SandboxReference | undefined> {
    this.end.signal.throwIfAborted();
    if (!this.capabilities.resume) throw unsupportedAttach(this.config.type);
    let live: SessionSandbox | undefined;
    // Another user of the handle can try again after a failed start.
    while (this.opening && !live) {
      live = await this.opening.catch(() => undefined);
    }
    if (!live) {
      await this.destroy();
      return undefined;
    }
    const reference = await live.detach();
    this.isDetached = true;
    this.end.abort(new InvalidOptionError(DETACHED));
    lazyRegistry.delete(this);
    // `onSandbox` has reported these. Their errors must not hide the reference.
    await Promise.allSettled(this.failedCleanups.map(cleanup => cleanup()));
    return reference;
  }

  destroy(): Promise<void> {
    if (this.isDetached) return Promise.resolve();
    this.destroyPromise ??= (async () => {
      this.end.abort(new InvalidOptionError(DESTROYED));
      lazyRegistry.delete(this);
      const live = await this.opening?.catch(() => undefined);
      const cleanups = [
        ...this.failedCleanups,
        ...(live ? [() => live.destroy()] : []),
      ];
      const results = await Promise.allSettled(
        cleanups.map(cleanup => cleanup()),
      );
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    })();
    return this.destroyPromise;
  }

  private async open(): Promise<SessionSandbox> {
    this.end.signal.throwIfAborted();
    const caller = initializing.getStore();
    if (caller?.handle === this && !caller.isOver) {
      throw new InvalidOptionError(
        'The "initialize" function of a lazy sandbox must use the sandbox that it gets, not the handle.',
      );
    }
    if (!this.opening) {
      const opening = this.begin();
      this.opening = opening;
      // Registered before any caller waits, so a caller that tries again after
      // the failure begins a new start.
      opening.catch(() => {
        this.opening = undefined;
      });
    }
    return this.opening;
  }

  private async begin(): Promise<SessionSandbox> {
    const { signal } = this.end;
    const tracked = trackSandbox(this.config.type, 'caller');
    this.tracked = tracked;
    const observer = observeSandbox(() => tracked, this.onSandbox);
    // Without the signal: a cancelled request can still create a sandbox, and
    // nothing would know that it exists. A new id for each start, because the
    // sandbox of a failed one can still have the earlier id.
    const providerSessionId = randomUUID();
    const session = await observer
      .observeStart(this.provider)
      .createSession({ sessionId: providerSessionId });
    try {
      signal.throwIfAborted();
      const sandbox = await openWorkspace({
        session,
        root: await this.chooseRoot(session),
        config: this.config,
        observer,
        tracked,
        providerSessionId,
        sessionToken: this.sessionToken,
        fileCallLimits: this.fileCallLimits,
        stopGrepEarly: this.stopGrepEarly,
      });
      signal.throwIfAborted();
      await this.runInitialize(sandbox.withoutEvents());
      await seedFiles({
        session,
        workDir: sandbox.workDir,
        files: [...this.files.values()],
        limits: this.fileCallLimits,
        abortSignal: signal,
      });
      signal.throwIfAborted();
      this.files.clear();
      this.live = sandbox;
      return sandbox;
    } catch (error) {
      const cleanup = () => observer.dispose(session);
      await cleanup().catch(() => this.failedCleanups.push(cleanup));
      throw error;
    }
  }

  private async runInitialize(sandbox: SessionSandbox): Promise<void> {
    const { initialize } = this;
    if (!initialize) return;
    const { signal } = this.end;
    const scope = { handle: this, isOver: false };
    try {
      const initialized = initializing.run(scope, async () =>
        initialize(sandbox, { signal }),
      );
      // Nothing waits for it if it has destroyed the handle already.
      initialized.catch(() => undefined);
      // Does not wait for a function that ignores the signal.
      await unlessAborted(initialized, signal);
    } finally {
      scope.isOver = true;
    }
  }

  /** The directory for the workspace: the one that runs expect, if possible. */
  private async chooseRoot(
    session: HarnessV1NetworkSandboxSession,
  ): Promise<string> {
    const { config, directory: expected } = this;
    const actual = session.defaultWorkingDirectory;
    let root = actual;
    if (expected !== undefined && expected !== actual) {
      if (config.type === 'custom') {
        throw new InvalidOptionError(
          `The custom sandbox reports the default working directory ${actual}, but its option "defaultWorkingDirectory" is ${expected}.`,
        );
      }
      const workDir = path.posix.join(
        expected,
        workspaceName(this.sessionToken),
      );
      if (await makeWorkDir(session, workDir)) root = expected;
    }
    if (config.type === 'vercel') {
      const key = workingDirectoryKey(config);
      if (key !== undefined) rememberWorkingDirectory(key, root);
    }
    return root;
  }

  private internals(): LazySandboxInternals {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const handle = this;
    return {
      sessionToken: handle.sessionToken,
      fileCallLimits: handle.fileCallLimits,
      stopGrepEarly: handle.stopGrepEarly,
      files: handle.files,
      get tracked() {
        return handle.tracked;
      },
      get isStarted() {
        return handle.opening !== undefined;
      },
      get live() {
        return getSandboxInternals(handle.live);
      },
      workingDirectory: () =>
        (handle.directory ??= expectedWorkingDirectory(handle.config)),
      addFiles: files => {
        for (const file of files) {
          // Last in the order of writing, also when the path is not new.
          handle.files.delete(file.path);
          handle.files.set(
            file.path,
            // A copy: the caller can change its array before the start.
            file.kind === 'text'
              ? file
              : { ...file, bytes: new Uint8Array(file.bytes) },
          );
        }
      },
      open: async () => {
        const live = getSandboxInternals(await handle.open());
        if (!live) throw new InvalidOptionError(DESTROYED);
        return live;
      },
    };
  }
}

function commandError(
  message: string,
  result: { exitCode: number; stderr: string },
): Error {
  const stderr = result.stderr.trim();
  return new Error(
    `${message} (exit code ${result.exitCode})${stderr ? `: ${stderr}` : '.'}`,
  );
}

function workspaceRelativePath(foundPath: string): string {
  return foundPath.startsWith('./') ? foundPath.slice(2) : foundPath;
}

function isAgentStatePath(relativePath: string): boolean {
  return (
    relativePath === AGENT_STATE_DIR ||
    relativePath.startsWith(`${AGENT_STATE_DIR}/`)
  );
}
