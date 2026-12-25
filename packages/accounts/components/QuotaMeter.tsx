import type { AccountQuota } from '@runcell/accounts/react';
import type { CSSProperties, ReactNode } from 'react';
import { formatDate } from './format';
import './accounts.css';

/** Show the bar in the warning color from here on. */
const LOW_PERCENT = 25;

export interface QuotaMeterProps {
  quota: AccountQuota;
  /** Shown instead of the reset time. */
  note?: string | undefined;
}

export function QuotaMeter({ quota, note }: QuotaMeterProps) {
  const left = quotaLeft(quota);
  const isLow = left <= LOW_PERCENT;
  const evenLeft = evenQuotaLeft(quota);
  return (
    <div className="rc-quota" data-low={isLow || undefined}>
      <QuotaBar quota={quota}>
        {evenLeft !== undefined && left > 0 && (
          <span
            className="rc-pace"
            style={{ '--rc-at': `${evenLeft}%` } as CSSProperties}
            title={`Even pace: ${evenLeft}% would be left now`}
          />
        )}
      </QuotaBar>
      <div>
        <strong>
          {isLow && left > 0 && 'Low, '}
          {left}% left
        </strong>
        {note ? (
          <span>{note}</span>
        ) : (
          quota.resetsAt && (
            <time dateTime={quota.resetsAt}>
              Resets {formatDate(quota.resetsAt)}
            </time>
          )
        )}
      </div>
    </div>
  );
}

export function QuotaBar({
  quota,
  children,
}: {
  quota: AccountQuota;
  children?: ReactNode;
}) {
  const left = quotaLeft(quota);
  return (
    <div
      className="rc-bar"
      data-low={left <= LOW_PERCENT || undefined}
      role="meter"
      aria-label="Quota left"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={left}
      aria-valuetext={`${left}%`}
    >
      <span style={{ width: `${left}%` }} />
      {children}
    </div>
  );
}

function quotaLeft({ usedPercent }: AccountQuota): number {
  return 100 - Math.round(usedPercent);
}

/** What would be left now if the quota was used evenly until the reset. */
function evenQuotaLeft({ startsAt, resetsAt }: AccountQuota) {
  if (!startsAt || !resetsAt) return undefined;
  const start = Date.parse(startsAt);
  const share =
    (Date.parse(resetsAt) - Date.now()) / (Date.parse(resetsAt) - start);
  return Math.round(Math.min(1, Math.max(0, share)) * 100);
}
