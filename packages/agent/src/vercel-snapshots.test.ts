/**
 * What is left in a Vercel account after a sandbox is destroyed, through the
 * real `@ai-sdk/sandbox-vercel` and `@vercel/sandbox`. Only the Vercel HTTP API
 * is a fake.
 *
 * "A DELETE of a running sandbox writes no snapshot" is an assumption of that
 * fake, taken from the documentation of the SDK. These tests do not prove it.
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

let api: FakeVercelApi;

beforeEach(() => {
  api = createFakeVercelApi();
});

afterEach(() => {
  // Vercel would also delete a snapshot that the caller takes meanwhile.
  expect(
    api.deleteQueries.filter(query => query.has('deleteOrphanSnapshots')),
  ).toEqual([]);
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
async function reachTimeout() {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 });
  await api.expireSessions();
}

/** The sandbox of a handle, as a caller gets it from the SDK of Vercel. */
function getNativeSandbox(name: string) {
  const { type: _, ...credentials } = api.option;
  return NativeSandbox.get({ ...credentials, name });
}

/** What a caller does with the id of a handle and the SDK of Vercel. */
async function takeOwnSnapshot(name: string): Promise<string> {
  return (await (await getNativeSandbox(name)).snapshot()).snapshotId;
}

const statuses = () => [...api.sandboxes.values()].map(({ status }) => status);

const methods = () =>
  [...api.snapshots.values()].map(({ creationMethod }) => creationMethod);

const refuse = (status: number) =>
  new Response('{"error":{"code":"refused","message":"refused"}}', { status });

