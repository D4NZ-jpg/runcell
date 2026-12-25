import type { AccountStatus } from '@runcell/accounts/react';

const LABELS: Record<AccountStatus, string> = {
  ready: 'Ready',
  paused: 'Paused',
  exhausted: 'Out of quota',
  login_lost: 'Login lost',
  unreadable: 'Wrong key',
  disabled: 'Disabled',
};

const LOST =
  'M6 0a6 6 0 1 0 0 12A6 6 0 0 0 6 0ZM5.1 2.7h1.8v4H5.1ZM5.1 7.8h1.8v1.7H5.1Z';

/** Each status has its own shape, so color is never the only signal. */
const SHAPES: Record<AccountStatus, string> = {
  ready: 'M6 2a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
  paused: 'M2.5 2h2.4v8H2.5ZM7.1 2h2.4v8H7.1Z',
  exhausted:
    'M6 1.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM6 3.4a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2Z',
  login_lost: LOST,
  unreadable: LOST,
  disabled: 'M2 5h8v2H2Z',
};

export interface AccountStatusBadgeProps {
  status: AccountStatus;
  /** Shows how many accounts have the status. */
  count?: number;
}

export function AccountStatusBadge({ status, count }: AccountStatusBadgeProps) {
  const label = LABELS[status];
  return (
    <span className="rc-status" data-status={status}>
      <svg viewBox="0 0 12 12" aria-hidden="true">
        <path d={SHAPES[status]} fillRule="evenodd" />
      </svg>
      {count === undefined ? label : `${count} ${label.toLowerCase()}`}
    </span>
  );
}
