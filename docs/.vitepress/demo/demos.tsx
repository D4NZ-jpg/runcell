import type { AccountStatus } from '@runcell/accounts/react';
import { useMemo, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { AccountsPanel } from '../../../packages/accounts/components/AccountsPanel';
import { AccountStatusBadge } from '../../../packages/accounts/components/AccountStatusBadge';
import { AccountsTile } from '../../../packages/accounts/components/AccountsTile';
import { ConnectAccountDialog } from '../../../packages/accounts/components/ConnectAccountDialog';
import { DisableAccountDialog } from '../../../packages/accounts/components/DisableAccountDialog';
import { QuotaMeter } from '../../../packages/accounts/components/QuotaMeter';
import componentStyles from '../../../packages/accounts/components/accounts.css?inline';
import demoStyles from './demos.css?inline';
import { MockApi, quota, sampleAccounts, type Outcome } from './mock-api';

/*
 * The components run unchanged, so they call `fetch`. Requests to the
 * endpoint of a demo go to its mock, and all others go to the network.
 */
const apis = new Map<string, MockApi>();
const networkFetch = window.fetch.bind(window);
window.fetch = (input, init) =>
  (typeof input === 'string' ? apis.get(input)?.handle(init) : undefined) ??
  networkFetch(input, init);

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
    <label className="demo-choice">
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

const PANEL_STATES = {
  accounts: 'With accounts',
  empty: 'Without accounts',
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
      <Choice
        label="State"
        options={PANEL_STATES}
        value={state}
        onChange={setState}
      />
      <AccountsPanel key={endpoint} endpoint={endpoint} />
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
      <div className="demo-tile">
        <AccountsTile endpoint={endpoint} href="#" />
      </div>
    </LoginPage>
  );
}

const OUTCOMES: Record<Outcome, string> = {
  connected: 'The login works',
  different_account: 'Signed in with another account',
  already_added: 'The account is in the list already',
  expired: 'The code expires',
  unknown: 'Something else goes wrong',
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
      <Choice
        label="Result"
        options={OUTCOMES}
        value={outcome}
        onChange={setOutcome}
      />
      <div className="rc-accounts demo-buttons">
        <button
          type="button"
          className="rc-button"
          data-primary
          onClick={() => {
            setDialog('reconnect');
          }}
        >
          Reconnect an account
        </button>
        <button
          type="button"
          className="rc-button"
          onClick={() => {
            setDialog('add');
          }}
        >
          Add an account
        </button>
      </div>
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

function DisableDemo() {
  const [isOpen, setIsOpen] = useState(false);
  const [account] = sampleAccounts();
  return (
    <div className="rc-accounts demo-buttons">
      <button
        type="button"
        className="rc-button"
        onClick={() => {
          setIsOpen(true);
        }}
      >
        Disable an account
      </button>
      {isOpen && account && (
        <DisableAccountDialog
          account={account}
          onDisable={() => new Promise(resolve => setTimeout(resolve, 500))}
          onClose={() => {
            setIsOpen(false);
          }}
        />
      )}
    </div>
  );
}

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
    <div className="rc-accounts demo-wrap">
      {STATUSES.map(status => (
        <AccountStatusBadge key={status} status={status} />
      ))}
    </div>
  );
}

function QuotaDemo() {
  return (
    <div className="rc-accounts demo-stack">
      <QuotaMeter quota={quota(69, 119)} />
      <QuotaMeter quota={quota(54, 64)} note="Resumes in 2 minutes" />
      <QuotaMeter quota={quota(22, 67)} />
      <QuotaMeter quota={quota(0, 45)} />
    </div>
  );
}

const DEMOS = {
  panel: PanelDemo,
  tile: TileDemo,
  connect: ConnectDemo,
  disable: DisableDemo,
  status: StatusDemo,
  quota: QuotaDemo,
};

export type DemoName = keyof typeof DEMOS;

/** Render a demo where the styles of the site cannot reach it. */
export function mountDemo(host: HTMLElement, name: DemoName): () => void {
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  const Demo = DEMOS[name];
  const root = createRoot(shadow);
  root.render(
    <>
      <style>{componentStyles + demoStyles}</style>
      <Demo />
    </>,
  );
  return () => {
    root.unmount();
  };
}
