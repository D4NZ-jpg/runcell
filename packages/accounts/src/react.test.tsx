// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountRow } from '../components/AccountRow.js';
import { AccountsPanel } from '../components/AccountsPanel.js';
import { AccountsTile } from '../components/AccountsTile.js';
import { ConnectAccountDialog } from '../components/ConnectAccountDialog.js';
import { CopyableCode } from '../components/CopyableCode.js';
import { formatDate } from '../components/format.js';
import type {
  Account,
  AccountsAction,
  DeviceLogin,
  LoginProgress,
} from './protocol.js';
import { useAccounts, useConnectAccount } from './react.js';
import { setup } from './testing.fixture.js';

type Context = ReturnType<typeof setup>;

/** The names of the accounts, with polling off. */
function Names({ endpoint }: { endpoint: string }) {
  const { accounts, actions } = useAccounts({ endpoint, refreshIntervalMs: 0 });
  return (
    <>
      <span>{accounts.map(({ name }) => name).join(',')}</span>
      <button
        type="button"
        onClick={() => {
          for (const { id } of accounts) void actions.enable(id);
        }}
      >
        Enable
      </button>
    </>
  );
}

/** The own limits of the accounts, as JSON, with polling off. */
function OwnLimits({ endpoint }: { endpoint: string }) {
  const { accounts } = useAccounts({ endpoint, refreshIntervalMs: 0 });
  return <span>{JSON.stringify(accounts.map(({ limits }) => limits))}</span>;
}

let started: Promise<unknown> | undefined;

/** A button that starts a login and shows the step. */
function Connect({ onConnected }: { onConnected: (account: Account) => void }) {
  const { start, state } = useConnectAccount({
    endpoint: '/api/accounts',
    onConnected,
  });
  return (
    <button
      type="button"
      onClick={() => {
        started = start({}).catch((error: unknown) => error);
      }}
    >
      {state.step}
    </button>
  );
}

/** Run an update and let React finish the work it causes. */
const settle = (update: () => void) =>
  act(() => {
    update();
    return Promise.resolve();
  });

