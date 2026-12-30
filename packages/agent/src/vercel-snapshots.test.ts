/**
 * What is left in a Vercel account after a sandbox is destroyed, through the
 * real `@ai-sdk/sandbox-vercel` and `@vercel/sandbox`. Only the Vercel HTTP API
 * is a fake.
 */
import { Sandbox as NativeSandbox } from '@vercel/sandbox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandbox } from './sandbox-handle.js';
import { createSandboxProvider } from './sandbox.js';
import {
  createFakeVercelApi,
  type FakeVercelApi,
} from './vercel-api.fixture.js';

const DELETE = 'DELETE /v2/sandboxes/*';
const STOP = 'POST /v2/sandboxes/sessions/*/stop';
const LIST = 'GET /v2/sandboxes/snapshots';

let api: FakeVercelApi;

beforeEach(() => {
  api = createFakeVercelApi();
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('@ai-sdk/sandbox-vercel');
});

const create = (settings: object = {}) =>
  createSandbox({ ...api.option, ...settings });

/** The calls that `action` makes. */
async function callsOf(action: () => Promise<unknown>): Promise<string[]> {
  api.calls.length = 0;
  await action();
  return [...api.calls];
}

/** Let the 30 minutes pass that the adapter gives a session by default. */
function reachTimeout() {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 });
  api.expireSessions();
}

/** What a caller does with the id of a handle and the SDK of Vercel. */
async function takeOwnSnapshot(name: string): Promise<string> {
  const { type: _, ...credentials } = api.option;
  const sandbox = await NativeSandbox.get({ ...credentials, name });
  return (await sandbox.snapshot()).snapshotId;
}

const refuse = (status: number) =>
  new Response('{"error":{"code":"refused","message":"refused"}}', { status });

const usesOption = () =>
  api.deleteQueries.map(query => query.get('deleteOrphanSnapshots'));

