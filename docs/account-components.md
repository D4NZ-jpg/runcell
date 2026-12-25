# Account components

These React components manage the accounts of
[`@runcell/accounts`](./accounts.md). You copy them into your project, so the
code is yours to change. They use plain HTML elements and one CSS file, and
need no UI library.

Everything on this page runs on sample data. Nothing leaves your browser.

## Copy them

```bash
cp -r node_modules/@runcell/accounts/components src/components/accounts
```

They need React 18 or later, and the [route for the admin API](./accounts.md#set-it-up).

## Accounts panel

The whole page: a summary, the list, and the dialogs. Turn an account off and
on, or reconnect the one that lost its login.

<AccountsDemo name="panel" />

In this demo, **Open login page** approves the code. It opens no other page.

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

A small overview with one bar for each enabled account, and a link to your
accounts page.

<AccountsDemo name="tile" />

```tsx
import { AccountsTile } from '@/components/accounts/AccountsTile';

<AccountsTile endpoint="/api/accounts" href="/admin/accounts" />;
```

::: details Source of `AccountsTile`

<<< ../packages/accounts/components/AccountsTile.tsx

:::

## Connect dialog

Adds an account or reconnects one. Choose a result, open the dialog, get a
code, and click **Open login page**.

<AccountsDemo name="connect" />

`AccountsPanel` includes this dialog. To open it from somewhere else:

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

Asks for a reason, which your team then sees in the list.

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

## Status

Each status has its own shape, so color is never the only signal. See
[what each status means](./accounts.md#status).

<AccountsDemo name="status" />

```tsx
<AccountStatusBadge status={account.status} />
```

::: details Source of `AccountStatusBadge`

<<< ../packages/accounts/components/AccountStatusBadge.tsx

:::

## Quota

The bar shows the quota that is left. The mark shows what would be left if the
quota was used evenly until the reset. A bar that ends before the mark is used
up faster than that.

<AccountsDemo name="quota" />

```tsx
<QuotaMeter quota={account.quota} />
```

::: details Source of `QuotaMeter`

<<< ../packages/accounts/components/QuotaMeter.tsx

:::

## Change the look

Set the variables of `accounts.css` in a stylesheet that loads after it, or edit
the file:

```css
.rc-accounts,
.rc-tile,
.rc-dialog {
  --rc-accent: light-dark(#7c3aed, #a78bfa);
  --rc-on-accent: light-dark(#fff, #1e1033);
  --rc-radius: 6px;
}
```

Dark colors follow the `color-scheme` of your page. If your app switches themes
with a class, set `color-scheme` there too.

## Build your own

`useAccounts` and `useConnectAccount` have the data and the actions without any
markup. The components on this page use the same hooks:

```tsx
import { useAccounts } from '@runcell/accounts/react';

const { accounts, actions } = useAccounts({ endpoint: '/api/accounts' });
```
