'use client';

import type {
  Account,
  AccountStats,
  AccountStatus,
} from '@runcell/accounts/react';
import { AccountStatusBadge } from './AccountStatusBadge';
import { AccountSwitch } from './AccountSwitch';
import { formatDate, formatIn, formatWindow } from './format';
import { QuotaMeter } from './QuotaMeter';

export interface AccountRowProps {
  account: Account;
  /** Shown when the server has limits. */
  stats?: AccountStats | undefined;
  isBusy: boolean;
  onDisable: () => void;
  onEnable: () => void;
  onReconnect: () => void;
}

export function AccountRow({
  account,
  stats,
  isBusy,
  onDisable,
  onEnable,
  onReconnect,
}: AccountRowProps) {
  const { name, plan, status } = account;
  const needsLogin = status === 'login_lost' || status === 'unreadable';
  return (
    <li className="rc-row" data-status={status}>
      <div className="rc-account">
        <div>
          <strong title={name}>{name}</strong>
          {plan && <span className="rc-plan">{plan}</span>}
        </div>
        <AccountStatusBadge status={status} />
        {stats && stats.maxConcurrent !== null && <AccountLoad stats={stats} />}
      </div>
      <AccountDetail account={account} />
      <div className="rc-actions">
        {needsLogin && (
          <button
            type="button"
            className="rc-button"
            data-primary
            aria-label={`Reconnect ${name}`}
            onClick={onReconnect}
          >
            Reconnect
          </button>
        )}
        <AccountSwitch
          name={name}
          isOn={status !== 'disabled'}
          isBusy={isBusy}
          onDisable={onDisable}
          onEnable={onEnable}
        />
      </div>
    </li>
  );
}

/** Its requests, with a limit on the server. */
function AccountLoad({ stats }: { stats: AccountStats }) {
  const { active, maxConcurrent, queued, requestsPerMinute } = stats;
  const started = stats.startedLastMinute ?? 0;
  return (
    <span className="rc-load">
      <span title="Requests in progress, of the most at once">
        {active} of {maxConcurrent} active
      </span>
      <span title="Requests waiting for a turn">{queued} queued</span>
      <span title="Requests started in the last minute, and the rate limit">
        {requestsPerMinute === null
          ? `${started} per minute`
          : `${started} of ${requestsPerMinute} per minute`}
      </span>
    </span>
  );
}

const NEXT_STEPS: Partial<Record<AccountStatus, string>> = {
  login_lost: 'Sign in again to use it',
  unreadable: 'Saved with another encryption key',
};

function AccountDetail({ account }: { account: Account }) {
  const { disabledReason, quotas, status, statusSince, statusUntil } = account;
  if (statusSince) {
    return (
      <div className="rc-detail">
        <span>{disabledReason ?? NEXT_STEPS[status]}</span>
        <span>Since {formatDate(statusSince)}</span>
      </div>
    );
  }
  if (quotas.length === 0) {
    return <div className="rc-detail">No quota data yet</div>;
  }
  const isPaused = status === 'paused' && statusUntil !== null;
  return (
    <div className="rc-quotas">
      {quotas.map((window, index) => (
        <QuotaMeter
          key={index}
          quota={window}
          name={
            window.windowSeconds === null
              ? undefined
              : formatWindow(window.windowSeconds)
          }
          isBlocking={window.isBlocking}
          // A pause is short, so it goes with the shortest window.
          note={
            isPaused && index === 0
              ? `Resumes ${formatIn(statusUntil)}`
              : undefined
          }
        />
      ))}
    </div>
  );
}
