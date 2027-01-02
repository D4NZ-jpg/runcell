import { types } from 'node:util';
import type { CredentialAccount } from './credentials.js';
import type { RunUsage } from './types.js';

interface RunFailureOptions {
  cause?: unknown;
  usage?: RunUsage;
}

const RUN_USAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
  'costUsd',
  'costMeasured',
] as const satisfies readonly (keyof RunUsage)[];

function isValidTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
 * Return reconciled run usage carried by an arbitrary thrown value, when it
 * has the complete runtime-produced shape. Every field is read once; a
 * record whose fields are plain data properties is returned as is, any other
 * record (accessors, proxies) as the validated snapshot of those reads.
 */
export function getRunUsage(value: unknown): RunUsage | undefined {
  if (
    (typeof value !== 'object' || value === null) &&
    typeof value !== 'function'
  ) {
    return undefined;
  }

  try {
    const usage = (value as { usage?: unknown }).usage;
    if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) {
      return undefined;
    }

    const candidate = usage as Partial<Record<keyof RunUsage, unknown>>;
    const {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd,
      costMeasured,
    } = candidate;
    if (
      !isValidTokenCount(inputTokens) ||
      !isValidTokenCount(outputTokens) ||
      !isValidTokenCount(cacheReadTokens) ||
      !isValidTokenCount(cacheWriteTokens) ||
      !isValidTokenCount(totalTokens) ||
      typeof costUsd !== 'number' ||
      !Number.isFinite(costUsd) ||
      costUsd < 0 ||
      typeof costMeasured !== 'boolean' ||
      totalTokens !==
        inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    ) {
      return undefined;
    }

    const snapshot: RunUsage = {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd,
      costMeasured,
    };
    // A proxy forwards data-property descriptors while its traps decide what
    // reads return, so it never counts as a plain record.
    const isPlainRecord =
      !types.isProxy(usage) &&
      RUN_USAGE_FIELDS.every(field => {
        const descriptor = Object.getOwnPropertyDescriptor(usage, field);
        return (
          descriptor !== undefined &&
          'value' in descriptor &&
          Object.is(descriptor.value, snapshot[field])
        );
      });
    return isPlainRecord ? (usage as RunUsage) : snapshot;
  } catch {
    return undefined;
  }
}

/** Defined, not assigned, so `usage` stays read-only and runs no setter. */
export function defineUsage(error: Error, usage: RunUsage): void {
  Object.defineProperty(error, 'usage', {
    value: usage,
    configurable: true,
    enumerable: true,
  });
}

/**
 * Base class for all errors thrown by runcell.
 */
export class RuncellError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RuncellError';
  }
}

/**
 * Thrown when an agent option or run option fails validation before any work
 * is started (e.g. an unsafe workspace path or a missing model).
 */
export class InvalidOptionError extends RuncellError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InvalidOptionError';
  }
}

/**
 * Thrown when the agent finishes without producing a valid `submitResult`
 * payload, even after the allowed repair turns. Runtime-created post-session
 * failures carry `usage`; manually constructed and pre-session failures do not.
 */
export class IncompleteResultError extends RuncellError {
  declare readonly usage?: RunUsage;
  /** The account of the pool login that served the final attempt. */
  declare readonly account?: CredentialAccount;

  constructor(message: string, options?: RunFailureOptions) {
    super(message, options);
    this.name = 'IncompleteResultError';
    if (options?.usage !== undefined) {
      defineUsage(this, options.usage);
    }
  }
}

/**
 * Thrown when the engine reports a terminal error for a turn — for example a
 * provider API failure or an aborted request. The original error is available
 * as `cause`. Runtime-created post-session failures carry `usage`; manually
 * constructed and pre-session failures do not.
 */
export class TurnError extends RuncellError {
  declare readonly usage?: RunUsage;
  /** The account of the pool login that served the final attempt. */
  declare readonly account?: CredentialAccount;

  constructor(message: string, options?: RunFailureOptions) {
    super(message, options);
    this.name = 'TurnError';
    if (options?.usage !== undefined) {
      defineUsage(this, options.usage);
    }
  }
}

/**
 * Thrown when an explicitly supplied Pi extension fails to initialize or
 * registers a tool that collides with a reserved or user tool. Always raised
 * before any model request is attempted. The original error is available as
 * `cause`. Runtime-created failures carry `usage` once the session started,
 * or when earlier attempts of the run were retried on other logins; manually
 * constructed instances do not.
 */
export class ExtensionError extends RuncellError {
  declare readonly usage?: RunUsage;
  /** The account of the pool login that served the final attempt. */
  declare readonly account?: CredentialAccount;

  constructor(message: string, options?: RunFailureOptions) {
    super(message, options);
    this.name = 'ExtensionError';
    if (options?.usage !== undefined) {
      defineUsage(this, options.usage);
    }
  }
}

