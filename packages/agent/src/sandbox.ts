import { createPatchedJustBashSandboxSession } from './just-bash-env.js';
import { shellQuote } from './shell.js';
import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import { encodeHarnessPathSegment } from '@ai-sdk/harness/utils';
import type {
  Experimental_SandboxDirectoryEntry,
  Experimental_SandboxFileStat,
  Experimental_SandboxProcess,
  Experimental_SandboxSession,
  Experimental_SandboxSpawnOptions,
  Experimental_WritableSandboxProcess,
} from '@ai-sdk/provider-utils';
import {
  execFile,
  spawn as spawnChild,
  type ChildProcess,
} from 'node:child_process';
import fs from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { Writable, type Readable } from 'node:stream';
import { promisify } from 'node:util';
import { InvalidOptionError, SandboxAttachError } from './errors.js';

const HOST_VIRTUAL_ROOT = '/workspace';

/** Where just-bash starts. */
export const VIRTUAL_HOME = '/home/user';
/** The home directory of Vercel's managed images. */
const VERCEL_HOME = '/vercel';
/** Where the work directory of a run can be in a Vercel sandbox. */
const VERCEL_ROOTS = [VERCEL_HOME, '/vercel/sandbox'];
/** Images with another name come from a registry of the caller. */
const VERCEL_MANAGED_IMAGES = 'vercel/sandbox/';

// The only host env vars agent-executed commands inherit by default;
// everything else is opt-in via the host sandbox `env` option.
const SAFE_SYSTEM_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'TZ',
]);

const PROCESS_TREE_KILL_GRACE_MS = 2_000;

const execFileAsync = promisify(execFile);

/**
 * Ends a shell and everything it started: SIGTERM now, SIGKILL after the
 * grace period for whatever is still running. The shell stays in this
 * process's group, so terminal signals reach it as they always did, and
 * only processes observed as live descendants are signalled, never a
 * process group. The escalation timer keeps the process alive so a parent
 * that exits right after cancelling still delivers it. Windows has no
 * process tree signals; `taskkill /t` walks the tree instead.
 */
function terminateProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode) {
    return;
  }
  if (process.platform === 'win32') {
    spawnChild('taskkill', ['/pid', String(pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    }).once('error', () => child.kill());
    return;
  }
  void (async () => {
    const descendants = await listDescendants(pid);
    child.kill('SIGTERM');
    signalProcesses(descendants, 'SIGTERM');
    setTimeout(() => {
      void (async () => {
        const survivors =
          child.exitCode === null && !child.signalCode
            ? await listDescendants(pid)
            : [];
        child.kill('SIGKILL');
        signalProcesses(new Set([...descendants, ...survivors]), 'SIGKILL');
      })();
    }, PROCESS_TREE_KILL_GRACE_MS);
  })();
}

async function listDescendants(rootPid: number): Promise<number[]> {
  const parents = await listProcessParents();
  const tree = [rootPid];
  for (const parent of tree) {
    for (const [pid, ppid] of parents) {
      if (ppid === parent) {
        tree.push(pid);
      }
    }
  }
  return tree.slice(1);
}

// Linux reads /proc, which needs no binary: common Node images ship no
// `ps`. Elsewhere, without `ps`, only the shell itself can be ended.
async function listProcessParents(): Promise<Map<number, number>> {
  if (process.platform === 'linux') {
    const parents = await readProcParents('/proc').catch(() => undefined);
    if (parents) {
      return parents;
    }
  }
  const listing = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid=']).catch(
    () => ({ stdout: '' }),
  );
  const parents = new Map<number, number>();
  for (const line of listing.stdout.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid) {
      parents.set(pid, ppid);
    }
  }
  return parents;
}

/**
 * Parent pid by pid from `/proc/<pid>/stat`, whose line is
 * `pid (comm) state ppid ...`; comm may contain spaces and parentheses,
 * so fields are read after its closing one. Exported for tests.
 */
export async function readProcParents(
  procDir: string,
): Promise<Map<number, number>> {
  const parents = new Map<number, number>();
  for (const entry of await readdir(procDir)) {
    if (!/^[1-9]\d*$/.test(entry)) {
      continue;
    }
    // The process may have exited between readdir and this read.
    const stat = await readFile(
      path.join(procDir, entry, 'stat'),
      'utf8',
    ).catch(() => '');
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    if (ppid > 0) {
      parents.set(Number(entry), ppid);
    }
  }
  return parents;
}

function signalProcesses(pids: Iterable<number>, signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

function isSafeSystemEnvKey(key: string): boolean {
  return SAFE_SYSTEM_ENV_KEYS.has(key) || key.startsWith('LC_');
}

function baseHostEnv(
  env: NodeJS.ProcessEnv,
  inheritHostEnv: boolean | undefined,
): NodeJS.ProcessEnv {
  if (inheritHostEnv) {
    return { ...env };
  }
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (isSafeSystemEnvKey(key)) {
      out[key] = value;
    }
  }
  return out;
}

const VERCEL_SANDBOX_PACKAGE = '@ai-sdk/sandbox-vercel';

/*
 * Import an optional module in a way bundlers cannot statically resolve.
 * `await import('<const string>')` is analyzable: Turbopack/webpack resolve
 * the specifier at build time and hard-fail when the optional package is
 * not installed — the runtime `.catch` fallback never runs. Building the
 * specifier at runtime keeps the decision where it belongs, and the
 * `webpackIgnore` hint covers webpack configurations that would otherwise
 * turn the expression into a context module. Use this for every optional
 * provider import (future sandbox backends included).
 */
