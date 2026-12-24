import type { AccountPool } from '@runcell/accounts/react';
import { formatAgo, formatDate } from './format';

/** Warn when the scheduled `accounts.check()` seems to have stopped. */
const CHECK_OVERDUE_MS = 45 * 60_000;

export function PoolSummary({ pool }: { pool: AccountPool }) {
  const { lastCheckedAt, nextResetAt, total, usable } = pool;
  const isOverdue =
    lastCheckedAt === null ||
    Date.now() - Date.parse(lastCheckedAt) > CHECK_OVERDUE_MS;

  return (
    <div className="rc-summary">
      <strong>
        {usable} of {total} usable
      </strong>
      {nextResetAt && <span>Next reset {formatDate(nextResetAt)}</span>}
      <span className={isOverdue ? 'rc-overdue' : undefined}>
        {lastCheckedAt
          ? `Checked ${formatAgo(lastCheckedAt)}`
          : 'Not checked yet'}
      </span>
    </div>
  );
}
