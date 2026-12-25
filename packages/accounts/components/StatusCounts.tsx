import type { Account, AccountStatus } from '@runcell/accounts/react';
import { AccountStatusBadge } from './AccountStatusBadge';

const ORDER: AccountStatus[] = [
  'paused',
  'exhausted',
  'login_lost',
  'unreadable',
  'disabled',
];

/** How many accounts are not ready, by status. */
export function StatusCounts({ accounts }: { accounts: Account[] }) {
  return (
    <div className="rc-counts">
      {ORDER.map(status => {
        const count = accounts.filter(it => it.status === status).length;
        return (
          count > 0 && (
            <AccountStatusBadge key={status} status={status} count={count} />
          )
        );
      })}
    </div>
  );
}
