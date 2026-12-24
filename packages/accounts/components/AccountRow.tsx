import type { Account } from '@runcell/accounts/react';
import { AccountActions, type AccountActionsProps } from './AccountActions';
import { AccountStatusBadge } from './AccountStatusBadge';
import { formatDate } from './format';
import { QuotaMeter } from './QuotaMeter';

export function AccountRow(props: AccountActionsProps) {
  const { account } = props;
  return (
    <li className="rc-row">
      <div className="rc-name">
        <strong>{account.name}</strong>
        {account.plan && <span>{account.plan}</span>}
      </div>
      <AccountStatusBadge status={account.status} />
      <AccountDetail account={account} />
      <AccountActions {...props} />
    </li>
  );
}

function AccountDetail({ account }: { account: Account }) {
  if (account.statusSince) {
    return (
      <span className="rc-detail">
        Since {formatDate(account.statusSince)}
        {account.disabledReason && `: ${account.disabledReason}`}
      </span>
    );
  }
  return account.quota ? (
    <QuotaMeter quota={account.quota} />
  ) : (
    <span className="rc-detail">No quota data yet</span>
  );
}
