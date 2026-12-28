---
pageClass: account-components
---

# Account components

React components to manage the accounts of
[`@runcell/accounts`](./accounts.md). Copy them into your project and change
them as you like.

The demos on this page use sample data.

## Copy the components

```bash
cp -r node_modules/@runcell/accounts/components \
  src/components/accounts
```

You need React 18 or later and the [admin API route](./accounts.md#set-it-up).

## Accounts panel

The full accounts page: a summary, the list, and dialogs to add, reconnect,
disable, rename, pause, and remove accounts. The menu of a row also checks the
account on request.

<AccountsDemo name="panel" />

```tsx
import { AccountsPanel } from '@/components/accounts/AccountsPanel';

export default function AccountsPage() {
  return <AccountsPanel endpoint="/api/accounts" />;
}
```

:::: details Source of `AccountsPanel` and `AccountRow`

::: code-group

<<< ../packages/accounts/components/AccountsPanel.tsx

<<< ../packages/accounts/components/AccountRow.tsx

:::

::::

## Dashboard tile

A small overview for your dashboard. It links to your accounts page.

<AccountsDemo name="tile" />

```tsx
import { AccountsTile } from '@/components/accounts/AccountsTile';

<AccountsTile endpoint="/api/accounts" href="/admin/accounts" />;
```

::: details Source of `AccountsTile`

<<< ../packages/accounts/components/AccountsTile.tsx

:::

## Connect dialog

Adds a new account or reconnects an existing one.

<AccountsDemo name="connect" />

`AccountsPanel` already includes this dialog. To use it on its own:

```tsx
<ConnectAccountDialog
  endpoint="/api/accounts"
  account={account} // Leave out to add a new account.
  onConnected={refresh}
  onClose={close}
/>
```

::: details Source of `ConnectAccountDialog`

<<< ../packages/accounts/components/ConnectAccountDialog.tsx

:::

## Disable dialog

Asks for a reason before it disables an account. The list then shows that
reason.

<AccountsDemo name="disable" />

```tsx
<DisableAccountDialog
  account={account}
  onDisable={reason => actions.disable(account.id, reason)}
  onClose={close}
/>
```

::: details Source of `DisableAccountDialog`

<<< ../packages/accounts/components/DisableAccountDialog.tsx

:::

## Rename dialog

<AccountsDemo name="rename" />

```tsx
<RenameAccountDialog
  account={account}
  onRename={name => actions.rename(account.id, name)}
  onClose={close}
/>
```

::: details Source of `RenameAccountDialog`

<<< ../packages/accounts/components/RenameAccountDialog.tsx

:::

## Pause dialog

Asks how long the pause lasts. Runs then leave the account alone until the
pause ends, or until someone resumes it from the menu of the row.

<AccountsDemo name="pause" />

```tsx
<PauseAccountDialog
  account={account}
  onPause={until => actions.pause(account.id, until)}
  onClose={close}
/>
```

::: details Source of `PauseAccountDialog`

<<< ../packages/accounts/components/PauseAccountDialog.tsx

:::

## Remove dialog

Asks for the name of the account before it deletes the account and its login.
When runs use the account, it says so, and that disabling the account first
removes it anyway.

<AccountsDemo name="remove" />

```tsx
<RemoveAccountDialog
  account={account}
  onRemove={confirm => actions.remove(account.id, confirm)}
  onClose={close}
/>
```

::: details Source of `RemoveAccountDialog`

<<< ../packages/accounts/components/RemoveAccountDialog.tsx

:::

## Status

Shows the status of an account. See
[what each status means](./accounts.md#status).

<AccountsDemo name="status" />

```tsx
<AccountStatusBadge status={account.status} />
```

::: details Source of `AccountStatusBadge`

<<< ../packages/accounts/components/AccountStatusBadge.tsx

:::

## Quota

The bar shows how much quota is left. The line shows how much would be left at
an even pace. If the bar ends before the line, the quota will run out before it
resets. `AccountRow` shows one meter for each window of `account.quotas`,
named after its length, and says which one keeps the account from serving
runs.

<AccountsDemo name="quota" />

```tsx
<QuotaMeter quota={account.quota} />
<QuotaMeter quota={window} name="Weekly" isBlocking={window.isBlocking} />
```

::: details Source of `QuotaMeter`

<<< ../packages/accounts/components/QuotaMeter.tsx

:::

## Change the look

Edit `accounts.css`, or set its variables in your own CSS:

```css
:root {
  --rc-accent: #7c3aed;
  --rc-radius: 6px;
}
```

The dialogs follow the `color-scheme` of your page. If your app switches themes
with a class, set `color-scheme` on that class too.

## Build your own

Use `useAccounts` and `useConnectAccount` to build your own UI:

```tsx
import { useAccounts } from '@runcell/accounts/react';

const { accounts, actions } = useAccounts({
  endpoint: '/api/accounts',
});
```
