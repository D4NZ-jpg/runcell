'use client';

import type {
  Account,
  AccountStats,
  AccountStatus,
  CheckFailureKind,
} from '@runcell/accounts/react';
import { AccountMenu, type AccountMenuItem } from './AccountMenu';
import { AccountStatusBadge } from './AccountStatusBadge';
import { AccountSwitch } from './AccountSwitch';
import { formatAgo, formatDate, formatIn, formatWindow } from './format';
import { QuotaMeter } from './QuotaMeter';

export interface AccountRowProps {
  account: Account;
  /** Shown when the server has limits. */
  stats?: AccountStats | undefined;
  isBusy: boolean;
  onDisable: () => void;
  onEnable: () => void;
  onReconnect: () => void;
  /** The menu shows the actions that are given. */
  onRefresh?: () => void;
  onRename?: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onRemove?: () => void;
}

const CHECK_FAILURES: Record<CheckFailureKind, string> = {
  unreachable: 'provider not reachable',
  refused: 'provider refused the request',
  unreadable: 'wrong encryption key',
};

export function AccountRow({
  account,
  stats,
  isBusy,
  onDisable,
  onEnable,
  onReconnect,
  onRefresh,
  onRename,
  onPause,
  onResume,
  onRemove,
}: AccountRowProps) {
  const { lastCheckFailure, name, pausedUntil, plan, status } = account;
  const needsLogin = status === 'login_lost' || status === 'unreadable';
  // A person's pause outlasts what the status shows meanwhile.
  const isPausedByPerson =
    typeof pausedUntil === 'string' && Date.parse(pausedUntil) > Date.now();
  const items: AccountMenuItem[] = [
    ...(onRefresh ? [{ label: 'Refresh', onSelect: onRefresh }] : []),
    ...(onRename ? [{ label: 'Rename…', onSelect: onRename }] : []),
    ...(onResume && (status === 'paused' || isPausedByPerson)
      ? [{ label: 'Resume', onSelect: onResume }]
      : onPause && status !== 'disabled'
        ? [{ label: 'Pause…', onSelect: onPause }]
        : []),
    ...(onRemove
      ? [{ label: 'Remove…', onSelect: onRemove, isDanger: true }]
      : []),
  ];
  return (
    <li className="rc-row" data-status={status}>
      <div className="rc-account">
        <div>
          <strong title={name}>{name}</strong>
          {plan && <span className="rc-plan">{plan}</span>}
        </div>
        <AccountStatusBadge status={status} />
        {stats && stats.maxConcurrent !== null && <AccountLoad stats={stats} />}
        {isPausedByPerson && status !== 'paused' && (
          <span className="rc-detail">
            Paused until {formatDate(pausedUntil)}
          </span>
        )}
        {lastCheckFailure && (
          <span className="rc-warning">
            Check failed {formatAgo(lastCheckFailure.at)}:{' '}
            {CHECK_FAILURES[lastCheckFailure.kind]}
          </span>
        )}
      </div>
      <AccountDetail account={account} />
      <div className="rc-actions">
        {items.length > 0 && (
          <AccountMenu name={name} items={items} isBusy={isBusy} />
        )}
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
  const isPaused = status === 'paused' && statusUntil !== null;
  if (quotas.length === 0) {
    return (
      <div className="rc-detail">
        <span>No quota data yet</span>
        {isPaused && <span>Resumes {formatIn(statusUntil)}</span>}
      </div>
    );
  }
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
