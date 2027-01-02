import { randomUUID } from 'node:crypto';
import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import { safeEmit } from './safe-emit.js';
import type { SandboxConfig, SandboxProvider } from './sandbox.js';

interface SandboxEventBase {
  /**
   * Random id that runcell gives a sandbox, the same in all its events. It is
   * not the id at the provider, which can contain the `sessionId` of a run.
   */
  sandboxId: string;
  provider: SandboxConfig['type'];
  /** Who ends the sandbox: the run, or the caller of `createSandbox()`. */
  owner: 'run' | 'caller';
  /** The run that caused the event, or `undefined` for the caller itself. */
  runId: string | undefined;
  /** The run whose tool started that run, when it is a child. */
  parentRunId: string | undefined;
  /** Epoch milliseconds when runcell emitted the event. */
  timestamp: number;
}

/**
 * What happened to a sandbox, delivered to `events.onSandbox`. Events never
 * contain prompts, credentials, file contents, paths, or error texts.
 *
 * `starting`, `started`, `start-failed`, and `disposed` go only to the owner of
 * the sandbox. A run on a caller-owned sandbox gets `reused` and `released`, so
 * the lifetime of a shared sandbox is reported once.
 */
export type SandboxEvent = SandboxEventBase &
  (
    | { type: 'starting' }
    | {
        type: 'started';
        startupMs: number;
        /**
         * Runcell asked the provider for an existing sandbox. The provider can
         * still have created a new one.
         */
        resumed: boolean;
      }
    | {
        type: 'start-failed';
        startupMs: number;
        /**
         * The run was aborted before the provider answered. The provider can
         * still have created the sandbox.
         */
        cancelled: boolean;
      }
    /**
     * Once per sandbox: a builtin tool is about to use it, or the caller used
     * its handle. What runcell does to set a sandbox up does not count.
     */
    | { type: 'first-used'; sinceStartedMs: number }
    /** A run begins to use a caller-owned sandbox. */
    | { type: 'reused' }
    /** That run no longer uses it. The sandbox itself goes on. */
    | { type: 'released'; heldMs: number }
    /**
     * The caller let go of its handle, and the sandbox goes on. Also when an
     * attached sandbox does not have the workspace.
     */
    | { type: 'detached'; heldMs: number }
    | {
        type: 'disposed';
        /**
         * - `destroyed`: the provider confirmed the destruction.
         * - `stopped`: the provider has no `destroy` and confirmed a stop.
         * - `unknown`: the provider reported an error. The sandbox can still be
         *   running.
         */
        outcome: 'destroyed' | 'stopped' | 'unknown';
        /**
         * From `started` until the provider answered. For an attached sandbox,
         * from its first start in any process, also if it was stopped between.
         */
        lifetimeMs: number;
        /** Whether this handle or run reported a `first-used` event. */
        used: boolean;
      }
  );

/** What is known about one sandbox, shared by everything that uses it. */
export interface TrackedSandbox {
  readonly id: string;
  readonly provider: SandboxConfig['type'];
  readonly owner: 'run' | 'caller';
  startedAt: number | undefined;
  /** Epoch milliseconds of the first start, if another handle did it. */
  readonly createdAt?: number;
  isUsed: boolean;
}

export function trackSandbox(
  provider: SandboxConfig['type'],
  owner: 'run' | 'caller',
  existing?: { id: string; createdAt: number },
): TrackedSandbox {
  return {
    id: randomUUID(),
    ...existing,
    provider,
    owner,
    startedAt: undefined,
    isUsed: false,
  };
}

/** Reports what one listener should know about a sandbox. */
export interface SandboxObserver {
  /** The same provider, reporting how its one session starts. */
  observeStart: (provider: SandboxProvider) => SandboxProvider;
  /** Report how an existing session is attached to. */
  observeResume: (
    resume: () => Promise<HarnessV1NetworkSandboxSession>,
  ) => Promise<HarnessV1NetworkSandboxSession>;
  /** The same provider, reporting that a run got the sandbox of its caller. */
  observeReuse: (provider: SandboxProvider) => SandboxProvider;
  used: () => void;
  /** Does nothing if the run never got the sandbox. */
  released: () => void;
  detached: () => void;
  /** Destroy the session, or stop it when it has no `destroy`. */
  dispose: (session: HarnessV1NetworkSandboxSession) => Promise<void>;
}

