'use client';

import type { Account, AccountStatus } from '@runcell/accounts/react';
import { AccountStatusBadge } from './AccountStatusBadge';
import { AccountSwitch } from './AccountSwitch';
import { formatDate, formatIn, formatWindow } from './format';
import { QuotaMeter } from './QuotaMeter';

export interface AccountRowProps {
  account: Account;
  isBusy: boolean;
  onDisable: () => void;
  onEnable: () => void;
  onReconnect: () => void;
}

export function AccountRow({
  account,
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
