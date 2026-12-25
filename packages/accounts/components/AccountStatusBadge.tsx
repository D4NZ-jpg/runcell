import type { AccountStatus } from '@runcell/accounts/react';
import './accounts.css';

const LABELS: Record<AccountStatus, string> = {
  ready: 'Ready',
  paused: 'Paused',
  exhausted: 'Out of quota',
  login_lost: 'Login lost',
  unreadable: 'Wrong key',
  disabled: 'Disabled',
};

const CIRCLE = 'M6 0a6 6 0 1 0 0 12A6 6 0 0 0 6 0Z';

/** A circle with a sign for each status, so color is not the only signal. */
const SHAPES: Record<AccountStatus, string> = {
  ready: `${CIRCLE}M5.2 8.9 2.7 6.4l1-1 1.5 1.5 3.1-3.1 1 1Z`,
  paused: `${CIRCLE}M3.9 3.3h1.5v5.4H3.9ZM6.6 3.3h1.5v5.4H6.6Z`,
  exhausted: `${CIRCLE}M6 1.9a4.1 4.1 0 1 1 0 8.2 4.1 4.1 0 0 1 0-8.2Z`,
  login_lost: `${CIRCLE}M5.1 2.7h1.8v4H5.1ZM5.1 7.8h1.8v1.7H5.1Z`,
  unreadable: `${CIRCLE}M4.4 3.4 6 5l1.6-1.6 1 1L7 6l1.6 1.6-1 1L6 7 4.4 8.6l-1-1L5 6 3.4 4.4Z`,
  disabled: `${CIRCLE}M3 5.2h6v1.6H3Z`,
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