// Omit would merge the members of the union.
type DetailOf<T> = T extends unknown ? Omit<T, keyof SandboxEventBase> : never;

export function observeSandbox(
  /** Read for each event: a lazy handle can start another one. */
  current: () => TrackedSandbox,
  listener: ((event: SandboxEvent) => void) | undefined,
  run?: { runId: string; parentRunId: string | undefined },
): SandboxObserver {
  const emit = (detail: DetailOf<SandboxEvent>) => {
    const sandbox = current();
    safeEmit(listener, {
      sandboxId: sandbox.id,
      provider: sandbox.provider,
      owner: sandbox.owner,
      runId: run?.runId,
      parentRunId: run?.parentRunId,
      timestamp: Date.now(),
      ...detail,
    });
  };
  const since = (start: number | undefined) =>
    start === undefined ? 0 : performance.now() - start;

  const start = async (
    open: () => PromiseLike<HarnessV1NetworkSandboxSession>,
    resumed: boolean,
    abortSignal: AbortSignal | undefined,
  ) => {
    const startingAt = performance.now();
    emit({ type: 'starting' });
    try {
      const session = await open();
      current().startedAt = performance.now();
      emit({ type: 'started', startupMs: since(startingAt), resumed });
      return session;
    } catch (error) {
      emit({
        type: 'start-failed',
        startupMs: since(startingAt),
        cancelled: abortSignal?.aborted === true,
      });
      throw error;
    }
  };

  let reusedAt: number | undefined;
  let isReleased = false;
  return {
    observeStart: provider => {
      const resume = provider.resumeSession?.bind(provider);
      return {
        specificationVersion: provider.specificationVersion,
        providerId: provider.providerId,
        createSession: options =>
          start(
            () => provider.createSession(options),
            false,
            options?.abortSignal,
          ),
        ...(resume
          ? {
              resumeSession: options =>
                start(() => resume(options), true, options.abortSignal),
            }
          : {}),
      };
    },
    observeResume: resume => start(resume, true, undefined),
    used() {
      const sandbox = current();
      if (sandbox.isUsed || sandbox.startedAt === undefined) return;
      sandbox.isUsed = true;
      emit({ type: 'first-used', sinceStartedMs: since(sandbox.startedAt) });
    },
    observeReuse: provider => ({
      specificationVersion: provider.specificationVersion,
      providerId: provider.providerId,
      createSession: async options => {
        const session = await provider.createSession(options);
        // The start of a lazy handle can outlive the run that caused it.
        if (!isReleased) {
          reusedAt = performance.now();
          emit({ type: 'reused' });
        }
        return session;
      },
    }),
    released() {
      isReleased = true;
      if (reusedAt === undefined) return;
      emit({ type: 'released', heldMs: since(reusedAt) });
    },
    detached() {
      emit({ type: 'detached', heldMs: since(current().startedAt) });
    },
    async dispose(session) {
      const sandbox = current();
      // `@ai-sdk/harness` types `destroy` as required, but `type: 'custom'`
      // providers are user code that may predate that.
      const { destroy } = session as { destroy?: unknown };
      let outcome: 'destroyed' | 'stopped' | 'unknown' = 'unknown';
      try {
        if (destroy) {
          await session.destroy();
          outcome = 'destroyed';
        } else {
          await session.stop();
          outcome = 'stopped';
        }
      } finally {
        emit({
          type: 'disposed',
          outcome,
          lifetimeMs: Math.max(
            since(sandbox.startedAt),
            // The clock of the other machine can be ahead.
            sandbox.createdAt === undefined
              ? 0
              : Date.now() - sandbox.createdAt,
          ),
          used: sandbox.isUsed,
        });
      }
    },
  };
}
