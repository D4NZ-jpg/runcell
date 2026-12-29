import type { CredentialLeaseRequest } from 'runcell';
import type { AccountFailure } from './provider.js';

/** What a run that a tool starts takes over from the run of that tool. */
export interface SubagentPolicy {
  /**
   * `inherit`: the account of the parent run, while it can serve a run, even
   * when it is full. `select`: its own account. Defaults to `select`.
   */
  account?: 'inherit' | 'select';
  /**
   * `inherit`: the workload of the parent run. `select`: the one of its own
   * `credentials()` call. Defaults to `select`.
   */
  workload?: 'inherit' | 'select';
}

/** When a run moves to another account after its account failed. */
export interface FailoverPolicy {
  /**
   * Accounts a run tries at most. One that it comes back to counts again. Omit
   * for no limit.
   */
  maxAttempts?: number;
  /** Failures the run moves on. Defaults to both. */
  on?: readonly ('login_lost' | 'exhausted')[];
  /** Whether a run of `agent.stream` moves. Defaults to `true`. */
  allowStreaming?: boolean;
  /** Whether a run that continues a thread moves. Defaults to `true`. */
  allowThreadContinuation?: boolean;
  /** Whether a run that a tool started moves. Defaults to `true`. */
  allowSubagents?: boolean;
  /**
   * Move only when no provider request of the attempt completed. Defaults
   * to `false`.
   */
  requireNoAnswer?: boolean;
}

const CHOICES = ['inherit', 'select'];
const FAILURES: NonNullable<FailoverPolicy['on']> = ['login_lost', 'exhausted'];

function assertObject(name: string, value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `"${name}" must be an object, received: ${JSON.stringify(value)}.`,
    );
  }
}

export function validateSubagentPolicy(
  policy: SubagentPolicy = {},
): Required<SubagentPolicy> {
  assertObject('subagents', policy);
  const { account = 'select', workload = 'select' } = policy;
  for (const [name, value] of Object.entries({ account, workload })) {
    if (!CHOICES.includes(value)) {
      throw new Error(
        `"subagents.${name}" must be one of ${CHOICES.join(', ')}, received: ${JSON.stringify(value)}.`,
      );
    }
  }
  return { account, workload };
}

export function validateFailoverPolicy(
  policy: FailoverPolicy = {},
): Required<FailoverPolicy> {
  assertObject('failover', policy);
  const {
    maxAttempts = Infinity,
    on = FAILURES,
    allowStreaming = true,
    allowThreadContinuation = true,
    allowSubagents = true,
    requireNoAnswer = false,
  } = policy;
  if (
    policy.maxAttempts !== undefined &&
    !(Number.isInteger(maxAttempts) && maxAttempts >= 1)
  ) {
    throw new Error(
      `"failover.maxAttempts" must be a positive integer, received: ${JSON.stringify(maxAttempts)}.`,
    );
  }
  if (
    !Array.isArray(on) ||
    !on.every(kind => FAILURES.some(failure => failure === kind))
  ) {
    throw new Error(
      `"failover.on" must list only ${FAILURES.join(' and ')}, received: ${JSON.stringify(on)}.`,
    );
  }
  const flags = {
    allowStreaming,
    allowThreadContinuation,
    allowSubagents,
    requireNoAnswer,
  };
  for (const [name, value] of Object.entries(flags)) {
    if (typeof value !== 'boolean') {
      throw new Error(
        `"failover.${name}" must be a boolean, received: ${JSON.stringify(value)}.`,
      );
    }
  }
  return { maxAttempts, on, ...flags };
}

/**
 * Whether the policy lets the run of `request` move to another account.
 * `failure` is the account failure that ended the attempt, when there was
 * one: a login that this process cannot read is not one.
 */
export function allowsMove(
  policy: Required<FailoverPolicy>,
  request: CredentialLeaseRequest,
  outcome: { answered: boolean; failure?: AccountFailure },
): boolean {
  const kind = outcome.failure?.kind;
  if (kind === 'login_lost' || kind === 'exhausted') {
    if (!policy.on.includes(kind)) return false;
  }
  return (
    (request.attempt ?? 1) < policy.maxAttempts &&
    (policy.allowStreaming || request.streaming !== true) &&
    (policy.allowThreadContinuation || request.continuesThread !== true) &&
    (policy.allowSubagents || request.parentRunId === undefined) &&
    (!policy.requireNoAnswer || !outcome.answered)
  );
}
