import { createHash } from 'node:crypto';
import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import type { HarnessAgentSandboxCreator } from '@ai-sdk/harness/agent';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { unlessAborted } from './abort.js';
import {
  ownWorkingDirectory,
  VIRTUAL_HOME,
  type SandboxConfig,
  type SandboxProvider,
  type VercelSandboxOption,
} from './sandbox.js';

/**
 * The sandbox reports another default working directory than the one the model
 * was told, for example because an image tag now names a different image.
 */
export class WorkingDirectoryChangedError extends Error {
  override readonly name = 'WorkingDirectoryChangedError';

  constructor(expected: string, actual: string) {
    super(
      `The default working directory of the sandbox changed from ${expected} to ${actual}.`,
    );
  }
}

/** Settings that cannot change which directory a Vercel sandbox starts in. */
const UNRELATED_VERCEL_SETTINGS = new Set([
  'eagerStart',
  'env',
  'fetch',
  'name',
  'networkPolicy',
  'ports',
  'signal',
  'tags',
  'timeout',
  'token',
]);

const MAX_WORKING_DIRECTORIES = 100;

/** How long a sandbox waits for its setup to end before it is destroyed. */
const SETUP_END_LIMIT_MS = 5_000;

/**
 * Only the service knows the default working directory of a sandbox: it depends
 * on the image, and the SDK has no constant for it. Every created sandbox
 * reports it, so this process remembers it for the next one with the same
 * settings, and `startSandbox` checks it again each time.
 */
const workingDirectories = new Map<string, string>();

/** `undefined` when the settings cannot be compared. */
export function workingDirectoryKey(
  settings: VercelSandboxOption,
): string | undefined {
  try {
    const related = Object.entries(settings)
      .filter(([name]) => !UNRELATED_VERCEL_SETTINGS.has(name))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    // Hashed, because settings can hold secrets.
    return createHash('sha256').update(JSON.stringify(related)).digest('hex');
  } catch {
    return undefined;
  }
}

export function knownWorkingDirectory(key: string): string | undefined {
  return workingDirectories.get(key);
}

export function rememberWorkingDirectory(key: string, directory: string): void {
  workingDirectories.delete(key);
  workingDirectories.set(key, directory);
  const [oldest] = workingDirectories.keys();
  if (workingDirectories.size > MAX_WORKING_DIRECTORIES && oldest) {
    workingDirectories.delete(oldest);
  }
}

/**
 * The default working directory that a new sandbox will report, if that is
 * known before it exists. Not for `host`: its directory can already hold files
 * that the model must know from the start.
 */
export function expectedWorkingDirectory(
  config: SandboxConfig,
): string | undefined {
  switch (config.type) {
    case 'virtual':
      return VIRTUAL_HOME;
    case 'host':
      return undefined;
    case 'vercel': {
      const key = workingDirectoryKey(config);
      return (
        (key === undefined ? undefined : knownWorkingDirectory(key)) ??
        ownWorkingDirectory(config)
      );
    }
    case 'custom':
      return config.defaultWorkingDirectory;
  }
}

/** A sandbox that the run asks the model without. It starts at its first use. */
export interface StartingSandbox {
  /** Every operation of the session it creates waits for the sandbox. */
  readonly creator: HarnessAgentSandboxCreator;
  /** The first error of the creation or the setup. */
  readonly failure: { error: unknown } | undefined;
  /** Whether the creation of the sandbox has begun, or is about to. */
  readonly isStarted: boolean;
  /** Take the session that the harness made with `creator`. */
  attach(session: Experimental_SandboxSession): void;
  /** Create and set up the sandbox now. Only the first call has an effect. */
  start(): void;
  /** Run the part of the setup that writes the files of the run. */
  setUp(write: (abortSignal: AbortSignal) => Promise<void>): Promise<void>;
  /**
   * Start the sandbox if nothing has yet. Resolves when the setup is done,
   * failed, or the run was aborted. Rejects when `abortSignal` aborts first.
   */
  settled(abortSignal: AbortSignal | undefined): Promise<void>;
  /**
   * Destroy the sandbox, if one was started. After an abort this does not wait for a creation or a
   * setup that is still running: the sandbox is destroyed once they end.
   */
  dispose(): Promise<void>;
}

/**
 * Prepare a sandbox that is created once, at its first use, or at once with
 * `eager`. The creation does not get the abort signal: a cancelled request can
 * still create a sandbox, and nothing would know that it exists.
 */