function loadOptionalModule(specifier: string): Promise<unknown> {
  const opaque = specifier.split('/').join('/');
  return import(/* webpackIgnore: true */ opaque);
}

/**
 * Creates (and optionally resumes) network sandbox sessions for runcell.
 * runcell acquires the session itself and hands it to the harness, so it
 * also owns the session's disposal. Structurally compatible with the legacy
 * `HarnessV1SandboxProvider` from `@ai-sdk/harness`.
 */
export interface SandboxProvider {
  readonly specificationVersion: 'harness-sandbox-v1';
  readonly providerId: string;
  /**
   * Create a fresh session. `sessionId` is stable per run, so providers that
   * support resume should name the underlying resource after it.
   */
  readonly createSession: (options?: {
    sessionId?: string;
    abortSignal?: AbortSignal;
  }) => PromiseLike<HarnessV1NetworkSandboxSession>;
  /** Reattach to the resource previously created for `sessionId`. */
  readonly resumeSession?: (options: {
    sessionId: string;
    abortSignal?: AbortSignal;
  }) => PromiseLike<HarnessV1NetworkSandboxSession>;
}

export type SandboxOption =
  | 'virtual'
  | VirtualSandboxOption
  | HostSandboxOption
  | VercelSandboxOption
  | CustomSandboxOption;

export interface VirtualSandboxOption {
  type: 'virtual';
}

export interface HostSandboxOption {
  type: 'host';
  rootDir: string;
  isolation: 'external';
  /** Env vars exposed to agent-executed commands; `undefined` entries are dropped. */
  env?: Record<string, string | undefined>;
  /** Pass the full host environment through to agent-executed commands. Default: `false`. */
  inheritHostEnv?: boolean;
}

export interface VercelSandboxOption {
  type: 'vercel';
  image?: string;
  runtime?: string;
  ports?: readonly number[];
  timeout?: number;
  networkPolicy?: unknown;
  name?: string;
  /**
   * Create the sandbox when the run starts, not when a tool first needs it.
   * Then a run whose first answer calls such a tool ends sooner, but every run
   * pays for a sandbox. Default: `false`.
   */
  eagerStart?: boolean;
  [key: string]: unknown;
}

export interface CustomSandboxOption {
  type: 'custom';
  provider: SandboxProvider;
  /**
   * Most file reads or writes runcell starts at once on a session when it seeds
   * files, syncs skills, reads changed files back, or takes a snapshot. Raise it
   * only for a provider that accepts that many calls at once. Tool calls of the
   * model are not limited. Default: `1`.
   */
  maxConcurrentFileCalls?: number;
  /**
   * The absolute path that every session of `provider` reports as its
   * `defaultWorkingDirectory`. With it, runcell calls `createSession` only when
   * a tool first needs the sandbox. Do not set it if callers rely on a call for
   * every run, or if new sessions already hold files that the model must know
   * from the start. Runs with a `sessionId` and `createSandbox()` ignore it.
   * Default: every run creates its sandbox first.
   */
  defaultWorkingDirectory?: string;
}

export type SandboxConfig =
  | { type: 'virtual' }
  | HostSandboxOption
  | VercelSandboxOption
  | CustomSandboxOption;

export function resolveSandboxConfig(sandbox: unknown): SandboxConfig {
  if (sandbox === undefined || sandbox === 'virtual') {
    return { type: 'virtual' };
  }

  if (!isRecord(sandbox)) {
    throw new InvalidOptionError('"sandbox" must be a valid sandbox option.');
  }

  switch (sandbox['type']) {
    case 'virtual':
      return { type: 'virtual' };

    case 'host': {
      if (sandbox['isolation'] !== 'external') {
        throw new InvalidOptionError(
          'Host sandbox mode requires isolation: "external".',
        );
      }

      const rootDir = sandbox['rootDir'];
      if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
        throw new InvalidOptionError(
          'Host sandbox mode requires a non-empty "rootDir".',
        );
      }
      if (!path.isAbsolute(rootDir)) {
        throw new InvalidOptionError(
          `Host sandbox "rootDir" must be absolute, received: ${rootDir}`,
        );
      }

      const inheritHostEnv = sandbox['inheritHostEnv'];
      if (inheritHostEnv !== undefined && typeof inheritHostEnv !== 'boolean') {
        throw new InvalidOptionError(
          'Host sandbox "inheritHostEnv" must be a boolean.',
        );
      }

      const env = sandbox['env'];
      return {
        type: 'host',
        rootDir: path.resolve(rootDir),
        isolation: 'external',
        ...(isRecord(env) ? { env: toOptionalStringRecord(env) } : {}),
        ...(inheritHostEnv !== undefined ? { inheritHostEnv } : {}),
      };
    }

    case 'vercel':
      if (sandbox['sandbox'] !== undefined) {
        throw new InvalidOptionError(
          'Vercel sandbox mode does not accept a pre-created sandbox. Use custom mode instead.',
        );
      }
      return normalizeVercelSandboxConfig(sandbox);

    case 'custom': {
      const provider = sandbox['provider'];
      if (!isSandboxProvider(provider)) {
        throw new InvalidOptionError(
          'Custom sandbox mode requires a valid sandbox provider.',
        );
      }
      const maxConcurrentFileCalls = sandbox['maxConcurrentFileCalls'];
      if (
        maxConcurrentFileCalls !== undefined &&
        !isPositiveInteger(maxConcurrentFileCalls)
      ) {
        throw new InvalidOptionError(
          'Custom sandbox "maxConcurrentFileCalls" must be a positive integer.',
        );
      }
      const defaultWorkingDirectory = sandbox['defaultWorkingDirectory'];
      if (
        defaultWorkingDirectory !== undefined &&
        !isAbsolutePosixPath(defaultWorkingDirectory)
      ) {
        throw new InvalidOptionError(
          'Custom sandbox "defaultWorkingDirectory" must be an absolute POSIX path.',
        );
      }
      return {
        type: 'custom',
        provider,
        ...(maxConcurrentFileCalls !== undefined
          ? { maxConcurrentFileCalls }
          : {}),
        ...(defaultWorkingDirectory !== undefined
          ? { defaultWorkingDirectory }
          : {}),
      };
    }

    default:
      throw new InvalidOptionError('"sandbox" must be a valid sandbox option.');
  }
}

