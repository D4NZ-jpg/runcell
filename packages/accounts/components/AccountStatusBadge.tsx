import type { AccountStatus } from '@runcell/accounts/react';

const LABELS: Record<AccountStatus, string> = {
  ready: 'Ready',
  paused: 'Paused',
  exhausted: 'Out of quota',
  login_lost: 'Login lost',
  unreadable: 'Wrong key',
  disabled: 'Disabled',
};

export function AccountStatusBadge({ status }: { status: AccountStatus }) {
  return (
    <span className="rc-badge" data-status={status}>
      {LABELS[status]}
    </span>
  );
}
