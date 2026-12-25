'use client';

import { useAccounts, type Account } from '@runcell/accounts/react';
import { PoolHeadline } from './PoolSummary';
import { QuotaBar } from './QuotaMeter';
import { StatusCounts } from './StatusCounts';
import './accounts.css';

export interface AccountsTileProps {
  endpoint: string;
  /** Your page with the `AccountsPanel`. */
  href: string;
}

/** A small overview for a dashboard. */
export function AccountsTile({ endpoint, href }: AccountsTileProps) {
  const { accounts, status } = useAccounts({ endpoint });
  const enabled = accounts.filter(account => account.status !== 'disabled');

  return (
    <section className="rc-tile" aria-label="Agent accounts">
      <h2>Agent accounts</h2>
      {status === 'loading' && <p>Loading…</p>}
      {status === 'error' && (
        <p role="alert">The accounts could not be loaded.</p>
      )}
      {status === 'ready' && (
        <>
          <PoolHeadline accounts={accounts} />
          {enabled.length > 0 && (
            <ul aria-label="Quota left for each account">
              {enabled.map(account => (
                <li key={account.id} title={account.name}>
                  {account.quota && !needsLogin(account) ? (
                    <QuotaBar quota={account.quota} />
                  ) : (
                    <div
                      className="rc-bar"
                      data-problem={needsLogin(account) || undefined}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          {enabled.length > 0 && <p>Quota left for each account</p>}
          <StatusCounts accounts={enabled} />
        </>
      )}
      <a className="rc-button" href={href}>
        Manage accounts
      </a>
    </section>
  );
}

function needsLogin({ status }: Account): boolean {
  return status === 'login_lost' || status === 'unreadable';
}