/** Most file calls runcell starts at once on one sandbox session. */
export interface FileCallLimits {
  reads: number;
  writes: number;
  /**
   * Set if one write call may take many files: the most that it takes. `bytes`
   * counts their content. The archive also has their paths, and is compressed.
   */
  batch?: { files: number; bytes: number };
}

export function fileCallLimitsFor(config: SandboxConfig): FileCallLimits {
  switch (config.type) {
    // In-process calls have no round trip to wait for.
    case 'virtual':
    case 'host':
      return { reads: 1, writes: 1 };

    // `@ai-sdk/sandbox-vercel` sends two requests per write, and the first of
    // them is not retried when the service answers 429. Reads are retried.
    //
    // Vercel documents no size limit for an upload. 4 MiB bounds what the
    // parallel uploads hold in memory, and the number of files bounds the work
    // of one request. After a 413 the files are sent one by one.
    case 'vercel':
      return {
        reads: 16,
        writes: 4,
        batch: { files: 1000, bytes: 4 * 1024 * 1024 },
      };

    // The session contract does not promise that concurrent calls work.
    case 'custom': {
      const limit = config.maxConcurrentFileCalls ?? 1;
      return { reads: limit, writes: limit };
    }
  }
}

/**
 * How a run can use a predictable working directory name in a sandbox that is
 * created for it: a check for names that are in use there, or nothing if it
 * has to use a new name. On `host` the directory is only an alias of `rootDir`,
 * which all its runs share anyway. A new `vercel` sandbox is empty unless it
 * starts from a source, a template or a caller's own image, or mounts a drive.
 * A `custom` provider can return a filesystem that earlier or parallel runs
 * also use.
 *
 * A directory that really exists must stay reachable under its own path, in
 * `rootDir` and on this host, where Pi's `fs` calls for the name are rerouted.
 */
export function predictableWorkDirCheck(
  config: SandboxConfig,
): ((name: string) => boolean) | undefined {
  switch (config.type) {
    case 'virtual':
      return () => false;

    case 'host':
      return name =>
        fs.existsSync(path.join(config.rootDir, name)) ||
        fs.existsSync(path.posix.join(HOST_VIRTUAL_ROOT, name));

    case 'vercel':
      return startsEmpty(config)
        ? name =>
            VERCEL_ROOTS.some(root =>
              fs.existsSync(path.posix.join(root, name)),
            )
        : undefined;

    case 'custom':
      return undefined;
  }
}

/**
 * The images of Vercel that make `/vercel`, give it to the user of the sandbox
 * and let that user run `sudo` without a password. Not the `al-` tags, where
 * root owns it. A digest does not say which of the two it is.
 */
const VERCEL_HOME_IMAGE =
  /^vercel\/sandbox\/(?:universal|ubuntu|node|python|arch)(?::(?!al-)[\w.-]+)?$/;

/**
 * The directory in which runcell makes the work directory of a run without
 * asking the sandbox for its default one, or nothing if only the sandbox can
 * tell a directory that its user can write to. A `runtime` names an image with
 * `/vercel` or one without, depending on the version of `@vercel/sandbox`.
 */
export function ownWorkingDirectory(
  config: VercelSandboxOption,
): string | undefined {
  const { image = 'vercel/sandbox/universal', runtime } = config;
  return startsEmpty(config) &&
    runtime === undefined &&
    VERCEL_HOME_IMAGE.test(image)
    ? VERCEL_HOME
    : undefined;
}

function startsEmpty(config: VercelSandboxOption): boolean {
  const { image } = config;
  return (
    config['source'] === undefined &&
    config['template'] === undefined &&
    config['mounts'] === undefined &&
    (image?.startsWith(VERCEL_MANAGED_IMAGES) ?? true)
  );
}

/** `workDirName` is the directory name of the run, unless its session names it. */
export function createSandboxProvider(
  config: SandboxConfig,
  workDirName?: string,
): SandboxProvider {
  switch (config.type) {
    case 'virtual':
      return createVirtualSandboxProvider();

    case 'host':
      return new HostSandboxProvider(config, workDirName);

    case 'vercel':
      return new LazyVercelSandboxProvider(config);

    case 'custom':
      return config.provider;
  }
}

/**
 * Get the existing session `sessionId`. Unlike `resumeSession` of the built-in
 * providers, this never makes an empty one in its place.
 *
 * @throws {SandboxAttachError}
 */
export async function findSandboxSession(
  config: SandboxConfig,
  workDirName: string,
  sessionId: string,
): Promise<HarnessV1NetworkSandboxSession> {
  try {
    switch (config.type) {
      case 'virtual':
        break;
      case 'host':
        // `createSession` would make the directory.
        await stat(config.rootDir);
        return await new HostSandboxProvider(config, workDirName).createSession(
          { sessionId },
        );
      case 'vercel':
        return await new LazyVercelSandboxProvider(config).findSession({
          sessionId,
        });
      case 'custom': {
        const { provider } = config;
        if (provider.resumeSession) {
          return await provider.resumeSession({ sessionId });
        }
      }
    }
  } catch (error) {
    if (
      error instanceof SandboxAttachError ||
      error instanceof InvalidOptionError
    ) {
      throw error;
    }
    const reason = attachFailureReason(config, error);
    throw new SandboxAttachError(ATTACH_FAILURES[reason], {
      reason,
      cause: error,
    });
  }
  throw unsupportedAttach(config.type);
}

