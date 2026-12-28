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
    ? apis.get(input.split('?')[0] ?? input)?.handle(init)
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

function DisableDemo() {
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
        Disable account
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
      <DisableDemo />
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