/**
 * Thrown when credentials are misconfigured for the current environment
 * (for example, local file credentials used in production without opt-in).
 * When the runtime raises it after earlier attempts of the run were retried
 * on other logins, it carries their `usage`.
 */
export class CredentialError extends RuncellError {
  declare readonly usage?: RunUsage;
  /** The account of the pool login that served the final attempt. */
  declare readonly account?: CredentialAccount;

  constructor(message: string, options?: RunFailureOptions) {
    super(message, options);
    this.name = 'CredentialError';
    if (options?.usage !== undefined) {
      defineUsage(this, options.usage);
    }
  }
}

/** Identifies the provider request a {@link ConcurrencyError} belongs to. */
export interface ConcurrencyErrorDetails {
  /** Name of the concurrency limiter. */
  limiter?: string;
  workload?: string;
  runId?: string;
  rootRunId?: string;
  parentRunId?: string;
  requestId?: string;
}

interface ConcurrencyErrorOptions extends ConcurrencyErrorDetails {
  cause?: unknown;
  usage?: RunUsage;
}

/**
 * Base class for concurrency-limit failures. RunCell did not send the
 * provider request, or aborted it ({@link ConcurrencyLeaseLostError}). This
 * makes these errors different from provider failures ({@link TurnError}).
 * Failures that the runtime creates carry the run's `usage`.
 */
export class ConcurrencyError extends RuncellError {
  declare readonly usage?: RunUsage;
  /** The account of the pool login that served the final attempt. */
  declare readonly account?: CredentialAccount;
  readonly limiter: string | undefined;
  readonly workload: string | undefined;
  readonly runId: string | undefined;
  readonly rootRunId: string | undefined;
  readonly parentRunId: string | undefined;
  readonly requestId: string | undefined;

  constructor(message: string, options: ConcurrencyErrorOptions = {}) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined);
    this.name = 'ConcurrencyError';
    this.limiter = options.limiter;
    this.workload = options.workload;
    this.runId = options.runId;
    this.rootRunId = options.rootRunId;
    this.parentRunId = options.parentRunId;
    this.requestId = options.requestId;
    if (options.usage !== undefined) {
      defineUsage(this, options.usage);
    }
  }
}

/**
 * No slot was free before the deadline. The deadline is the workload's
 * `maxWaitMs` or the end of the run's `timeoutMs`, whichever came first.
 * RunCell did not call the provider.
 */
export class ConcurrencyTimeoutError extends ConcurrencyError {
  constructor(message: string, options?: ConcurrencyErrorOptions) {
    super(message, options);
    this.name = 'ConcurrencyTimeoutError';
  }
}

/**
 * The limiter's queue already holds `maxQueued` waiting requests. RunCell
 * did not call the provider.
 */
export class ConcurrencyQueueFullError extends ConcurrencyError {
  constructor(message: string, options?: ConcurrencyErrorOptions) {
    super(message, options);
    this.name = 'ConcurrencyQueueFullError';
  }
}

/**
 * The limiter failed, for example because RunCell cannot reach its
 * database. RunCell fails closed and does not call the provider. The
 * limiter's error is the `cause`.
 */
export class ConcurrencyLimiterError extends ConcurrencyError {
  constructor(message: string, options?: ConcurrencyErrorOptions) {
    super(message, options);
    this.name = 'ConcurrencyLimiterError';
  }
}

/**
 * RunCell could not renew a held slot before its lease expired. RunCell
 * aborted the provider request that held the slot and stopped the run.
 */
export class ConcurrencyLeaseLostError extends ConcurrencyError {
  constructor(message: string, options?: ConcurrencyErrorOptions) {
    super(message, options);
    this.name = 'ConcurrencyLeaseLostError';
  }
}

/**
 * The limiter configuration is invalid, or a run selected an unknown
 * workload. This error also occurs when the limiter's settings conflict
 * with the settings of other workers that share the limiter.
 */
export class ConcurrencyConfigError extends ConcurrencyError {
  constructor(message: string, options?: ConcurrencyErrorOptions) {
    super(message, options);
    this.name = 'ConcurrencyConfigError';
  }
}

/**
 * Thrown when a sandbox cannot be attached to, or cannot be referenced for that.
 * The error of the provider is the `cause`.
 */
export class SandboxAttachError extends RuncellError {
  /**
   * - `missing`: the sandbox, or its workspace, no longer exists. A `custom`
   *   provider can throw this error with this reason from `resumeSession`.
   * - `denied`: the provider refused the credentials of the sandbox option.
   * - `unsupported`: this kind of sandbox cannot be attached to.
   * - `failed`: anything else. The workspace can still exist.
   */
  readonly reason: 'missing' | 'denied' | 'unsupported' | 'failed';

  constructor(
    message: string,
    options: {
      reason: 'missing' | 'denied' | 'unsupported' | 'failed';
      cause?: unknown;
    },
  ) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined);
    this.name = 'SandboxAttachError';
    this.reason = options.reason;
  }
}

export class NotImplementedError extends RuncellError {
  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedError';
  }
}
