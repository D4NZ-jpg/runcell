import type { Account } from '@runcell/accounts/react';

export interface AccountActionsProps {
  account: Account;
  onDisable: () => void;
  onEnable: () => void;
  onReconnect: () => void;
}

export function AccountActions({
  account,
  onDisable,
  onEnable,
  onReconnect,
}: AccountActionsProps) {
  const needsLogin =
    account.status === 'login_lost' || account.status === 'unreadable';
  return (
    <div className="rc-actions">
      <button
        type="button"
        data-primary={needsLogin || undefined}
        aria-label={`Reconnect ${account.name}`}
        onClick={onReconnect}
      >
        Reconnect
      </button>
      {account.status === 'disabled' ? (
        <button
          type="button"
          aria-label={`Enable ${account.name}`}
          onClick={onEnable}
        >
          Enable
        </button>
      ) : (
        <button
          type="button"
          aria-label={`Disable ${account.name}`}
          onClick={onDisable}
        >
          Disable
        </button>
      )}
    </div>
  );
}
