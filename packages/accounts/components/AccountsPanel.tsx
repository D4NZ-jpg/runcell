'use client';

import { useAccounts, type Account } from '@runcell/accounts/react';
import { useState } from 'react';
import { AccountRow } from './AccountRow';
import { ConnectAccountDialog } from './ConnectAccountDialog';
import { DisableAccountDialog } from './DisableAccountDialog';
import { Icon } from './icons';
import { PoolSummary } from './PoolSummary';
import './accounts.css';

type OpenDialog =
  | { type: 'connect'; account?: Account }
  | { type: 'disable'; account: Account };

export function AccountsPanel({ endpoint }: { endpoint: string }) {
  const { accounts, actions, isStale, pool, refresh, stats, status } =
    useAccounts({ endpoint, withStats: true });
  const [dialog, setDialog] = useState<OpenDialog>();
  const [enablingId, setEnablingId] = useState<string>();
  const [failedEnableId, setFailedEnableId] = useState<string>();
  /** A request that ends late must not close the dialog that replaced it. */
  const close = (opened: OpenDialog) => {
    setDialog(current => (current === opened ? undefined : current));
  };
  const connect = (account?: Account) => {
    setDialog(account ? { type: 'connect', account } : { type: 'connect' });
  };

  const enable = async (account: Account) => {
    setFailedEnableId(undefined);
    setEnablingId(account.id);
    await actions.enable(account.id).catch(() => {
      setFailedEnableId(account.id);
    });
    setEnablingId(undefined);
  };
  const disable = async (account: Account, reason: string) => {
    await actions.disable(account.id, reason);
    setFailedEnableId(undefined);
  };
  const hasActionFailed = accounts.some(
    account => account.id === failedEnableId && account.status === 'disabled',
  );
  // A list that shows the account as enabled settles the failed change.
  if (failedEnableId !== undefined && !hasActionFailed) {
    setFailedEnableId(undefined);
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
                isBusy={account.id === enablingId}
                onDisable={() => {
                  setDialog({ type: 'disable', account });
                }}
                onEnable={() => void enable(account)}
                onReconnect={() => {
                  connect(account);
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
          onDisable={reason => disable(dialog.account, reason)}
          onClose={() => {
            close(dialog);
          }}
        />
      )}
    </section>
  );
}
