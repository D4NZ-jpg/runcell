/** Types shared by the HTTP handler and its browser clients. */

export type AccountStatus =
  /** Runs can use the account. */
  | 'ready'
  /** The provider asked to slow down. Lasts seconds to minutes. */
  | 'paused'
  /** The quota is used up until `quota.resetsAt`. */
  | 'exhausted'
  /** The provider no longer accepts the login. Reconnect the account. */
  | 'login_lost'
  /** The login was saved with another encryption key. */
  | 'unreadable'
  | 'disabled';

export interface AccountQuota {
  usedPercent: number;
  /** ISO 8601, like `resetsAt`. `null` when the provider did not say. */
  startsAt: string | null;
  resetsAt: string | null;
}

export interface AccountQuotaWindow extends AccountQuota {
  /** Length of the window, in seconds. `null` when the provider did not say. */
  windowSeconds: number | null;
  /** This window keeps the account `exhausted` now. */
  isBlocking: boolean;
}

/** An account without secrets. All dates are ISO 8601. */
export interface Account {
  id: string;
  name: string;
  provider: string;
  status: AccountStatus;
  /** Reference of the system the account was imported from. */
  externalId: string | null;
  plan: string | null;
  /**
   * The window of `quotas` that blocks first: the full one that blocks
   * longest, or else the longest one.
   */
  quota: AccountQuota | null;
  /**
   * Every window whose reset has not passed, shortest first. One window when
   * the provider reports no more.
   */
  quotas: AccountQuotaWindow[];
  /** When the current status began, if the status has a start. */
  statusSince: string | null;
  /** When the current status ends by itself, if it does. */
  statusUntil: string | null;
  disabledReason: string | null;
  lastCheckedAt: string | null;
}

export interface AccountPool {
  usable: number;
  /** Accounts that are not disabled. */
  total: number;
  /** When the next exhausted account gets its quota back. */
  nextResetAt: string | null;
  /** When `check()` last finished. `null` when it never ran. */
  lastCheckedAt: string | null;
}

export interface AccountsSnapshot {
  accounts: Account[];
  pool: AccountPool;
}

/** What the person who logs in needs to see. */
export interface DeviceLogin {
  loginId: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: string;
  /** Until `expiresAt`, by the clock of the server. Older servers omit it. */
  expiresInMs?: number;
  pollIntervalMs: number;
}

export type LoginFailure =
  | 'expired'
  /** Reconnect was approved with another provider account. */
  | 'different_account'
  /** The provider account already exists under another name. */
  | 'already_added'
  | 'unknown';

export type LoginProgress =
  | { status: 'waiting'; pollIntervalMs: number }
  | { status: 'connected'; account: Account }
  | { status: 'failed'; reason: LoginFailure };

/** The account to reconnect, or the details of a new one. */
export type LoginTarget =
  { accountId: string } | { provider?: string; name?: string };

/** Body of a `POST` to the handler. */
export type AccountsAction =
  | { action: 'disable'; accountId: string; reason: string }
  | { action: 'enable'; accountId: string }
  | { action: 'start_login'; target: LoginTarget }
  | { action: 'poll_login'; loginId: string };
