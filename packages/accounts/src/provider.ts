import type { StoredCredential } from 'runcell';

export type OAuthCredential = Extract<StoredCredential, { type: 'oauth' }>;

/** One quota window of an account. */
export interface QuotaWindow {
  /** Length of the window, in seconds. Leave out when it is not known. */
  windowSeconds?: number;
  usedPercent: number;
  /** When the window began. Leave out when it is not known. */
  startsAt?: Date;
  resetsAt: Date | null;
}

export interface QuotaReading {
  /** Share of the quota window that blocks first, 0 to 100. */
  usedPercent: number;
  /** When the quota window began. Leave out when it is not known. */
  startsAt?: Date;
  resetsAt: Date | null;
  plan?: string;
  /**
   * Every window the provider reports. The package picks the window that
   * blocks first from them, so the fields above describe that window. A
   * reading without `windows` is one window.
   */
  windows?: QuotaWindow[];
}

/** The provider refuses the login. Trying again with it cannot help. */
export class LoginRejectedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LoginRejectedError';
  }
}

export type LoginPoll =
  | { status: 'pending'; slowDown?: boolean }
  | {
      status: 'complete';
      credential: OAuthCredential;
      /** Stable id of the provider account. Stored as a hash. */
      identity: string;
      /** Name for a new account when the user gave none. */
      label?: string;
      plan?: string;
    }
  | {
      status: 'failed';
      /**
       * For a wrapper of the provider that logs it. The package reports
       * the failure as `unknown` and does not log the message.
       */
      message?: string;
    };

/** Why a run failed, when its account is the cause. */
export type AccountFailure =
  | { kind: 'login_lost' }
  | { kind: 'exhausted'; resetsAt: Date | null }
  /** The provider asked to slow down, without saying the quota is used up. */
  | { kind: 'paused' };

/**
 * Everything the package needs to know about one provider. Its methods can run
 * for several accounts at the same time: `check()` reads the quotas of four at
 * once, and runs refresh logins on their own.
 *
 * `check()` goes on with one account at a time when `refresh` or `readQuota`
 * throws an `Error` that asks to slow down: it, or an `Error` in its `cause`
 * chain, has the number 429 or 503 as `status`, `statusCode` or
 * `response.status`. Nothing else counts, such as a 403 or a message.
 */
export interface AccountProvider {
  /** Provider id: the model prefix and the key in the credential blob. */
  id: string;
  /** Refresh a login that expires within this time. */
  refreshBeforeMs: number;
  startLogin(signal: AbortSignal): Promise<{
    userCode: string;
    verificationUrl: string;
    pollIntervalMs: number;
    expiresAt: Date;
    /** Passed back to `pollLogin`. Must survive JSON. */
    state: Record<string, string>;
  }>;
  /** Ask once whether the user approved the login. */
  pollLogin(
    state: Record<string, string>,
    signal: AbortSignal,
  ): Promise<LoginPoll>;
  /** @throws {LoginRejectedError} when the provider refuses the login. */
  refresh(
    credential: OAuthCredential,
    signal: AbortSignal,
  ): Promise<OAuthCredential>;
  /** @throws {LoginRejectedError} when the provider refuses the login. */
  readQuota(
    credential: OAuthCredential,
    signal: AbortSignal,
  ): Promise<QuotaReading | undefined>;
  quotaFromHeaders(headers: Record<string, string>): QuotaReading | undefined;
  /** Classify the error of a run. Walks no cause chain. */
  classifyFailure(message: string): AccountFailure | undefined;
  /**
   * The stable id of the provider account that a stored login belongs to,
   * as `LoginPoll.identity` reports it. Needed for `importAccount()`.
   */
  identityOf?(credential: OAuthCredential): string | undefined;
}
