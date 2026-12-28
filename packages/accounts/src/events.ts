import type { Account, AccountQuotaWindow } from './protocol.js';

/**
 * Something changed. State changes are sent once, across all processes that
 * share the database. Events hold no secrets.
 */
export type AccountsEvent =
  | {
      type:
        /** The account used 90 % of its quota. */
        | 'account.quota_low'
        | 'account.exhausted'
        /** The provider refuses the login. Someone must reconnect it. */
        | 'account.login_lost'
        /** `check()` ran with another encryption key than the login has. */
        | 'account.unreadable'
        | 'account.recovered';
      account: Account;
    }
  /**
   * A window used `threshold` percent of its quota, one of
   * `quotaAlerts.thresholds`. Sent once for each threshold and period of the
   * window; when several are crossed at once, only for the highest.
   */
  | {
      type: 'account.quota_threshold';
      account: Account;
      window: AccountQuotaWindow;
      threshold: number;
    }
  | {
      type:
        | 'account.added'
        | 'account.imported'
        | 'account.reconnected'
        | 'account.enabled'
        /** Someone set the limits of the account. They are in `account`. */
        | 'account.limits_changed'
        | 'account.refreshed'
        | 'account.resumed'
        /** `account` is its last state. */
        | 'account.removed';
      account: Account;
      actor: string;
    }
  | {
      type: 'account.disabled';
      account: Account;
      actor: string;
      reason: string;
    }
  | {
      type: 'account.renamed';
      account: Account;
      actor: string;
      previousName: string;
    }
  | {
      type: 'account.paused';
      account: Account;
      actor: string;
      /** ISO 8601. */
      until: string;
    }
  /** No account of the provider can serve a run. */
  | { type: 'pool.empty'; provider: string; nextResetAt: string | null }
  | { type: 'pool.recovered'; provider: string };
