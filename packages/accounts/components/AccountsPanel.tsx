'use client';

import {
  useAccounts,
  type Account,
  type AccountStatus,
} from '@runcell/accounts/react';
import { useState } from 'react';
import { AccountRow } from './AccountRow';
import { ConnectAccountDialog } from './ConnectAccountDialog';
import { DisableAccountDialog } from './DisableAccountDialog';
import { Icon } from './icons';
import { PauseAccountDialog } from './PauseAccountDialog';
import { PoolSummary } from './PoolSummary';
import { RemoveAccountDialog } from './RemoveAccountDialog';
import { RenameAccountDialog } from './RenameAccountDialog';
import './accounts.css';

type OpenDialog =
  | { type: 'connect'; account?: Account }
  | { type: 'disable' | 'rename' | 'pause' | 'remove'; account: Account };

/** A change that failed while the account still shows the status it had. */
interface FailedChange {
  accountId: string;
  status: AccountStatus;
}

export function AccountsPanel({ endpoint }: { endpoint: string }) {
  const { accounts, actions, isStale, pool, refresh, stats, status } =
    useAccounts({ endpoint, withStats: true });
  const [dialog, setDialog] = useState<OpenDialog>();
  const [busyId, setBusyId] = useState<string>();
  const [failedChange, setFailedChange] = useState<FailedChange>();
  /** A request that ends late must not close the dialog that replaced it. */
  const close = (opened: OpenDialog) => {
    setDialog(current => (current === opened ? undefined : current));
  };
  const connect = (account?: Account) => {
    setDialog(account ? { type: 'connect', account } : { type: 'connect' });
  };

  /** An action without a dialog: enable or resume. */
  const change = async (account: Account, act: () => Promise<void>) => {
    setFailedChange(undefined);
    setBusyId(account.id);
    await act().catch(() => {
      setFailedChange({ accountId: account.id, status: account.status });
    });
    setBusyId(undefined);
  };
  // A failed check shows in the row, so it is not a failed change.
  const refreshAccount = async (account: Account) => {
    setBusyId(account.id);
    await actions.refresh(account.id).catch(() => undefined);
    setBusyId(undefined);
  };
  const confirmed = async (act: Promise<void>) => {
    await act;
    setFailedChange(undefined);
  };
  const hasActionFailed = accounts.some(
    account =>
      account.id === failedChange?.accountId &&
      account.status === failedChange.status,
  );
  // A list that shows the account as changed settles the failed change.
  if (failedChange !== undefined && !hasActionFailed) {
    setFailedChange(undefined);
  }

  if (status === 'loading') return <p className="rc-note">Loading accounts…</p>;
  if (status === 'error') {
    return (
      <div className="rc-note" role="alert">
        <p>The accounts could not be loaded.</p>
        <button
          type="button"
          className="rc-button"
          onClick={() => void refresh()}
        >
          Try again
        </button>
      </div>
    );
  }

  return (
    <section className="rc-accounts" aria-label="Accounts">
      {accounts.length === 0 ? (
        <div className="rc-empty">
          <strong>No accounts yet</strong>
          <p>Add a provider account, and agents can start to use it.</p>
          <button
            type="button"
            className="rc-button"
            data-primary
            onClick={() => {
              connect();
            }}
          >
            <Icon name="plus" /> Add account
          </button>
        </div>
      ) : (
        <>
          <header className="rc-header">
            <PoolSummary accounts={accounts} pool={pool} />
            <button
              type="button"
              className="rc-button"
              onClick={() => {
                connect();
              }}
            >
              <Icon name="plus" /> Add account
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
          <ul className="rc-list">
            <li className="rc-columns" aria-hidden="true">
              <span>Account</span>
              <span className="rc-legend">
                <span>
                  <span className="rc-swatch" /> Quota left
                </span>
                {accounts.some(account => account.quota?.startsAt) && (
                  <span title="What would be left if the quota was used evenly until the reset">
                    <span className="rc-pace" /> Even pace
                  </span>
                )}
              </span>
              <span>Enabled</span>
            </li>
            {accounts.map(account => (
              <AccountRow
                key={account.id}
                account={account}
                stats={stats.find(({ id }) => id === account.id)}
                isBusy={account.id === busyId}
                onDisable={() => {
                  setDialog({ type: 'disable', account });
                }}
                onEnable={() =>
                  void change(account, () => actions.enable(account.id))
                }
                onReconnect={() => {
                  connect(account);
                }}
                onRefresh={() => void refreshAccount(account)}
                onRename={() => {
                  setDialog({ type: 'rename', account });
                }}
                onPause={() => {
                  setDialog({ type: 'pause', account });
                }}
                onResume={() =>
                  void change(account, () => actions.resume(account.id))
                }
                onRemove={() => {
                  setDialog({ type: 'remove', account });
                }}
              />
            ))}
          </ul>
        </>
      )}

      {dialog?.type === 'connect' && (
        <ConnectAccountDialog
          endpoint={endpoint}
          account={dialog.account}
          onConnected={() => void refresh()}
          onClose={() => {
            close(dialog);
          }}
        />
      )}
      {dialog?.type === 'disable' && (
        <DisableAccountDialog
          account={dialog.account}
          onDisable={reason =>
            confirmed(actions.disable(dialog.account.id, reason))
          }
          onClose={() => {
            close(dialog);
          }}
        />
      )}
      {dialog?.type === 'rename' && (
        <RenameAccountDialog
          account={dialog.account}
          onRename={name => confirmed(actions.rename(dialog.account.id, name))}
          onClose={() => {
            close(dialog);
          }}
        />
      )}
      {dialog?.type === 'pause' && (
        <PauseAccountDialog
          account={dialog.account}
          onPause={until => confirmed(actions.pause(dialog.account.id, until))}
          onClose={() => {
            close(dialog);
          }}
        />
      )}
      {dialog?.type === 'remove' && (
        <RemoveAccountDialog
          account={dialog.account}
          onRemove={confirm =>
            confirmed(actions.remove(dialog.account.id, confirm))
          }
          onClose={() => {
            close(dialog);
          }}
        />
      )}
    </section>
  );
}