export function unsupportedAttach(
  type: SandboxConfig['type'],
): SandboxAttachError {
  return new SandboxAttachError(
    type === 'custom'
      ? 'This custom sandbox cannot be attached to, because its provider has no resumeSession.'
      : `A ${type} sandbox cannot be attached to.`,
    { reason: 'unsupported' },
  );
}

const ATTACH_FAILURES = {
  missing: 'The sandbox no longer exists.',
  denied: 'The provider denied access to the sandbox.',
  failed: 'The provider could not return the sandbox.',
};

function attachFailureReason(
  config: SandboxConfig,
  error: unknown,
): keyof typeof ATTACH_FAILURES {
  if (config.type === 'host') {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    return code === 'EACCES' || code === 'EPERM' ? 'denied' : 'failed';
  }
  if (config.type !== 'vercel') return 'failed';
  const status = vercelErrorStatus(error);
  // 410: it has stopped, and there is no snapshot from which it can start.
  if (status === 404 || status === 410) return 'missing';
  return status === 401 ||
    status === 403 ||
    (error instanceof Error &&
      error.name === 'AI_HarnessSandboxAuthenticationError')
    ? 'denied'
    : 'failed';
}

function isAbsolutePosixPath(value: unknown): value is string {
  return typeof value === 'string' && path.posix.isAbsolute(value);
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

function normalizeVercelSandboxConfig(
  input: Record<string, unknown>,
): VercelSandboxOption {
  // Spread, not keyed assignment: a `__proto__` key from JSON must stay an
  // own property instead of becoming the prototype.
  const { type: _type, ...settings } = input;
  const { eagerStart } = settings;
  if (eagerStart !== undefined && typeof eagerStart !== 'boolean') {
    throw new InvalidOptionError(
      'Vercel sandbox "eagerStart" must be a boolean.',
    );
  }
  return { ...settings, type: 'vercel' };
}

/**
 * The in-memory just-bash sandbox. just-bash runs in-process, so there is
 * nothing to resume. The filesystem is the indexed variant so tree walks
 * (`find`, `grep -R`, snapshots, mirror sync) stay linear; a caller-supplied
 * `fs` in `settings` still wins.
 */
export function createVirtualSandboxProvider(
  settings: { env?: Record<string, string> } = {},
): SandboxProvider {
  return {
    specificationVersion: 'harness-sandbox-v1',
    providerId: 'just-bash-sandbox',
    createSession: async options => {
      // This module imports just-bash, a large emulated shell. Load it with the
      // first session, so that `import('runcell')` does not need it.
      const { IndexedInMemoryFs } = await import('./just-bash-indexed-fs.js');
      return createPatchedJustBashSandboxSession({
        fs: new IndexedInMemoryFs(),
        ...settings,
        ...(options?.abortSignal ? { abortSignal: options.abortSignal } : {}),
      });
    },
  };
}

interface VercelSandboxModule {
  createVercelNetworkSandboxSession(
    options: Record<string, unknown>,
  ): Promise<HarnessV1NetworkSandboxSession>;
  resumeVercelNetworkSandboxSession(
    options: Record<string, unknown>,
  ): Promise<HarnessV1NetworkSandboxSession>;
}

// Keeps the sandbox naming of the legacy `createVercelSandbox` provider, so
// sandboxes created by earlier runcell versions stay resumable.
const VERCEL_SESSION_NAME_PREFIX = 'ai-sdk-harness-session';

// Settings `Sandbox.get` needs to find an existing sandbox on resume. They must
// name the same endpoint and account as `createSession`, because a 404 from the
// lookup makes runcell create the sandbox.
const VERCEL_LOOKUP_KEYS = [
  'baseUrl',
  'fetch',
  'getAuthHeaders',
  'projectId',
  'teamId',
  'token',
] as const;

class LazyVercelSandboxProvider implements SandboxProvider {
  readonly specificationVersion = 'harness-sandbox-v1';
  readonly providerId = 'vercel-sandbox';

  private modulePromise: Promise<VercelSandboxModule> | undefined;

  constructor(private readonly settings: VercelSandboxOption) {}

  createSession = async (options?: {
    sessionId?: string;
    abortSignal?: AbortSignal;
  }): Promise<HarnessV1NetworkSandboxSession> => {
    const vercel = await this.module();
    // `name` only named the bootstrap template in the legacy provider; runcell
    // has no bootstrap, so it never reaches the live sandbox. `eagerStart` is
    // a setting of runcell.
    const {
      type: _type,
      name: _name,
      eagerStart: _eagerStart,
      ...createSettings
    } = this.settings;
    const session = await vercel.createVercelNetworkSandboxSession({
      ...createSettings,
      ...(options?.sessionId
        ? { sandboxId: vercelSandboxName(options.sessionId) }
        : {}),
      ...(options?.abortSignal ? { abortSignal: options.abortSignal } : {}),
    });
    return this.withDestroy(session);
  };

  resumeSession = async (options: {
    sessionId: string;
    abortSignal?: AbortSignal;
  }): Promise<HarnessV1NetworkSandboxSession> => {
    try {
      return await this.findSession(options);
    } catch (error) {
      if (!isVercelNotFoundError(error)) throw error;
    }
    // runcell deletes the sandbox after each run, so the next run with the same
    // id finds none. The journal in the thread restores the conversation.
    const session = await this.createSession(options);
    warnSandboxRecreatedOnce();
    return session;
  };

  /** Get the sandbox with this id, and start it if it has stopped. */
  findSession = async (options: {
    sessionId: string;
    abortSignal?: AbortSignal;
  }): Promise<HarnessV1NetworkSandboxSession> => {
    const vercel = await this.module();
    const lookup: Record<string, unknown> = {};
    for (const key of VERCEL_LOOKUP_KEYS) {
      if (
        Object.hasOwn(this.settings, key) &&
        this.settings[key] !== undefined
      ) {
        lookup[key] = this.settings[key];
      }
    }
    const session = await vercel.resumeVercelNetworkSandboxSession({
      ...lookup,
      sandboxId: vercelSandboxName(options.sessionId),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    });
    return this.withDestroy(session);
  };

  private withDestroy(
    session: HarnessV1NetworkSandboxSession,
  ): HarnessV1NetworkSandboxSession {
    return keepsSnapshotOnStop(this.settings)
      ? session
      : destroyWithoutSnapshot(session);
  }

  private module(): Promise<VercelSandboxModule> {
    this.modulePromise ??= loadVercelSandboxModule();
    return this.modulePromise;
  }
}

/**
 * Whether the caller asked for the snapshot that Vercel writes when a sandbox
 * stops. Vercel also writes it when none of these settings is there.
 */
function keepsSnapshotOnStop(settings: VercelSandboxOption): boolean {
  const { persistent, snapshotExpiration, keepLastSnapshots } = settings;
  if (persistent === false) return false;
  return (
    persistent !== undefined ||
    snapshotExpiration !== undefined ||
    keepLastSnapshots !== undefined
  );
}

/** What runcell uses of the `Sandbox` class of `@vercel/sandbox`. */
interface NativeVercelSandbox {
  stop(): Promise<unknown>;
  delete(): Promise<void>;
}

/**
 * How long a deletion may take before runcell also stops the sandbox. Stopping
 * and deleting a real sandbox took at most 2.4 s. A stop writes a snapshot, so
 * the limit leaves time for the SDK to repeat a request that failed.
 */
const VERCEL_DELETE_LIMIT_MS = 15_000;

/**
 * Make `destroy` delete the sandbox while it runs. The adapter stops it first,
 * and Vercel then writes a snapshot that outlives the sandbox and is billed.
 *
 * Snapshots of sessions that reached their timeout stay. The SDK can delete all
 * snapshots of a sandbox, also one that the caller takes at that moment, or a
 * single one, also if another sandbox still starts from it.
 *
 * `sandbox` is a protected member of the adapter's session. If another adapter
 * version has none, `destroy` stays as it is.
 */
function destroyWithoutSnapshot(
  session: HarnessV1NetworkSandboxSession,
): HarnessV1NetworkSandboxSession {
  const { sandbox } = session as { sandbox?: unknown };
  if (!isNativeVercelSandbox(sandbox)) return session;

  const destroy = async () => {
    // A sandbox that keeps running is billed until its timeout.
    let stopped: Promise<unknown> | undefined;
    const stop = () => (stopped ??= sandbox.stop().catch(() => undefined));
    const limit = setTimeout(() => void stop(), VERCEL_DELETE_LIMIT_MS);
    try {
      // Not cancelled at the limit: Vercel could still process the request, and
      // then delete the next sandbox with this name.
      await sandbox.delete();
    } catch (error) {
      await stop();
      if (!isVercelRefusal(error)) throw error;
      await sandbox.delete();
    } finally {
      // A stop that is still open does not matter once the sandbox is deleted.
      clearTimeout(limit);
    }
  };
  // Returns false, instead of throwing, for a read-only `destroy`.
  Reflect.set(session, 'destroy', destroy);
  return session;
}

function isNativeVercelSandbox(value: unknown): value is NativeVercelSandbox {
  return (
    isRecord(value) &&
    typeof value['delete'] === 'function' &&
    typeof value['stop'] === 'function'
  );
}

/**
 * Whether Vercel refused this request, so that another one after a stop can
 * succeed. The SDK has already repeated the request after the other errors.
 */
function isVercelRefusal(error: unknown): boolean {
  const status = vercelErrorStatus(error);
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 404 &&
    status !== 429
  );
}

function vercelErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = (error as { response?: { status?: unknown } }).response
    ?.status;
  return typeof status === 'number' ? status : undefined;
}

function vercelSandboxName(sessionId: string): string {
  return `${VERCEL_SESSION_NAME_PREFIX}-${sessionId}`;
}

/** The same test as in `Sandbox.getOrCreate` of `@vercel/sandbox`. */
function isVercelNotFoundError(error: unknown): boolean {
  return vercelErrorStatus(error) === 404;
}

let warnedSandboxRecreated = false;

/**
 * One warning per process: with a fixed `sessionId`, every turn gets here. The
 * text leaves out the id, which can name a user or a conversation.
 */
function warnSandboxRecreatedOnce(): void {
  if (warnedSandboxRecreated) return;
  warnedSandboxRecreated = true;
  process.emitWarning(
    'The Vercel sandbox for the sessionId of a run does not exist, so runcell ' +
      'created an empty one. Files from earlier runs are gone. To keep files ' +
      'between runs, pass a handle from createSandbox(). This warning is ' +
      'shown once per process, not for every such run.',
    { code: 'RUNCELL_SANDBOX_RECREATED' },
  );
}

async function loadVercelSandboxModule(): Promise<VercelSandboxModule> {
  const imported: unknown = await loadOptionalModule(
    VERCEL_SANDBOX_PACKAGE,
  ).catch((error: unknown) => {
    throw new InvalidOptionError(
      'sandbox.type "vercel" requires installing @ai-sdk/sandbox-vercel.',
      { cause: error },
    );
  });

  if (!isVercelSandboxModule(imported)) {
    throw new InvalidOptionError(
      '@ai-sdk/sandbox-vercel did not export createVercelNetworkSandboxSession.',
    );
  }
  return imported;
}

