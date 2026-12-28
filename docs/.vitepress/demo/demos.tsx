import type { Account, AccountStatus } from '@runcell/accounts/react';
import { useMemo, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { AccountsPanel } from '../../../packages/accounts/components/AccountsPanel';
import { AccountStatusBadge } from '../../../packages/accounts/components/AccountStatusBadge';
import { AccountsTile } from '../../../packages/accounts/components/AccountsTile';
import { ConnectAccountDialog } from '../../../packages/accounts/components/ConnectAccountDialog';
import { DisableAccountDialog } from '../../../packages/accounts/components/DisableAccountDialog';
import { PauseAccountDialog } from '../../../packages/accounts/components/PauseAccountDialog';
import { QuotaMeter } from '../../../packages/accounts/components/QuotaMeter';
import { RemoveAccountDialog } from '../../../packages/accounts/components/RemoveAccountDialog';
import { RenameAccountDialog } from '../../../packages/accounts/components/RenameAccountDialog';
import componentStyles from '../../../packages/accounts/components/accounts.css?inline';
import demoStyles from './demos.css?inline';
import {
  MockApi,
  quota,
  sampleAccounts,
  shortQuota,
  type Outcome,
} from './mock-api';

/*
 * The components run unchanged, so they call `fetch`. Requests to the
 * endpoint of a demo go to its mock, and all others go to the network.
 */
const apis = new Map<string, MockApi>();
const networkFetch = window.fetch.bind(window);
window.fetch = (input, init) =>
  (typeof input === 'string'
    ? apis.get(input.split('?')[0] ?? input)?.handle(input, init)
    : undefined) ?? networkFetch(input, init);

function useMockApi(create: () => MockApi, key: string) {
  return useMemo(() => {
    const endpoint = `demo:${crypto.randomUUID()}`;
    const api = create();
    apis.set(endpoint, api);
    return { api, endpoint };
  }, [key]);
}

/** A click on the login page link approves the login. */
function LoginPage({ api, children }: { api: MockApi; children: ReactNode }) {
  return (
    <div
      onClickCapture={event => {
        const link = (event.target as Element).closest('a');
        if (!link) return;
        event.preventDefault();
        if (link.target === '_blank') api.approve();
      }}
    >
      {children}
    </div>
  );
}

function Choice<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Record<T, string>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <label>
      {label}
      <select
        value={value}
        onChange={event => {
          onChange(event.target.value as T);
        }}
      >
        {Object.entries<string>(options).map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Controls of the demo, apart from the component below them. */
function Demo({ bar, children }: { bar?: ReactNode; children: ReactNode }) {
  return (
    <>
      {bar && <div className="demo-bar">{bar}</div>}
      <div className="demo-body">{children}</div>
    </>
  );
}

const PANEL_STATES = {
  accounts: 'With accounts',
  empty: 'No accounts',
  error: 'API not available',
};

function PanelDemo() {
  const [state, setState] = useState<keyof typeof PANEL_STATES>('accounts');
  const { api, endpoint } = useMockApi(() => {
    const mock = new MockApi(state === 'empty' ? [] : sampleAccounts());
    mock.isOffline = state === 'error';
    return mock;
  }, state);
  return (
    <LoginPage api={api}>
      <Demo
        bar={
          <Choice
            label="State"
            options={PANEL_STATES}
            value={state}
            onChange={setState}
          />
        }
      >
        <AccountsPanel key={endpoint} endpoint={endpoint} />
      </Demo>
    </LoginPage>
  );
}

function TileDemo() {
  const { api, endpoint } = useMockApi(
    () => new MockApi(sampleAccounts()),
    'tile',
  );
  return (
    <LoginPage api={api}>
      <Demo>
        <div className="demo-tile">
          <AccountsTile endpoint={endpoint} href="#" />
        </div>
      </Demo>
    </LoginPage>
  );
}

const OUTCOMES: Record<Outcome, string> = {
  connected: 'Login works',
  different_account: 'Different account',
  already_added: 'Already added',
  expired: 'Code expires',
  unknown: 'Other error',
};

function ConnectDemo() {
  const { api, endpoint } = useMockApi(
    () => new MockApi(sampleAccounts()),
    'connect',
  );
  const [outcome, setOutcome] = useState<Outcome>('connected');
  const [dialog, setDialog] = useState<'add' | 'reconnect'>();
  api.outcome = outcome;
  const lost = sampleAccounts().find(it => it.status === 'login_lost');
  return (
    <LoginPage api={api}>
      <Demo
        bar={
          <Choice
            label="Login result"
            options={OUTCOMES}
            value={outcome}
            onChange={setOutcome}
          />
        }
      >
        <div className="demo-buttons">
          <button
            type="button"
            className="rc-button"
            onClick={() => {
              setDialog('reconnect');
            }}
          >
            Reconnect account
          </button>
          <button
            type="button"
            className="rc-button"
            onClick={() => {
              setDialog('add');
            }}
          >
            Add account
          </button>
        </div>
      </Demo>
      {dialog && (
        <ConnectAccountDialog
          endpoint={endpoint}
          account={dialog === 'reconnect' ? lost : undefined}
          onConnected={() => undefined}
          onClose={() => {
            setDialog(undefined);
          }}
        />
      )}
    </LoginPage>
  );
}

/** A button that opens one of the dialogs on the first sample account. */
function DialogDemo({
  label,
  dialog,
}: {
  label: string;
  dialog: (account: Account, close: () => void) => ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [account] = sampleAccounts();
  return (
    <div className="demo-buttons">
      <button
        type="button"
        className="rc-button"
        onClick={() => {
          setIsOpen(true);
        }}
      >
        {label}
      </button>
      {isOpen &&
        account &&
        dialog(account, () => {
          setIsOpen(false);
        })}
    </div>
  );
}

/** What the demo dialogs do instead of a request. */
const later = () => new Promise<void>(resolve => setTimeout(resolve, 500));

const STATUSES: AccountStatus[] = [
  'ready',
  'paused',
  'exhausted',
  'login_lost',
  'unreadable',
  'disabled',
];

function StatusDemo() {
  return (
    <div className="demo-wrap">
      {STATUSES.map(status => (
        <AccountStatusBadge key={status} status={status} />
      ))}
    </div>
  );
}

function QuotaDemo() {
  return (
    <div className="demo-stack">
      <QuotaMeter quota={quota(69, 119)} />
      <QuotaMeter quota={quota(54, 64)} note="Resumes in 2 minutes" />
      <QuotaMeter quota={quota(22, 67)} name="Weekly" />
      <QuotaMeter quota={shortQuota(0, 2)} name="5 hours" isBlocking />
    </div>
  );
}

const DEMOS = {
  panel: PanelDemo,
  tile: TileDemo,
  connect: ConnectDemo,
  disable: () => (
    <Demo>
      <DialogDemo
        label="Disable account"
        dialog={(account, close) => (
          <DisableAccountDialog
            account={account}
            onDisable={later}
            onClose={close}
          />
        )}
      />
    </Demo>
  ),
  rename: () => (
    <Demo>
      <DialogDemo
        label="Rename account"
        dialog={(account, close) => (
          <RenameAccountDialog
            account={account}
            onRename={later}
            onClose={close}
          />
        )}
      />
    </Demo>
  ),
  pause: () => (
    <Demo>
      <DialogDemo
        label="Pause account"
        dialog={(account, close) => (
          <PauseAccountDialog
            account={account}
            onPause={later}
            onClose={close}
          />
        )}
      />
    </Demo>
  ),
  remove: () => (
    <Demo>
      <DialogDemo
        label="Remove account"
        dialog={(account, close) => (
          <RemoveAccountDialog
            account={account}
            onRemove={later}
            onClose={close}
          />
        )}
      />
    </Demo>
  ),
  status: () => (
    <Demo>
      <StatusDemo />
    </Demo>
  ),
  quota: () => (
    <Demo>
      <QuotaDemo />
    </Demo>
  ),
};

export type DemoName = keyof typeof DEMOS;

/** Render a demo where the styles of the site cannot reach it. */
export function mountDemo(host: HTMLElement, name: DemoName): () => void {
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  const Content = DEMOS[name];
  const root = createRoot(shadow);
  root.render(
    <>
      <style>{componentStyles + demoStyles}</style>
      <Content />
    </>,
  );
  return () => {
    root.unmount();
  };
}