describe('destroying a Vercel sandbox', { timeout: 30_000 }, () => {
  it('leaves no snapshot and sends one request', async () => {
    const sandbox = await create();
    expect(await callsOf(() => sandbox.destroy())).toEqual([DELETE]);
    expect(api.sandboxes.size).toBe(0);
    expect([...api.snapshots.keys()]).toEqual([]);
  });

  it('leaves no snapshot of a sandbox whose session timed out', async () => {
    const sandbox = await create();
    await sandbox.writeFile('a.txt', 'kept');
    reachTimeout();
    // The SDK starts the sandbox again, with its files.
    expect(await sandbox.readTextFile('a.txt')).toBe('kept');
    expect(api.snapshots.size).toBe(1);

    expect(await callsOf(() => sandbox.destroy())).toEqual([LIST, DELETE]);
    expect(api.sandboxes.size).toBe(0);
    expect([...api.snapshots.keys()]).toEqual([]);
  });

  it('leaves no snapshot when the workspace cannot be created', async () => {
    api.behavior.respond = call =>
      call.endsWith('/cmd') ? refuse(400) : undefined;
    await expect(create()).rejects.toThrow('refused');
    expect(api.createdCount()).toBe(1);
    expect(api.sandboxes.size).toBe(0);
    expect([...api.snapshots.keys()]).toEqual([]);
  });

  it.each([
    { persistent: true },
    { snapshotExpiration: 86_400_000 },
    { snapshotExpiration: 0 },
    { keepLastSnapshots: { count: 1 } },
  ])('keeps the snapshot that %j asks for', async settings => {
    const sandbox = await create(settings);
    expect(await callsOf(() => sandbox.destroy())).toEqual([STOP, DELETE]);
    expect(api.sandboxes.size).toBe(0);
    expect(api.snapshots.size).toBe(1);
    expect(usesOption()).toEqual([null]);
  });

  it.each([
    { persistent: false },
    { persistent: false, snapshotExpiration: 0 },
    { persistent: undefined, keepLastSnapshots: undefined },
  ])('does not stop the sandbox first with %j', async settings => {
    const sandbox = await create(settings);
    expect(await callsOf(() => sandbox.destroy())).toEqual([DELETE]);
    expect(api.snapshots.size).toBe(0);
  });

  describe('keeps a snapshot', () => {
    it('that the caller took', async () => {
      const sandbox = await create();
      const id = await takeOwnSnapshot(sandbox.id);
      await sandbox.destroy();
      expect(api.sandboxes.size).toBe(0);
      expect([...api.snapshots.keys()]).toEqual([id]);
    });

    it('that the caller took, next to one of a timeout', async () => {
      const sandbox = await create();
      const id = await takeOwnSnapshot(sandbox.id);
      await sandbox.exec('true');
      reachTimeout();
      await sandbox.destroy();
      expect(api.sandboxes.size).toBe(0);
      expect([...api.snapshots.keys()]).toContain(id);
      expect(usesOption()).toEqual([null]);
    });

    it('when the list of snapshots fails', async () => {
      const sandbox = await create();
      reachTimeout();
      api.behavior.respond = call => (call === LIST ? refuse(403) : undefined);
      await sandbox.destroy();
      expect(api.sandboxes.size).toBe(0);
      expect(api.snapshots.size).toBe(1);
      expect(usesOption()).toEqual([null]);
    });

    it('that the sandbox started from', async () => {
      const source = await create({ persistent: true });
      await source.destroy();
      const [snapshotId] = api.snapshots.keys();
      expect(snapshotId).toBeDefined();
      api.deleteQueries.length = 0;

      const sandbox = await create({
        source: { type: 'snapshot', snapshotId },
      });
      reachTimeout();
      await sandbox.destroy();
      expect(api.snapshots.has(snapshotId ?? '')).toBe(true);
      expect(usesOption()).toEqual([null]);
    });

    it('that is the template of the sandbox', async () => {
      const sandbox = await create({
        template: { identity: 'template', prepare: () => Promise.resolve() },
      });
      const [template] = api.snapshots.keys();
      expect(template).toBeDefined();
      reachTimeout();
      await sandbox.destroy();
      expect(api.snapshots.has(template ?? '')).toBe(true);
      expect(usesOption()).toEqual([null]);
    });

    it('of a sandbox that an earlier process created', async () => {
      const provider = createSandboxProvider(api.option);
      await provider.createSession({ sessionId: 'mine' });
      reachTimeout();
      const session = await provider.resumeSession?.({ sessionId: 'mine' });
      const calls = await callsOf(async () => session?.destroy());
      expect(calls).toEqual([DELETE]);
      expect(api.sandboxes.size).toBe(0);
      expect(usesOption()).toEqual([null]);
    });
  });

  describe('when Vercel does not delete it', () => {
    it('stops the sandbox and reports the error', async () => {
      const sandbox = await create();
      api.behavior.respond = call =>
        call === DELETE ? refuse(500) : undefined;
      const calls = await callsOf(() =>
        expect(sandbox.destroy()).rejects.toThrow('500'),
      );
      // The SDK repeats the request. Another round would only be a longer wait.
      expect(calls).toEqual([DELETE, DELETE, DELETE, STOP]);
      expect([...api.sandboxes.values()].map(({ status }) => status)).toEqual([
        'stopped',
      ]);
    });

    it('stops the sandbox after a dropped connection', async () => {
      const sandbox = await create();
      api.behavior.dropConnection = call => call === DELETE;
      await expect(sandbox.destroy()).rejects.toThrow('fetch failed');
      expect([...api.sandboxes.values()].map(({ status }) => status)).toEqual([
        'stopped',
      ]);
    });

    it('deletes a sandbox that must be stopped first', async () => {
      const sandbox = await create();
      api.behavior.respond = call =>
        call === DELETE && !api.calls.includes(STOP) ? refuse(409) : undefined;
      expect(await callsOf(() => sandbox.destroy())).toEqual([
        DELETE,
        STOP,
        LIST,
        DELETE,
      ]);
      expect(api.sandboxes.size).toBe(0);
      expect([...api.snapshots.keys()]).toEqual([]);
    });

    it('reports a sandbox that is already gone, as before', async () => {
      const sandbox = await create();
      api.sandboxes.clear();
      const calls = await callsOf(() =>
        expect(sandbox.destroy()).rejects.toThrow('404'),
      );
      expect(calls).toEqual([DELETE, STOP]);
    });
  });

  it.each([
    ['has no native sandbox', {}],
    ['cannot delete it', { sandbox: { stop: () => Promise.resolve() } }],
  ])('uses the adapter when its session %s', async (_name, members) => {
    const destroy = vi.fn(() => Promise.resolve());
    const session = { id: 'other', destroy, ...members };
    await expectAdapterDestroy(session, destroy);
  });

  it('uses the adapter when its session is read-only', async () => {
    const destroy = vi.fn(() => Promise.resolve());
    const native = { stop: vi.fn(), delete: vi.fn() };
    const session = Object.freeze({ id: 'other', destroy, sandbox: native });
    await expectAdapterDestroy(session, destroy);
    expect(native.delete).not.toHaveBeenCalled();
  });
});

async function expectAdapterDestroy(
  session: object,
  destroy: () => Promise<void>,
) {
  vi.doMock('@ai-sdk/sandbox-vercel', () => ({
    createVercelNetworkSandboxSession: () => Promise.resolve(session),
    resumeVercelNetworkSandboxSession: () => Promise.resolve(session),
  }));
  const created = await createSandboxProvider({
    type: 'vercel',
  }).createSession();
  expect(created).toBe(session);
  await created.destroy();
  expect(destroy).toHaveBeenCalledTimes(1);
}
