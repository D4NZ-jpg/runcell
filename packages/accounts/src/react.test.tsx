// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsPanel } from '../components/AccountsPanel.js';
import { setup } from './testing.fixture.js';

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
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });

  afterEach(async () => {
    await settle(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  const text = () => container.textContent;

  /** Wait inside `act`, so React applies updates from the hooks. */
  const until = async (condition: () => boolean) => {
    for (let turn = 0; turn < 200 && !condition(); turn += 1) {
      await act(() => new Promise(resolve => setTimeout(resolve, 10)));
    }
    if (!condition()) throw new Error(`Timed out. The panel shows: ${text()}`);
  };

  const click = async (label: string) => {
    // A modal dialog blocks the page behind it.
    const scope = container.querySelector('dialog') ?? container;
    const button = [...scope.querySelectorAll('button')].find(
      element =>
        (element.getAttribute('aria-label') ?? element.textContent) === label,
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

  async function render(context = setup()) {
    const { GET, POST } = context.accounts.handler({ authorize: () => 'dan' });
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
      if (isOffline) return Promise.reject(new TypeError('offline'));
      const { signal: _, ...rest } = init;
      const request = new Request(new URL(url, 'https://app.test'), rest);
      return request.method === 'POST' ? POST(request) : GET(request);
    });
    await settle(() => {
      root.render(<AccountsPanel endpoint="/api/accounts" />);
    });
    return context;
  }

  it('adds an account with a device login', async () => {
    const { fake } = await render();
    await until(() => text().includes('No accounts yet.'));

    await click('Add account');
    await type('work');
    await click('Get code');
    await until(() => text().includes('CODE'));
    expect(container.querySelector('a')?.href).toBe(
      'https://provider.test/device',
    );

    fake.approve('a');
    await until(() => text().includes('work is connected.'));
    await until(() => text().includes('1 of 1 usable'));
    await click('Done');
    expect(container.querySelector('dialog')).toBeNull();
  });

  it('explains why a reconnect was refused', async () => {
    const context = setup();
    await context.add('a');
    await render(context);
    await until(() => text().includes('1 of 1 usable'));

    context.fake.approve('b');
    await click('Reconnect a');
    await click('Get code');
    await until(() => text().includes('belongs to a different account'));
  });

  it('disables an account with a reason and enables it again', async () => {
    const context = setup();
    await context.add('a');
    await render(context);
    await until(() => text().includes('1 of 1 usable'));

    await click('Disable a');
    await type('maintenance');
    await click('Disable');
    await until(() => text().includes('0 of 1 usable'));
    expect(text()).toContain('maintenance');
    expect(container.querySelector('dialog')).toBeNull();

    await click('Enable a');
    await until(() => text().includes('1 of 1 usable'));
  });

  it('offers to try again when nothing could be loaded', async () => {
    isOffline = true;
    await render();
    await until(() => text().includes('could not be loaded'));
    isOffline = false;
    await click('Try again');
    await until(() => text().includes('No accounts yet.'));
  });

  it('keeps the dialog open when disabling fails', async () => {
    const context = setup();
    await context.add('a');
    await render(context);
    await until(() => text().includes('1 of 1 usable'));

    await click('Disable a');
    await type('maintenance');
    isOffline = true;
    await click('Disable');
    await until(() => text().includes('The change was not confirmed.'));
    expect(text()).toContain('This data may be old.');
  });
});
