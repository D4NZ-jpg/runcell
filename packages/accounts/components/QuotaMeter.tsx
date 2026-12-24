import type { AccountQuota } from '@runcell/accounts/react';
import { formatDate } from './format';

export function QuotaMeter({ quota }: { quota: AccountQuota }) {
  const usedPercent = Math.round(quota.usedPercent);
  return (
    <div className="rc-quota" data-low={usedPercent >= 90 || undefined}>
      <progress value={usedPercent} max={100} aria-label="Quota used" />
      <span>{usedPercent}%</span>
      {quota.resetsAt && (
        <time dateTime={quota.resetsAt}>
          Resets {formatDate(quota.resetsAt)}
        </time>
      )}
    </div>
  );
}