/** The copyable components and the hooks, on the real handler. */
describe('AccountsPanel', () => {
  let root: Root;
  let container: HTMLElement;
  let isOffline: boolean;
  /** Answers a `POST`, with the handler's response on hand. */
  let onAction: (
    action: AccountsAction['action'],
    respond: () => Promise<Response>,
  ) => Promise<Response>;
  /** Answers a `GET`, with the handler's response on hand. */
  let onSnapshot: (respond: () => Promise<Response>) => Promise<Response>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // jsdom does not implement modal dialogs.
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    isOffline = false;
    onAction = (_, respond) => respond();
    onSnapshot = respond => respond();
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });

  afterEach(async () => {
    await settle(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const text = () => container.textContent;

  /** Wait inside `act`, so React applies updates from the hooks. */
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!condition() && Date.now() < deadline) {
      await act(() => new Promise(resolve => setTimeout(resolve, 10)));
    }
    if (!condition()) throw new Error(`Timed out. The panel shows: ${text()}`);
  };

  const click = async (label: string) => {
    // A modal dialog blocks the page behind it.
    const scope = container.querySelector('dialog') ?? container;
    const button = [
      ...scope.querySelectorAll<HTMLElement>('button, summary'),
    ].find(
      element =>
        (element.getAttribute('aria-label') ?? element.textContent.trim()) ===
        label,
    );
    if (!button) throw new Error(`No button "${label}" in: ${text()}`);
    await settle(() => {
      button.click();
    });
  };

  const type = async (value: string) => {
    const input = container.querySelector('input');
    if (!input) throw new Error('No input');
    await settle(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  async function render(
    context = setup(),
    element = <AccountsPanel endpoint="/api/accounts" />,
    endpoints: Record<string, Context> = { '/api/accounts': context },
  ) {
    const handlers = Object.fromEntries(
      Object.entries(endpoints).map(([path, { accounts }]) => [
        path,
        accounts.handler({ authorize: () => 'dan' }),
      ]),
    );
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (isOffline) throw new TypeError('offline');
      const { signal: _, ...rest } = init;
      const request = new Request(new URL(url, 'https://app.test'), rest);
      const handler = handlers[new URL(request.url).pathname];
      if (!handler) throw new Error(`No handler for ${url}`);
      if (request.method !== 'POST') {
        return onSnapshot(() => handler.GET(request));
      }
      const { action } = (await request.clone().json()) as AccountsAction;
      return onAction(action, () => handler.POST(request));
    });
    await settle(() => {
      root.render(element);
    });
    return context;
  }

  it('adds an account with a device login', async () => {
    const { fake } = await render();
    await until(() => text().includes('No accounts yet'));

    await click('Add account');
    await type('work');
    await click('Get code');
    await until(() => text().includes('CODE'));
    expect(container.querySelector('a')?.href).toBe(
      'https://provider.test/device',
    );

    fake.approve('a');
    await until(() => text().includes('work is connected'));
    await until(() => text().includes('1 of 1 enabled accounts ready'));
    await click('Done');
    expect(container.querySelector('dialog')).toBeNull();
  });

  it('explains why a reconnect was refused', async () => {
    const context = setup();
    await context.add('a');
    context.fake.revoke('a');
    await context.accounts.check();
    await render(context);
    await until(() => text().includes('Login lost'));

    context.fake.approve('b');
    await click('Reconnect a');
    await click('Get code');
    await until(() => text().includes('That is a different account'));
  });

  it('disables an account with a reason and enables it again', async () => {
    const context = setup();
    await context.add('a');
    await render(context);
    await until(() => text().includes('1 of 1 enabled accounts ready'));

    await click('Use a');
    await type('maintenance');
    await click('Disable');
    await until(() => text().includes('No account is ready'));
    expect(text()).toContain('maintenance');
    expect(container.querySelector('dialog')).toBeNull();

    await click('Use a');
    await until(() => text().includes('1 of 1 enabled accounts ready'));
  });

  it('renames an account from its menu', async () => {
    const context = setup();
    await context.add('a');
    await render(context);
    await until(() => text().includes('1 of 1 enabled accounts ready'));

    await click('More actions for a');
    await click('Rename…');
    await type('prod-1');
    await click('Rename');
    await until(() => text().includes('prod-1'));
    expect(container.querySelector('dialog')).toBeNull();
    expect(context.events.at(-1)).toMatchObject({
      type: 'account.renamed',
      actor: 'dan',
      previousName: 'a',
    });
  });

  it('pauses an account for a chosen time, and resumes it', async () => {
    const context = setup();
    await context.add('a');
    await render(context);
    await until(() => text().includes('1 of 1 enabled accounts ready'));

    await click('More actions for a');
    await click('Pause…');
    const select = container.querySelector('select');
    if (!select) throw new Error('No select');
    await settle(() => {
      select.value = '2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Pause');
    await until(() => text().includes('Paused'));
    expect(text()).toContain('Resumes in 24 hours');
    expect(context.events.at(-2)).toMatchObject({ type: 'account.paused' });

    await click('More actions for a');
    await click('Resume');
    await until(() => text().includes('1 of 1 enabled accounts ready'));
  });

  it('offers to resume a paused account while it is out of quota', async () => {
    const context = setup();
    const { id } = await context.add('a');
    const pauseEnd = new Date(Date.now() + 7 * 24 * 3_600_000);
    await context.accounts.pause(id, { actor: 'dan', until: pauseEnd });
    context.fake.quota.set('a', {
      usedPercent: 100,
      resetsAt: new Date(Date.now() + 2 * 3_600_000),
    });
    await context.accounts.check();
    await render(context);
    await until(() => text().includes('Out of quota'));
    expect(text()).toContain(
      `Paused until ${formatDate(pauseEnd.toISOString())}`,
    );

    await click('More actions for a');
    await click('Resume');
    await until(() => !text().includes('Paused until'));
    expect(context.events.at(-1)).toMatchObject({ type: 'account.resumed' });
  });

  it('renders an account as an earlier server describes it', async () => {
    const account: Account = {
      id: '1',
      name: 'old',
      provider: 'fake',
      status: 'ready',
      plan: null,
      externalId: null,
      quota: null,
      quotas: [],
      statusSince: null,
      statusUntil: null,
      disabledReason: null,
      lastCheckedAt: null,
    };
    await render(
      setup(),
      <ul>
        <AccountRow
          account={account}
          isBusy={false}
          onDisable={() => undefined}
          onEnable={() => undefined}
          onReconnect={() => undefined}
        />
      </ul>,
    );
    expect(text()).toContain('old');
    expect(container.querySelector('details')).toBeNull();
  });

  it('removes an account once its name is typed', async () => {
    const context = setup();
    await context.add('a');
    await render(context);
    await until(() => text().includes('1 of 1 enabled accounts ready'));

    await click('More actions for a');
    await click('Remove…');
    await type('b');
    const remove = () =>
      [...container.querySelectorAll('dialog button')].find(
        button => button.textContent === 'Remove',
      ) as HTMLButtonElement;
    expect(remove().disabled).toBe(true);
    await type('a');
    expect(remove().disabled).toBe(false);
    await click('Remove');
    await until(() => text().includes('No accounts yet'));
    expect(context.events.at(-2)).toMatchObject({ type: 'account.removed' });
  });

  it('explains that runs block the removal', async () => {
    const context = setup();
    await context.add('a');
    const source = context.accounts.credentials();
    if (typeof source === 'string' || source.type !== 'pool') throw new Error();
    await source.pool.acquire({ provider: 'fake', runId: 'r', triedKeys: [] });
    await render(context);
    await until(() => text().includes('1 of 1 enabled accounts ready'));

    await click('More actions for a');
    await click('Remove…');
    await type('a');
    await click('Remove');
    await until(() => text().includes('Runs use this account.'));
    expect(text()).toContain('a');
  });

  it('checks an account on request and shows why a check failed', async () => {
    const context = setup();
    await context.add('a');
    context.fake.provider.readQuota = () =>
      Promise.reject(new TypeError('fetch failed'));
    await render(context);
    await until(() => text().includes('1 of 1 enabled accounts ready'));
    expect(text()).not.toContain('Check failed');

    await click('More actions for a');
    await click('Refresh');
    await until(() => text().includes('Check failed'));
    expect(text()).toContain('provider not reachable');
    expect(text()).not.toContain('fetch failed');

    context.fake.quota.set('a', { usedPercent: 40, resetsAt: null });
    context.fake.provider.readQuota = () =>
      Promise.resolve(context.fake.quota.get('a'));
    await click('More actions for a');
    await click('Refresh');
    await until(() => text().includes('60% left'));
    expect(text()).not.toContain('Check failed');
  });

  it('offers to try again when nothing could be loaded', async () => {
    isOffline = true;
    await render();
    await until(() => text().includes('could not be loaded'));
    isOffline = false;
    await click('Try again');
    await until(() => text().includes('No accounts yet'));
  });

  it('keeps the dialog open when disabling fails', async () => {
    const context = setup();
    await context.add('a');
    await render(context);
    await until(() => text().includes('1 of 1 enabled accounts ready'));

    await click('Use a');
    await type('maintenance');
    isOffline = true;
    await click('Disable');
    await until(() => text().includes('The change was not confirmed.'));
    expect(text()).toContain('This data may be old.');
  });

  it('leaves a new dialog open when a cancelled disable finishes', async () => {
    const context = setup();
    await context.add('a');
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => (release = resolve));
    onAction = async (action, respond) => {
      if (action === 'disable') await gate;
      return respond();
    };
    await render(context);
    await until(() => text().includes('1 of 1 enabled accounts ready'));

    await click('Use a');
    await type('maintenance');
    await click('Disable');
    await click('Cancel');
    context.fake.answerPoll({ status: 'pending' });
    await click('Add account');
    await click('Get code');
    await until(() => text().includes('CODE'));

    release();
    await until(() => text().includes('No account is ready'));
    await act(() => new Promise(resolve => setTimeout(resolve, 20)));
    expect(text()).toContain('CODE');
    context.fake.approve('b');
    await until(() => text().includes('b@example.com is connected'));
  });

  it('warns when enabling fails, until it works', async () => {
    const context = setup();
    const { id } = await context.add('a');
    await context.accounts.disable(id, { actor: 'dan', reason: 'test' });
    await render(context);
    await until(() => text().includes('No account is ready'));

    isOffline = true;
    await click('Use a');
    await until(() => text().includes('The change was not confirmed.'));
    expect(text()).toContain('No account is ready');

    isOffline = false;
    await click('Use a');
    await until(() => text().includes('1 of 1 enabled accounts ready'));
    expect(text()).not.toContain('The change was not confirmed.');
  });

  it('drops the warning once the account shows as enabled', async () => {
    const context = setup();
    const { id } = await context.add('a');
    await context.accounts.disable(id, { actor: 'dan', reason: 'test' });
    onAction = async (action, respond) => {
      const response = await respond();
      // The server made the change, but the answer was lost.
      if (action === 'enable') throw new TypeError('lost');
      return response;
    };
    // The automatic refresh, on demand.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await render(context);
    await until(() => text().includes('No account is ready'));

    await click('Use a');
    await until(() => text().includes('1 of 1 enabled accounts ready'));
    expect(text()).not.toContain('The change was not confirmed.');

    // Someone else disables it later. That is not the failed change.
    await context.accounts.disable(id, { actor: 'maria', reason: 'later' });
    await settle(() => {
      vi.advanceTimersToNextTimer();
    });
    await until(() => text().includes('No account is ready'));
    expect(text()).not.toContain('The change was not confirmed.');
  });

  it('copies the code, and keeps it selectable without a clipboard', async () => {
    await render(setup(), <CopyableCode code="ABCD" />);
    await click('Copy');
    expect(text()).toBe('ABCDCopy');

    const written: string[] = [];
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: (code: string) => {
          written.push(code);
          return Promise.resolve();
        },
      },
    });
    await click('Copy');
    expect(written).toEqual(['ABCD']);
    expect(text()).toBe('ABCDCopied');
  });

  it('shows quota left, and a mark for even use', async () => {
    const context = setup();
    await context.add('a');
    const hour = 3_600_000;
    context.fake.quota.set('a', {
      usedPercent: 78,
      startsAt: new Date(Date.now() - 60 * hour),
      resetsAt: new Date(Date.now() + 40 * hour),
    });
    await context.accounts.check();
    await render(context);
    await until(() => text().includes('22% left'));
    expect(
      container.querySelector('[role=meter]')?.getAttribute('aria-valuenow'),
    ).toBe('22');
    expect(
      container.querySelector('[role=meter] .rc-pace')?.getAttribute('title'),
    ).toBe('Even pace: 40% would be left now');
  });

  it('shows the quota of a server on 0.1.0 as one window, blocking without a reset', async () => {
    const context = setup();
    await context.add('a');
    context.fake.quota.set('a', { usedPercent: 100, resetsAt: null });
    await context.accounts.check();
    // Such a server answers every GET with the accounts.
    onSnapshot = async () => {
      const snapshot = await context.accounts.list();
      return Response.json({
        ...snapshot,
        accounts: snapshot.accounts.map(
          ({ quotas: _, limits: __, ...account }) => account,
        ),
      });
    };
    await render(context);
    await until(() => text().includes('0% left'));

    const meters = [...container.querySelectorAll('[role=meter]')];
    expect(meters.map(meter => meter.getAttribute('aria-label'))).toEqual([
      'Quota left',
    ]);
    expect(text()).toContain('Blocks runs, reset unknown');

    await settle(() => {
      root.render(<OwnLimits endpoint="/api/accounts" />);
    });
    await until(() => text().startsWith('['));
    expect(text()).toBe('[{"maxConcurrent":null,"requestsPerMinute":null}]');
  });

  it('shows a meter for each window, and which one blocks', async () => {
    const context = setup();
    await context.add('a');
    const hour = 3_600_000;
    const shortReset = new Date(Date.now() + 2 * hour);
    context.fake.quota.set('a', {
      usedPercent: 100,
      resetsAt: shortReset,
      windows: [
        {
          windowSeconds: 7 * 24 * 3600,
          usedPercent: 31,
          resetsAt: new Date(Date.now() + 100 * hour),
        },
        { windowSeconds: 5 * 3600, usedPercent: 100, resetsAt: shortReset },
      ],
    });
    await context.accounts.check();
    await render(context);
    await until(() => text().includes('Weekly'));

    const meters = [...container.querySelectorAll('[role=meter]')];
    expect(
      meters.map(meter => [
        meter.getAttribute('aria-label'),
        meter.getAttribute('aria-valuenow'),
      ]),
    ).toEqual([
      ['5 hours quota left', '0'],
      ['Weekly quota left', '69'],
    ]);
    expect(text()).toContain(
      `Blocks runs until ${formatDate(shortReset.toISOString())}`,
    );
  });

  it('shows the requests of an account only when limits are set', async () => {
    const unlimited = setup();
    await unlimited.add('b');
    await render(unlimited);
    await until(() => text().includes('1 of 1 enabled accounts ready'));
    expect(text()).not.toContain('active');

    const context = setup({ limits: { maxConcurrent: 2 } });
    await context.add('a');
    const source = context.accounts.credentials();
    if (typeof source === 'string' || source.type !== 'pool') throw new Error();
    const lease = await source.pool.acquire({
      provider: 'fake',
      runId: 'run',
      triedKeys: [],
    });
    await lease.concurrency?.limiter.acquire({
      workload: undefined,
      runId: 'run',
      rootRunId: 'run',
      parentRunId: undefined,
      requestId: 'request',
      metadata: {},
      timeoutMs: undefined,
      signal: new AbortController().signal,
    });
    await render(context, <AccountsPanel endpoint="/api/limited" />, {
      '/api/limited': context,
    });
    await until(() => text().includes('1 of 2 active'));
    expect(text()).toContain('0 queued');
    expect(text()).toContain('1 per minute');
  });

  it('waits for the approval when the browser clock is ahead', async () => {
    onAction = async (action, respond) => {
      const response = await respond();
      if (action !== 'start_login') return response;
      const login = (await response.json()) as DeviceLogin;
      // By the server's clock, the code is still fresh.
      return Response.json({
        ...login,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
    };
    const { fake } = await render();
    await until(() => text().includes('No accounts yet'));
    await click('Add account');
    await click('Get code');
    await until(() => text().includes('CODE'));

    fake.approve('a');
    await until(() => /is connected|expired/.test(text()));
    expect(text()).toContain('is connected');
  });

  it('keeps the accounts of the new endpoint after an action on the old one', async () => {
    const a = setup();
    await a.add('a');
    const b = setup();
    await b.add('b');
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => (release = resolve));
    onAction = async (action, respond) => {
      if (action === 'enable') await gate;
      return respond();
    };
    const names = () => container.querySelector('span')?.textContent;
    await render(a, <Names endpoint="/api/a" />, { '/api/a': a, '/api/b': b });
    await until(() => names() === 'a');
    await click('Enable');

    await settle(() => {
      root.render(<Names endpoint="/api/b" />);
    });
    await until(() => names() === 'b');
    release();
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));
    expect(names()).toBe('b');
  });

  it('hands on the quotas of an account that a server on 0.1.0 connected', async () => {
    const context = setup();
    context.fake.approve('a');
    onAction = async (action, respond) => {
      const response = await respond();
      if (action !== 'poll_login') return response;
      const progress = (await response.json()) as LoginProgress;
      if (progress.status !== 'connected') return Response.json(progress);
      const { quotas: _, limits: __, ...account } = progress.account;
      return Response.json({ ...progress, account });
    };
    const connected: Account[] = [];
    await render(
      context,
      <Connect onConnected={account => connected.push(account)} />,
    );
    await click('idle');
    await until(() => connected.length > 0);

    expect(connected[0]?.quotas).toBeInstanceOf(Array);
    expect(connected[0]?.limits).toEqual({
      maxConcurrent: null,
      requestsPerMinute: null,
    });
  });

  it('stays connected when onConnected throws', async () => {
    const context = setup();
    context.fake.approve('a');
    await render(
      context,
      <Connect
        onConnected={() => {
          throw new Error('listener failed');
        }}
      />,
    );
    await click('idle');
    await until(() => /connected|failed/.test(text()));

    expect(text()).toBe('connected');
    await expect(started).resolves.toMatchObject({
      message: 'listener failed',
    });
  });

  it('reports a failing onConnected as the page’s error', async () => {
    const reported: unknown[] = [];
    vi.stubGlobal('reportError', (error: unknown) => reported.push(error));
    const context = setup();
    context.fake.approve('a');
    await render(
      context,
      <ConnectAccountDialog
        endpoint="/api/accounts"
        onConnected={() => {
          throw new Error('listener failed');
        }}
        onClose={() => undefined}
      />,
    );
    await click('Get code');
    await until(() => /is connected|did not finish/.test(text()));

    expect(text()).toContain('a@example.com is connected');
    expect(reported).toMatchObject([{ message: 'listener failed' }]);
  });

  it('sums up the accounts in a tile', async () => {
    const context = setup();
    await context.add('a');
    await context.add('b');
    context.fake.revoke('a');
    await context.accounts.check();
    await render(
      context,
      <AccountsTile endpoint="/api/accounts" href="/admin/accounts" />,
    );
    await until(() => text().includes('1 of 2 enabled accounts ready'));
    expect(text()).toContain('1 login lost');
    expect(container.querySelector('a')?.getAttribute('href')).toBe(
      '/admin/accounts',
    );
  });
});
