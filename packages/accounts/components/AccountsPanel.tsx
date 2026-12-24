import { useAccounts, type Account } from '@runcell/accounts/react';
import { useState } from 'react';
import { AccountRow } from './AccountRow';
import { ConnectAccountDialog } from './ConnectAccountDialog';
import { DisableAccountDialog } from './DisableAccountDialog';
import { PoolSummary } from './PoolSummary';
import './accounts.css';

type OpenDialog =
  | { type: 'connect'; account?: Account }
  | { type: 'disable'; account: Account };

export function AccountsPanel({ endpoint }: { endpoint: string }) {
  const { accounts, actions, isStale, pool, refresh, status } = useAccounts({
    endpoint,
  });
  const [dialog, setDialog] = useState<OpenDialog>();
  const [hasActionFailed, setHasActionFailed] = useState(false);
  const close = () => {
    setDialog(undefined);
  };

  const enable = async (account: Account) => {
    setHasActionFailed(false);
    await actions.enable(account.id).catch(() => {
      setHasActionFailed(true);
    });
  };

  if (status === 'loading') return <p className="rc-note">Loading accounts…</p>;
  if (status === 'error') {
    return (
      <div className="rc-note" role="alert">
        <p>The accounts could not be loaded.</p>
        <button type="button" onClick={() => void refresh()}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <section className="rc-accounts" aria-label="Accounts">
      <header className="rc-header">
        <PoolSummary pool={pool} />
        <button
          type="button"
          onClick={() => {
            setDialog({ type: 'connect' });
          }}
        >
          Add account
        </button>
      </header>

      {isStale && (
        <p className="rc-warning" role="status">
          The last update failed. This data may be old.
        </p>
      )}
      {hasActionFailed && (
        <p className="rc-warning" role="alert">
          The change was not confirmed. Check the account and try again.
        </p>
      )}

      {accounts.length === 0 ? (
        <p className="rc-note">No accounts yet.</p>
      ) : (
        <ul className="rc-list">
          {accounts.map(account => (
            <AccountRow
              key={account.id}
              account={account}
              onDisable={() => {
                setDialog({ type: 'disable', account });
              }}
              onEnable={() => void enable(account)}
              onReconnect={() => {
                setDialog({ type: 'connect', account });
              }}
            />
          ))}
        </ul>
      )}

      {dialog?.type === 'connect' && (
        <ConnectAccountDialog
          endpoint={endpoint}
          account={dialog.account}
          onConnected={() => void refresh()}
          onClose={close}
        />
      )}
      {dialog?.type === 'disable' && (
        <DisableAccountDialog
          account={dialog.account}
          onDisable={reason => actions.disable(dialog.account.id, reason)}
          onClose={close}
        />
      )}
    </section>
  );
}