export function startSandbox({
  provider,
  disposeSession,
  sessionId,
  workingDirectory,
  ownWorkDir,
  eager,
  abortSignal,
  onWorkingDirectory,
  onFailure,
}: {
  provider: SandboxProvider;
  disposeSession: (session: HarnessV1NetworkSandboxSession) => Promise<void>;
  sessionId: string;
  /** What the sandbox is expected to report. */
  workingDirectory: string;
  /**
   * The work directory of the run, if runcell chose where it is. The sandbox
   * may then report another default directory.
   */
  ownWorkDir: string | undefined;
  /** Do not wait for the first use. */
  eager: boolean;
  abortSignal: AbortSignal | undefined;
  /**
   * Called with the directory that the next run with these settings can use. An
   * error that this throws fails the start.
   */
  onWorkingDirectory: (directory: string) => void;
  /** Called at most once, before any operation sees the error. */
  onFailure: (error: unknown) => void;
}): StartingSandbox {
  abortSignal?.throwIfAborted();
  const runEnd = new AbortController();
  const setupSignal = abortSignal
    ? AbortSignal.any([abortSignal, runEnd.signal])
    : runEnd.signal;
  let failure: { error: unknown } | undefined;
  let isSetUp = false;
  let prepared: Promise<unknown> = Promise.resolve();

  const fail = (error: unknown) => {
    if (failure || setupSignal.aborted) return;
    failure = { error };
    onFailure(error);
  };

  let created: Promise<HarnessV1NetworkSandboxSession> | undefined;
  let isCreating = false;
  const create = () => {
    if (created) return created;
    isCreating = true;
    created = (async () => provider.createSession({ sessionId }))();
    // Also observes a failed creation that nothing waits for.
    created.then(
      () => (isCreating = false),
      () => (isCreating = false),
    );
    return created;
  };
  if (eager) void create();

  let attached: Experimental_SandboxSession | undefined;
  let isStarted = false;
  let isPreparing = false;
  const start = () => {
    if (isStarted || !attached || setupSignal.aborted) return;
    isStarted = true;
    isPreparing = true;
    // The harness has no call for this. A cancelled command waits for the
    // setup like any other and is then rejected without a request.
    prepared = Promise.resolve(
      attached.run({ command: 'true', abortSignal: AbortSignal.abort() }),
    ).then(
      () => (isPreparing = false),
      (error: unknown) => {
        isPreparing = false;
        if (!isSetUp) fail(error);
      },
    );
  };

  const createSandboxSession =
    async (): Promise<HarnessV1NetworkSandboxSession> => {
      try {
        // A tool can outlive its run, which must not create a sandbox then.
        setupSignal.throwIfAborted();
        const session = await unlessAborted(create(), setupSignal);
        const actual = session.defaultWorkingDirectory;
        if (
          actual !== workingDirectory &&
          !(ownWorkDir && (await makeWorkDir(session, ownWorkDir)))
        ) {
          onWorkingDirectory(actual);
          throw new WorkingDirectoryChangedError(workingDirectory, actual);
        }
        onWorkingDirectory(workingDirectory);
        return session;
      } catch (error) {
        fail(error);
        throw error;
      }
    };

  return {
    creator: {
      defaultWorkingDirectory: workingDirectory,
      createSandboxSession,
    },
    get failure() {
      return failure;
    },
    get isStarted() {
      return isStarted || created !== undefined;
    },
    attach(session) {
      attached = session;
      if (eager) start();
    },
    start,
    async setUp(write) {
      if (failure) throw failure.error;
      try {
        await write(setupSignal);
        isSetUp = true;
      } catch (error) {
        fail(error);
        throw error;
      }
    },
    async settled(abortSignal) {
      abortSignal?.throwIfAborted();
      start();
      await (abortSignal ? unlessAborted(prepared, abortSignal) : prepared);
    },
    async dispose() {
      runEnd.abort(new Error('The run is over.'));
      if (!created) return;
      const creation = created;
      const stopWaiting = abortSignal ?? new AbortController().signal;
      const started = creation.then(async () => {
        // The harness makes the work directory without a signal, and Vercel
        // starts a stopped sandbox again for a command that it interrupts.
        const limit = AbortSignal.timeout(SETUP_END_LIMIT_MS);
        await unlessAborted(prepared, limit).catch(() => undefined);
      });
      const destroyed = started.then(async () => {
        await disposeSession(await creation);
      });
      destroyed.catch(() => undefined);
      if (isCreating || isPreparing) await unlessAborted(started, stopWaiting);
      await destroyed;
    },
  };
}

/** Make a directory outside the default one. Resolves to whether it is usable. */
export async function makeWorkDir(
  session: HarnessV1NetworkSandboxSession,
  workDir: string,
): Promise<boolean> {
  const { exitCode } = await session.run({
    command:
      '{ mkdir -p "$WORK_DIR" && [ -w "$WORK_DIR" ]; } 2>/dev/null || ' +
      '{ sudo -n mkdir -p "$WORK_DIR" && ' +
      'sudo -n chown "$(id -u):$(id -g)" "$WORK_DIR"; }',
    env: { WORK_DIR: workDir },
  });
  return exitCode === 0;
}