class HostSandboxProvider implements SandboxProvider {
  readonly specificationVersion = 'harness-sandbox-v1';
  readonly providerId = 'host-sandbox';

  constructor(
    private readonly settings: HostSandboxOption,
    private readonly workDirName?: string,
  ) {}

  createSession = async (options?: {
    sessionId?: string;
    abortSignal?: AbortSignal;
  }): Promise<HarnessV1NetworkSandboxSession> => {
    const sessionId = options?.sessionId ?? randomUUID();
    await mkdir(this.settings.rootDir, { recursive: true });
    const rootDir = await realpath(this.settings.rootDir);
    return new HostSandboxSession({
      sessionId,
      rootDir,
      env: this.settings.env,
      ...(this.settings.inheritHostEnv !== undefined
        ? { inheritHostEnv: this.settings.inheritHostEnv }
        : {}),
      ...(this.workDirName !== undefined
        ? { workDirName: this.workDirName }
        : {}),
    });
  };

  resumeSession = async (options: {
    sessionId: string;
    abortSignal?: AbortSignal;
  }): Promise<HarnessV1NetworkSandboxSession> => {
    return this.createSession(options);
  };
}

class HostSandboxSession implements HarnessV1NetworkSandboxSession {
  readonly description: string;
  readonly defaultWorkingDirectory = HOST_VIRTUAL_ROOT;
  readonly ports: readonly number[] = [];
  // The harness names its work directory `<harnessId>-<encoded sessionId>`,
  // or `workDirName` if set; that directory is an alias of rootDir.
  private readonly sessionWorkspaceSuffix: string;

  constructor(
    private readonly settings: {
      sessionId: string;
      rootDir: string;
      env?: Record<string, string | undefined>;
      inheritHostEnv?: boolean;
      workDirName?: string;
    },
  ) {
    this.description = `Host filesystem workspace mounted at ${HOST_VIRTUAL_ROOT}.`;
    this.sessionWorkspaceSuffix = `-${encodeHarnessPathSegment(settings.sessionId)}`;
  }

  get id(): string {
    return `host-${this.settings.sessionId}`;
  }

  readFile = async (options: {
    path: string;
    abortSignal?: AbortSignal;
  }): Promise<ReadableStream<Uint8Array> | null> => {
    const bytes = await this.readBinaryFile(options);
    if (bytes == null) {
      return null;
    }
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  };

