import type { Account, AccountPool } from '@runcell/accounts/react';
import { formatAgo, formatDate } from './format';
import { StatusCounts } from './StatusCounts';

/** Warn when the scheduled `accounts.check()` seems to have stopped. */
const CHECK_OVERDUE_MS = 45 * 60_000;

export interface PoolSummaryProps {
  accounts: Account[];
  pool: AccountPool;
}

export function PoolSummary({ accounts, pool }: PoolSummaryProps) {
  const { lastCheckedAt, nextResetAt } = pool;
  const isOverdue =
    lastCheckedAt === null ||
    Date.now() - Date.parse(lastCheckedAt) > CHECK_OVERDUE_MS;

  return (
    <div className="rc-summary">
      <PoolHeadline accounts={accounts} />
      <StatusCounts accounts={accounts} />
      <p>
        {nextResetAt && <span>Next quota reset {formatDate(nextResetAt)}</span>}
        <span className={isOverdue ? 'rc-overdue' : undefined}>
          {lastCheckedAt
            ? `Checked ${formatAgo(lastCheckedAt)}`
            : 'Not checked yet'}
        </span>
      </p>
    </div>
  );
}

export function PoolHeadline({ accounts }: { accounts: Account[] }) {
  const enabled = accounts.filter(account => account.status !== 'disabled');
  const ready = enabled.filter(account => account.status === 'ready').length;
  return (
    <strong>
      {ready === 0
        ? 'No account is ready'
        : `${ready} of ${enabled.length} enabled accounts ready`}
    </strong>
  );
}