describe('destroying a Vercel sandbox', { timeout: 30_000 }, () => {
  it('leaves no snapshot and sends one request', async () => {
    const sandbox = await create();
    expect(await callsOf(() => sandbox.destroy())).toEqual([DELETE]);
    expect(api.sandboxes.size).toBe(0);
    expect([...api.snapshots.keys()]).toEqual([]);
  });

  describe('whose session timed out', () => {
    it('writes no other snapshot than that of the timeout', async () => {
      const sandbox = await create();
      await sandbox.writeFile('a.txt', 'kept');
      await reachTimeout();
      // The SDK starts the sandbox again, with the files of the snapshot.
      expect(await sandbox.readTextFile('a.txt')).toBe('kept');
      expect(methods()).toEqual(['automatic']);

      expect(await callsOf(() => sandbox.destroy())).toEqual([DELETE]);
      expect(api.sandboxes.size).toBe(0);
      expect(methods()).toEqual(['automatic']);
    });

    it('has no files without that snapshot', async () => {
      const sandbox = await create();
      await sandbox.writeFile('a.txt', 'lost');
      await reachTimeout();
      api.snapshots.clear();
      await expect(sandbox.readTextFile('a.txt')).rejects.toThrow('410');
      await sandbox.destroy();
      expect(api.sandboxes.size).toBe(0);
    });

    it('is deleted the same way after a longer timeout', async () => {
      const sandbox = await create();
      await reachTimeout();
      await sandbox.exec('true');
      await (await getNativeSandbox(sandbox.id)).update({ timeout: 7_200_000 });
      expect(await callsOf(() => sandbox.destroy())).toEqual([DELETE]);
      expect(methods()).toEqual(['automatic']);
    });

    it('is deleted when nothing has started it again', async () => {
      const sandbox = await create();
      await reachTimeout();
      expect(await callsOf(() => sandbox.destroy())).toEqual([DELETE]);
      expect(api.sandboxes.size).toBe(0);
      expect(methods()).toEqual(['automatic']);
    });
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

    it('that the caller takes just before the sandbox is deleted', async () => {
      const sandbox = await create();
      await reachTimeout();
      await sandbox.exec('true');
      const taken: string[] = [];
      api.behavior.hold = call =>
        call === DELETE
          ? takeOwnSnapshot(sandbox.id).then(id => taken.push(id))
          : undefined;
      await sandbox.destroy();
      expect(api.sandboxes.size).toBe(0);
      expect(taken).toHaveLength(1);
      expect([...api.snapshots.keys()]).toEqual(
        expect.arrayContaining(taken) as string[],
      );
    });

    it('that another sandbox starts from', async () => {
      const sandbox = await create();
      await sandbox.writeFile('a.txt', 'shared');
      await reachTimeout();
      const [snapshotId] = api.snapshots.keys();
      const fork = await create({ source: { type: 'snapshot', snapshotId } });
      await sandbox.destroy();
      await api.expireSessions();
      const files = await fork.exec("find /vercel/sandbox -name 'a.txt'");
      expect(files.stdout).toContain('a.txt');
    });

    it('that the sandbox started from', async () => {
      const source = await create({ persistent: true });
      await source.destroy();
      const [snapshotId] = api.snapshots.keys();
      expect(snapshotId).toBeDefined();

      const sandbox = await create({
        source: { type: 'snapshot', snapshotId },
      });
      await reachTimeout();
      await sandbox.destroy();
      expect(api.snapshots.has(snapshotId ?? '')).toBe(true);
    });

    it('that is the template of the sandbox', async () => {
      const sandbox = await create({
        template: { identity: 'template', prepare: () => Promise.resolve() },
      });
      const [template] = api.snapshots.keys();
      expect(template).toBeDefined();
      await reachTimeout();
      await sandbox.destroy();
      expect(api.snapshots.has(template ?? '')).toBe(true);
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
      expect(statuses()).toEqual(['stopped']);
    });

    it('stops the sandbox after a dropped connection', async () => {
      const sandbox = await create();
      api.behavior.dropConnection = call => call === DELETE;
      await expect(sandbox.destroy()).rejects.toThrow('fetch failed');
      expect(statuses()).toEqual(['stopped']);
    });

    it('deletes a sandbox that must be stopped first', async () => {
      const sandbox = await create();
      api.behavior.respond = call =>
        call === DELETE && !api.calls.includes(STOP) ? refuse(409) : undefined;
      expect(await callsOf(() => sandbox.destroy())).toEqual([
        DELETE,
        STOP,
        DELETE,
      ]);
      expect(api.sandboxes.size).toBe(0);
    });

    describe('in time', () => {
      /** Hold the answers of the calls until just before the time limit. */
      const destroyWithout = async (...unanswered: string[]) => {
        const sandbox = await create();
        let answer!: () => void;
        const answered = new Promise<void>(resolve => (answer = resolve));
        api.behavior.hold = call =>
          unanswered.includes(call) ? answered : undefined;
        vi.useFakeTimers({
          toFake: ['Date', 'setTimeout', 'clearTimeout'],
        });
        const destroyed = sandbox.destroy();
        destroyed.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(14_900);
        expect(statuses()).toEqual(['running']);
        return { answer, destroyed };
      };

      it('stops the sandbox, and a late deletion does no harm', async () => {
        const { answer, destroyed } = await destroyWithout(DELETE);
        await vi.advanceTimersByTimeAsync(100);
        await vi.waitFor(() => {
          expect(statuses()).toEqual(['stopped']);
        });
        answer();
        await destroyed;
        expect(api.sandboxes.size).toBe(0);
        expect(api.calls.filter(call => call === STOP)).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('ends when the deletion overtakes the stop', async () => {
        const { answer, destroyed } = await destroyWithout(DELETE, STOP);
        await vi.advanceTimersByTimeAsync(100);
        answer();
        await destroyed;
        expect(api.sandboxes.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('ends after a late deletion when the stop does not answer', async () => {
        const { answer, destroyed } = await destroyWithout(DELETE);
        // The stop has its own signal, which never comes.
        const stopSent = vi.fn();
        const holdDelete = api.behavior.hold;
        api.behavior.hold = call => {
          if (call !== STOP) return holdDelete?.(call);
          stopSent();
          return new Promise(() => undefined);
        };
        await vi.advanceTimersByTimeAsync(100);
        await vi.waitFor(() => {
          expect(stopSent).toHaveBeenCalled();
        });
        answer();
        const outcome = destroyed.then(() => 'ended');
        const waited = new Promise(resolve => setImmediate(resolve)).then(
          async () => {
            for (let i = 0; i < 200; i += 1) {
              await new Promise(resolve => setImmediate(resolve));
            }
            return 'still waiting';
          },
        );
        await expect(Promise.race([outcome, waited])).resolves.toBe('ended');
        expect(api.sandboxes.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('stops the sandbox once when the late answer is an error', async () => {
        const { answer, destroyed } = await destroyWithout(DELETE);
        await vi.advanceTimersByTimeAsync(100);
        api.behavior.respond = call =>
          call === DELETE ? refuse(404) : undefined;
        answer();
        await expect(destroyed).rejects.toThrow('404');
        expect(statuses()).toEqual(['stopped']);
        expect(api.calls.filter(call => call === STOP)).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it('leaves no timer behind', async () => {
      const sandbox = await create();
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      await sandbox.destroy();
      expect(vi.getTimerCount()).toBe(0);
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