  readBinaryFile = async (options: {
    path: string;
    abortSignal?: AbortSignal;
  }): Promise<Uint8Array | null> => {
    try {
      return await readFile(this.toHostPath(options.path));
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  };

  readTextFile = async (options: {
    path: string;
    abortSignal?: AbortSignal;
    encoding?: string;
    startLine?: number;
    endLine?: number;
  }): Promise<string | null> => {
    const bytes = await this.readBinaryFile(options);
    if (bytes == null) {
      return null;
    }
    const text = Buffer.from(bytes).toString(
      toBufferEncoding(options.encoding),
    );
    if (options.startLine === undefined && options.endLine === undefined) {
      return text;
    }
    const start = Math.max((options.startLine ?? 1) - 1, 0);
    const end = options.endLine ?? Number.POSITIVE_INFINITY;
    return text.split('\n').slice(start, end).join('\n');
  };

  writeFile = async (options: {
    path: string;
    content: ReadableStream<Uint8Array>;
    abortSignal?: AbortSignal;
  }): Promise<void> => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of options.content) {
      chunks.push(chunk);
    }
    await this.writeBinaryFile({
      path: options.path,
      content: Buffer.concat(chunks.map(chunk => Buffer.from(chunk))),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    });
  };

  writeBinaryFile = async (options: {
    path: string;
    content: Uint8Array;
    abortSignal?: AbortSignal;
  }): Promise<void> => {
    const target = this.toHostPath(options.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, options.content);
  };

  writeTextFile = async (options: {
    path: string;
    content: string;
    abortSignal?: AbortSignal;
    encoding?: string;
  }): Promise<void> => {
    const target = this.toHostPath(options.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(
      target,
      options.content,
      toBufferEncoding(options.encoding),
    );
  };

  stat = async (options: {
    path: string;
    abortSignal?: AbortSignal;
  }): Promise<Experimental_SandboxFileStat | null> => {
    try {
      // Follows symbolic links, as the contract requires.
      const info = await stat(this.toHostPath(options.path));
      return {
        type: info.isFile()
          ? 'file'
          : info.isDirectory()
            ? 'directory'
            : 'other',
        size: info.size,
      };
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  };

  listDirectory = async (options: {
    path: string;
    abortSignal?: AbortSignal;
  }): Promise<Experimental_SandboxDirectoryEntry[] | null> => {
    try {
      const entries = await readdir(this.toHostPath(options.path), {
        withFileTypes: true,
      });
      return entries.map(entry => ({
        name: entry.name,
        type: entry.isSymbolicLink()
          ? 'symlink'
          : entry.isFile()
            ? 'file'
            : entry.isDirectory()
              ? 'directory'
              : 'other',
      }));
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  };

  deleteFile = async (options: {
    path: string;
    abortSignal?: AbortSignal;
  }): Promise<boolean> => {
    const target = this.toHostPath(options.path);
    try {
      // lstat: a symbolic link is deleted itself, not its target.
      if ((await lstat(target)).isDirectory()) {
        throw new Error(`Cannot delete a directory: ${options.path}`);
      }
      await unlink(target);
      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  };

  // async (despite no await) so a pre-aborted signal rejects instead of throwing synchronously.
  // eslint-disable-next-line @typescript-eslint/require-await
  spawn = (async (options: Experimental_SandboxSpawnOptions) => {
    options.abortSignal?.throwIfAborted();

    const cwd = this.toHostPath(options.workingDirectory ?? HOST_VIRTUAL_ROOT);
    const command = this.toHostCommand(options.command);
    const child = spawnChild(command, {
      cwd,
      env: this.createEnv(options.env),
      shell: true,
      stdio: [options.stdin === true ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let rejectExit: (reason: Error) => void;
    const exit = new Promise<{ exitCode: number }>((resolve, reject) => {
      rejectExit = reject;
      // A failed signal (EPERM) is an 'error' event, and the tree is signalled
      // twice; a second unlistened 'error' would throw.
      child.on('error', reject);
      child.once('close', (code, signal) => {
        resolve({
          exitCode: code ?? 128 + (signal ? osConstants.signals[signal] : 0),
        });
      });
    });
    // Rejects as soon as the signal fires: the tree is ended in the
    // background, and children that outlive the shell must not keep the
    // caller waiting.
    const abort = () => {
      terminateProcessTree(child);
      rejectExit(options.abortSignal?.reason as Error);
    };
    options.abortSignal?.addEventListener('abort', abort, { once: true });
    exit
      .catch(() => undefined)
      .finally(() => options.abortSignal?.removeEventListener('abort', abort));

    // stdout and stderr are always piped; the check only narrows the type.
    if (!child.stdout || !child.stderr) {
      child.kill();
      throw new Error('Host sandbox process started without output pipes.');
    }
    const handle: Experimental_SandboxProcess = {
      ...(child.pid ? { pid: child.pid } : {}),
      stdout: nodeReadableToWeb(child.stdout),
      stderr: nodeReadableToWeb(child.stderr),
      wait: () => exit,
      kill: () => {
        terminateProcessTree(child);
        return Promise.resolve();
      },
    };
    if (options.stdin === true && child.stdin) {
      const stdin = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
      return { ...handle, stdin } satisfies Experimental_WritableSandboxProcess;
    }
    return handle;
  }) as HarnessV1NetworkSandboxSession['spawn'];

  run = async (options: {
    command: string;
    workingDirectory?: string;
    env?: Record<string, string>;
    abortSignal?: AbortSignal;
  }): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    const proc = await this.spawn({ ...options, stdin: false });
    const [stdout, stderr, waitResult] = await Promise.all([
      collectText(proc.stdout),
      collectText(proc.stderr),
      proc.wait(),
    ]);
    const displayRoot = this.virtualDisplayRoot(
      options.workingDirectory ?? HOST_VIRTUAL_ROOT,
    );
    return {
      exitCode: waitResult.exitCode,
      stdout: this.toVirtualOutput(stdout, displayRoot),
      stderr: this.toVirtualOutput(stderr, displayRoot),
    };
  };

  getPortEndpoint = (options: {
    port: number;
    protocol?: 'http' | 'https' | 'ws';
  }): Promise<{ url: string }> => {
    const protocol = options.protocol ?? 'http';
    return Promise.resolve({
      url: `${protocol}://127.0.0.1:${String(options.port)}`,
    });
  };

  /** @deprecated upstream; kept until `@ai-sdk/harness` drops it. */
  getPortUrl = async (options: {
    port: number;
    protocol?: 'http' | 'https' | 'ws';
  }): Promise<string> => (await this.getPortEndpoint(options)).url;

  stop = (): Promise<void> => Promise.resolve();

  destroy = (): Promise<void> => Promise.resolve();

  restricted = (): Experimental_SandboxSession => ({
    description: this.description,
    readFile: this.readFile,
    readBinaryFile: this.readBinaryFile,
    readTextFile: this.readTextFile,
    writeFile: this.writeFile,
    writeBinaryFile: this.writeBinaryFile,
    writeTextFile: this.writeTextFile,
    stat: this.stat,
    listDirectory: this.listDirectory,
    deleteFile: this.deleteFile,
    spawn: this.spawn,
    run: this.run,
  });

  private createEnv(
    env: Record<string, string> | undefined,
  ): NodeJS.ProcessEnv {
    return {
      ...baseHostEnv(process.env, this.settings.inheritHostEnv),
      ...this.toHostEnv(env),
    };
  }

  /**
   * Merge the sandbox and command env, without `undefined` sandbox entries,
   * and translate virtual-root paths in the values, mirroring `toHostCommand`
   * for the command string. Callers (the harness included) pass workspace
   * paths through env — `mkdir -p "$WORK_DIR"` with
   * `WORK_DIR=/workspace/pi-<id>` — and the shell expands them literally, so
   * untranslated values escape `rootDir` (or fail where `/workspace` is
   * not writable). Colon-separated lists are translated per segment; values
   * that are not virtual paths pass through unchanged.
   */
  private toHostEnv(
    env: Record<string, string> | undefined,
  ): Record<string, string> {
    const translate = (value: string) =>
      value
        .split(':')
        .map(segment => this.toHostEnvSegment(segment))
        .join(':');
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.settings.env ?? {})) {
      if (value !== undefined) {
        out[name] = translate(value);
      }
    }
    for (const [name, value] of Object.entries(env ?? {})) {
      out[name] = translate(value);
    }
    return out;
  }

  private toHostEnvSegment(value: string): string {
    if (
      value !== HOST_VIRTUAL_ROOT &&
      !value.startsWith(`${HOST_VIRTUAL_ROOT}/`)
    ) {
      return value;
    }
    try {
      return this.toHostPath(value);
    } catch {
      // A virtual path that resolves outside rootDir is left for the
      // command to fail on, exactly as it would in the command string.
      return value;
    }
  }

  // One pass over the original command, so inserted host text is never read
  // again as a virtual path. When rootDir has /workspace inside, an absolute
  // host path under it is matched first and kept as it is. Under a rootDir
  // that starts with /workspace, every such path is read as a virtual one.
  private toHostCommand(command: string): string {
    const stop = `\\s'";|&<>)`;
    const { rootDir } = this.settings;
    const hostRoot = escapeRegExp(rootDir);
    const hostPath =
      rootDir.includes(HOST_VIRTUAL_ROOT) &&
      !`${rootDir}/`.startsWith(`${HOST_VIRTUAL_ROOT}/`)
        ? `'${hostRoot}(?:/[^']*)?'|${hostRoot}(?:/[^${stop}]*)?`
        : '(?!)';
    const virtualRoot = escapeRegExp(HOST_VIRTUAL_ROOT);
    const commandPath = new RegExp(
      `(${hostPath})|'(${virtualRoot}[^']*)'|${virtualRoot}(?:/[^${stop}]*)?`,
      'g',
    );

    return command.replace(
      commandPath,
      (match, host?: string, quoted?: string) =>
        host !== undefined
          ? match
          : shellQuote(this.toHostPath(quoted ?? match)),
    );
  }

  private toHostPath(inputPath: string): string {
    const virtualPath = normalizeVirtualPath(inputPath);
    if (virtualPath === HOST_VIRTUAL_ROOT) {
      return this.settings.rootDir;
    }
    if (virtualPath.startsWith(`${HOST_VIRTUAL_ROOT}/`)) {
      return this.resolveInsideRoot(this.virtualRelativePath(virtualPath));
    }
    if (path.isAbsolute(inputPath)) {
      return this.assertInsideRoot(path.resolve(inputPath));
    }
    return this.resolveInsideRoot(inputPath);
  }

  private virtualRelativePath(virtualPath: string): string {
    const relative = virtualPath.slice(HOST_VIRTUAL_ROOT.length + 1);
    const [first, ...rest] = relative.split('/');
    if (first !== undefined && this.isSessionWorkspace(first)) {
      return rest.join('/');
    }
    return relative;
  }

  private isSessionWorkspace(segment: string): boolean {
    const { workDirName } = this.settings;
    return workDirName !== undefined
      ? segment === workDirName
      : segment.endsWith(this.sessionWorkspaceSuffix);
  }

  // The virtual path that rootDir shows as in output: the session workspace
  // alias when the command ran under it, otherwise the virtual root.
  private virtualDisplayRoot(workingDirectory: string): string {
    const virtualPath = normalizeVirtualPath(workingDirectory);
    const [first] = virtualPath.slice(HOST_VIRTUAL_ROOT.length + 1).split('/');
    if (
      virtualPath.startsWith(`${HOST_VIRTUAL_ROOT}/`) &&
      first !== undefined &&
      this.isSessionWorkspace(first)
    ) {
      return `${HOST_VIRTUAL_ROOT}/${first}`;
    }
    return HOST_VIRTUAL_ROOT;
  }

  private resolveInsideRoot(relativePath: string): string {
    return this.assertInsideRoot(
      path.resolve(this.settings.rootDir, relativePath),
    );
  }

  private assertInsideRoot(target: string): string {
    const relative = path.relative(this.settings.rootDir, target);
    if (
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(`Host sandbox path escapes rootDir: ${target}`);
    }
    return target;
  }

  private toVirtualOutput(output: string, displayRoot: string): string {
    return output.split(this.settings.rootDir).join(displayRoot);
  }
}

function normalizeVirtualPath(inputPath: string): string {
  return path.posix.normalize(inputPath.split(path.sep).join(path.posix.sep));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object';
}

function isSandboxProvider(value: unknown): value is SandboxProvider {
  return (
    isRecord(value) &&
    value['specificationVersion'] === 'harness-sandbox-v1' &&
    typeof value['createSession'] === 'function'
  );
}

function isVercelSandboxModule(value: unknown): value is VercelSandboxModule {
  return (
    isRecord(value) &&
    typeof value['createVercelNetworkSandboxSession'] === 'function' &&
    typeof value['resumeVercelNetworkSandboxSession'] === 'function'
  );
}

function toOptionalStringRecord(
  value: Record<string, unknown>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || typeof entry === 'string') {
      out[key] = entry;
    }
  }
  return out;
}

function toBufferEncoding(encoding: string | undefined): BufferEncoding {
  return (encoding ?? 'utf-8') as BufferEncoding;
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && error['code'] === 'ENOENT';
}

function nodeReadableToWeb(stream: Readable): ReadableStream<Uint8Array> {
  const iterator = stream[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = await iterator.next();
      if (result.done) {
        controller.close();
        return;
      }
      const chunk = result.value as Uint8Array | string;
      controller.enqueue(
        typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk,
      );
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

async function collectText(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  return text;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
