import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import { forEachConcurrent, HARNESS_ID } from '@local/harness-pi-raw';
import { InvalidOptionError } from './errors.js';
import {
  createSandboxProvider,
  createVirtualSandboxProvider,
  fileCallLimitsFor,
  resolveSandboxConfig,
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
import { assertSafeWorkspacePath } from './paths.js';
import { shellQuote } from './shell.js';
import type { AgentEvents } from './types.js';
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
   * Dispose the sandbox. Idempotent; any further operation on the handle
   * rejects with {@link InvalidOptionError}.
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
  /** Can reattach to a previously created live instance. */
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
  const observer = observeSandbox(tracked, onSandbox);
  const session = await observer
    .observeStart(provider)
    .createSession({ sessionId: sessionToken });
  try {
    // Match the working directory the harness composes for this session, so
    // the handle and later agent runs operate on exactly the same files.
    const workDir = path.posix.join(
      session.defaultWorkingDirectory,
      `${HARNESS_ID}-${sessionToken}`,
    );
    const setup = await session.run({
      command: `mkdir -p ${shellQuote(workDir)}`,
    });
    if (setup.exitCode !== 0) {
      throw commandError('Failed to create sandbox workspace', setup);
    }

    const sandbox = new SessionSandbox(
      session,
      capabilitiesFor(config),
      workDir,
      fileCallLimits.reads,
      observer,
    );
    internalsRegistry.set(sandbox, {
      reusedSession: guardSession(session),
      tracked,
      sessionToken,
      fileCallLimits,
      stopGrepEarly,
    });
    return sandbox;
  } catch (error) {
    await observer.dispose(session).catch(() => undefined);
    throw error;
  }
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
): HarnessV1NetworkSandboxSession {
  return new Proxy({} as HarnessV1NetworkSandboxSession, {
    get(_target, prop) {
      if (prop === 'stop' || prop === 'destroy') {
        return () => Promise.resolve();
      }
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

/**
 * Wraps a provider sandbox session as a public {@link Sandbox}. The session
 * interface is implemented by every backend, so the same wrapper serves the
 * virtual sandbox and hosted/custom providers.
 */
class SessionSandbox implements Sandbox {
  readonly id: string;
  readonly capabilities: SandboxCapabilities;

  private readonly session: HarnessV1NetworkSandboxSession;
  private readonly workDir: string;
  private readonly maxConcurrentReads: number;
  private readonly observer: SandboxObserver;
  private readonly locks = new Map<string, Promise<unknown>>();
  private destroyed = false;
  private destroyPromise: Promise<void> | undefined;

  constructor(
    session: HarnessV1NetworkSandboxSession,
    capabilities: SandboxCapabilities,
    workDir: string,
    maxConcurrentReads: number,
    observer: SandboxObserver,
  ) {
    this.session = session;
    this.id = session.id;
    this.capabilities = capabilities;
    this.workDir = workDir;
    this.maxConcurrentReads = maxConcurrentReads;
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
    const previous = this.locks.get(key) ?? Promise.resolve();
    // Re-check at execution time: the handle may be destroyed while queued.
    const result = previous.then(() => {
      this.assertActive();
      return fn();
    });
    // Keep the chain alive even if fn rejects, so later lock calls still run.
    this.locks.set(
      key,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  destroy(): Promise<void> {
    this.destroyPromise ??= (() => {
      this.destroyed = true;
      internalsRegistry.delete(this);
      return this.observer.dispose(this.session);
    })();
    return this.destroyPromise;
  }

  private beginUse(): void {
    this.assertActive();
    this.observer.used();
  }

  private assertActive(): void {
    if (this.destroyed) {
      throw new InvalidOptionError('Sandbox has been destroyed.');
    }
  }

  private resolve(filePath: string): string {
    return path.posix.join(this.workDir, assertSafeWorkspacePath(filePath));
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
