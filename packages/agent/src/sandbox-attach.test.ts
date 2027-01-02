/**
 * Attaching to the workspace of another worker. Every reference goes through
 * JSON, and a worker shares nothing with another one but that and its provider.
 * The Vercel cases use the real client and adapter with a fake API.
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InvalidOptionError, SandboxAttachError } from './errors.js';
import { createPatchedJustBashSandboxSession } from './just-bash-env.js';
import { IndexedInMemoryFs } from './just-bash-indexed-fs.js';
import type { SandboxEvent } from './sandbox-events.js';
import {
  attachSandbox,
  createLazySandbox,
  createSandbox,
  createVirtualSandbox,
} from './sandbox-handle.js';
import type { SandboxReference } from './sandbox-reference.js';
import type { SandboxOption, SandboxProvider } from './sandbox.js';
import { createFakeVercelApi } from './vercel-api.fixture.js';

type Session = Awaited<ReturnType<SandboxProvider['createSession']>>;

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

/** What another worker gets from the database. */
const stored = (reference: SandboxReference | undefined) =>
  JSON.parse(JSON.stringify(reference)) as SandboxReference;

const record = () => {
  const seen: SandboxEvent[] = [];
  return {
    seen,
    events: { onSandbox: (event: SandboxEvent) => void seen.push(event) },
    types: () => seen.map(event => event.type),
  };
};

const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

const bytes = new Uint8Array([0, 255, 13, 10, 128]);

/** Sandboxes by session id, as a service keeps them. */
function createService() {
  const files = new Map<string, IndexedInMemoryFs>();
  const counts = { created: 0, resumed: 0, destroyed: 0 };
  const open = async (sessionId: string): Promise<Session> => {
    const session = await createPatchedJustBashSandboxSession({
      fs: files.get(sessionId) ?? new IndexedInMemoryFs(),
    });
    return new Proxy(session, {
      get(target, property) {
        if (property === 'destroy') {
          return () => {
            counts.destroyed += 1;
            files.delete(sessionId);
            return Promise.resolve();
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  };
  const createProvider = (
    resume?: (sessionId: string) => Promise<Session>,
  ): SandboxProvider => ({
    specificationVersion: 'harness-sandbox-v1',
    providerId: 'service',
    createSession: ({ sessionId = '' } = {}) => {
      counts.created += 1;
      files.set(sessionId, new IndexedInMemoryFs());
      return open(sessionId);
    },
    resumeSession: ({ sessionId }) => {
      counts.resumed += 1;
      if (resume) return resume(sessionId);
      if (!files.has(sessionId)) {
        throw new SandboxAttachError('No such sandbox.', { reason: 'missing' });
      }
      return open(sessionId);
    },
  });
  return { files, counts, open, createProvider };
}

interface Backend {
  /** A new option for each worker. */
  option: () => SandboxOption;
}

const backends: Record<string, () => Promise<Backend>> = {
  host: async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-attach-'));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
    return { option: () => ({ type: 'host', rootDir, isolation: 'external' }) };
  },
  vercel: () => {
    const api = createFakeVercelApi();
    return Promise.resolve({ option: () => ({ ...api.option }) });
  },
  custom: () => {
    const service = createService();
    return Promise.resolve({
      option: () => ({ type: 'custom', provider: service.createProvider() }),
    });
  },
};

describe.each(Object.entries(backends))('a %s workspace', (type, setup) => {
  it('has the same bytes for the worker that attaches', async () => {
    const { option } = await setup();
    const a = await createSandbox(option());
    await a.writeFile('data/a.bin', bytes);
    const reference = stored(await a.detach());
    expect(reference).toMatchObject({ version: 1, type });

    const b = await attachSandbox(reference, option());
    expect(b.isNew).toBe(false);
    const read = await b.sandbox.readFile('data/a.bin');
    expect(new Uint8Array(read ?? [])).toEqual(bytes);
    expect((await b.sandbox.exec('ls')).stdout).toBe('data\n');
    expect((await b.sandbox.snapshot()).files).toHaveLength(1);
    expect(stored(await b.sandbox.reference())).toEqual(reference);
    await b.sandbox.destroy();
  });

  it('stays after the worker that created it lets go', async () => {
    const { option } = await setup();
    const a = await createSandbox(option());
    await a.writeFile('a.txt', 'a');
    const reference = stored(await a.detach());
    const detached = new InvalidOptionError(
      'The sandbox handle has been detached.',
    );
    await expect(a.readTextFile('a.txt')).rejects.toEqual(detached);
    await expect(a.reference()).rejects.toEqual(detached);
    await expect(a.detach()).resolves.toEqual(reference);
    // As in `finally`.
    await a.destroy();

    const { sandbox } = await attachSandbox(reference, option());
    expect(await sandbox.readTextFile('a.txt')).toBe('a');
    await sandbox.destroy();
  });

  it('is shared by workers that attach at the same time, until one destroys it', async () => {
    const { option } = await setup();
    const a = await createSandbox(option());
    const reference = stored(await a.reference());
    const [b, c] = await Promise.all([
      attachSandbox(reference, option()),
      attachSandbox(reference, option()),
    ]);
    await b.sandbox.writeFile('b.txt', 'b');
    expect(await c.sandbox.readTextFile('b.txt')).toBe('b');
    await b.sandbox.detach();
    expect(await c.sandbox.readTextFile('b.txt')).toBe('b');
    expect(await a.readTextFile('b.txt')).toBe('b');

    await c.sandbox.destroy();
    expect(await failureOf(attachSandbox(reference, option()))).toMatchObject({
      name: 'SandboxAttachError',
      reason: 'missing',
    });
  });

  it('is replaced only if the caller asks for it', async () => {
    const { option } = await setup();
    const a = await createSandbox(option());
    await a.writeFile('a.txt', 'a');
    const reference = stored(await a.reference());
    await a.destroy();

    expect(await failureOf(attachSandbox(reference, option()))).toMatchObject({
      reason: 'missing',
    });
    const b = await attachSandbox(reference, option(), {
      ifMissing: 'create',
    });
    expect(b.isNew).toBe(true);
    const next = stored(await b.sandbox.reference());
    expect(next.sandboxId).not.toBe(reference.sandboxId);
    expect(next.workspace).not.toBe(reference.workspace);
    await b.sandbox.destroy();
  });

  it('can come from a lazy handle', async () => {
    const { option } = await setup();
    const lazy = createLazySandbox(option(), {
      initialize: sandbox => sandbox.writeFile('ready.txt', 'ready'),
    });
    expect(await lazy.reference()).toBeUndefined();
    // Waits for the start that has begun.
    const start = lazy.start();
    const reference = stored(await lazy.detach());
    await start;
    await lazy.destroy();
    await expect(lazy.exec('true')).rejects.toThrow('has been detached');

    const { sandbox } = await attachSandbox(reference, option());
    expect(await sandbox.readTextFile('ready.txt')).toBe('ready');
    await sandbox.destroy();
  });

  it('counts as one sandbox in the events of all workers', async () => {
    const { option } = await setup();
    const [ofA, ofB] = [record(), record()];
    const a = await createSandbox(option(), { events: ofA.events });
    await new Promise(resolve => setTimeout(resolve, 30));
    const reference = stored(await a.detach());
    const { sandbox } = await attachSandbox(reference, option(), {
      events: ofB.events,
    });
    await sandbox.exec('true');
    await sandbox.destroy();

    expect(ofA.types()).toEqual(['starting', 'started', 'detached']);
    expect(ofB.types()).toEqual([
      'starting',
      'started',
      'first-used',
      'disposed',
    ]);
    expect(ofB.seen[1]).toMatchObject({ resumed: true });
    const disposed = ofB.seen[3];
    if (disposed?.type !== 'disposed') throw new Error('Expected a disposal.');
    expect(disposed.lifetimeMs).toBeGreaterThanOrEqual(25);
    const ids = [...ofA.seen, ...ofB.seen].map(event => event.sandboxId);
    expect(new Set(ids)).toEqual(new Set([reference.sandboxId]));
  });
});

describe('a host workspace', () => {
  it('is not taken for another directory at the same path', async () => {
    const { option } = await (backends['host'] as () => Promise<Backend>)();
    const { rootDir } = option() as { rootDir: string };
    await writeFile(path.join(rootDir, 'mine.txt'), 'mine');
    const a = await createSandbox(option());
    expect(await readdir(rootDir)).toEqual(['mine.txt']);
    const reference = stored(await a.detach());

    // A new container has the directory, but not the files.
    await rm(path.join(rootDir, '.pi-sessions'), { recursive: true });
    expect(await failureOf(attachSandbox(reference, option()))).toMatchObject({
      reason: 'missing',
    });
  });

  it('does not make a directory that is gone', async () => {
    const { option } = await (backends['host'] as () => Promise<Backend>)();
    const { rootDir } = option() as { rootDir: string };
    const reference = stored(await (await createSandbox(option())).detach());
    await rm(rootDir, { recursive: true });
    expect(await failureOf(attachSandbox(reference, option()))).toMatchObject({
      reason: 'missing',
    });
    await expect(readdir(rootDir)).rejects.toThrow('ENOENT');
  });

  it('keeps the files of the caller and no others when it is destroyed', async () => {
    const { option } = await (backends['host'] as () => Promise<Backend>)();
    const { rootDir } = option() as { rootDir: string };
    await writeFile(path.join(rootDir, 'mine.txt'), 'mine');
    const reference = stored(await (await createSandbox(option())).detach());
    const { sandbox } = await attachSandbox(reference, option());
    await sandbox.destroy();
    expect(await readdir(rootDir)).toEqual(['mine.txt']);
    expect(await readFile(path.join(rootDir, 'mine.txt'), 'utf8')).toBe('mine');
  });
});

describe('a Vercel workspace', () => {
  async function createStored(settings: Record<string, unknown> = {}) {
    const api = createFakeVercelApi();
    const option = { ...api.option, ...settings };
    const a = await createSandbox(option);
    await a.writeFile('a.txt', 'a');
    return { api, option, reference: stored(await a.detach()) };
  }

  it('starts again after its timeout, with its files', async () => {
    const { api, option, reference } = await createStored();
    await api.expireSessions();
    const { sandbox } = await attachSandbox(reference, option);
    expect(await sandbox.readTextFile('a.txt')).toBe('a');
    expect(api.createdCount()).toBe(1);
    await sandbox.destroy();
  });

  it('leaves no new sandbox behind when it is gone', async () => {
    const { api, option, reference } = await createStored();
    const { sandbox } = await attachSandbox(reference, option);
    await sandbox.destroy();
    expect(await failureOf(attachSandbox(reference, option))).toMatchObject({
      reason: 'missing',
    });
    expect(api.createdCount()).toBe(1);
    expect(api.sandboxes.size).toBe(0);
  });

  it('is missing after its timeout if Vercel kept no snapshot', async () => {
    const { api, option, reference } = await createStored({
      persistent: false,
    });
    await api.expireSessions();
    expect(await failureOf(attachSandbox(reference, option))).toMatchObject({
      reason: 'missing',
    });
    expect(api.createdCount()).toBe(1);
  });

  it.each([
    [401, 'denied'],
    [403, 'denied'],
    [400, 'failed'],
  ])('is not replaced when Vercel answers %i', async (status, reason) => {
    const { api, option, reference } = await createStored();
    api.behavior.respond = call =>
      call.startsWith('GET')
        ? new Response('{"error":{"code":"x","message":"no"}}', {
            status,
            headers: { 'content-type': 'application/json' },
          })
        : undefined;
    const error = await failureOf(
      attachSandbox(reference, option, { ifMissing: 'create' }),
    );
    expect(error).toBeInstanceOf(SandboxAttachError);
    expect(error).toMatchObject({ reason });
    expect((error as Error).cause).toBeDefined();
    expect(api.createdCount()).toBe(1);
    expect(api.sandboxes.size).toBe(1);
  });

  it('is missing if only its directory is gone, and the sandbox stays', async () => {
    const { api, option, reference } = await createStored();
    const { sandbox } = await attachSandbox(reference, option);
    await sandbox.exec(`rm -rf ${reference.workspace}`, { cwd: '/' });
    const { events, types } = record();
    expect(
      await failureOf(attachSandbox(reference, option, { events })),
    ).toMatchObject({ reason: 'missing' });
    expect(types()).toEqual(['starting', 'started', 'detached']);
    expect(api.sandboxes.size).toBe(1);
    await sandbox.destroy();
  });

  it('needs more than the reference', async () => {
    const { reference } = await createStored();
    expect(JSON.stringify(reference)).not.toMatch(/token|team|project/);
    // Another account does not have the sandbox.
    const other = createFakeVercelApi();
    expect(
      await failureOf(attachSandbox(reference, other.option)),
    ).toMatchObject({ reason: 'missing' });
  });
});

describe('a custom workspace', () => {
  it('is missing when the provider silently makes another sandbox', async () => {
    const service = createService();
    const a = await createSandbox({
      type: 'custom',
      provider: service.createProvider(),
    });
    const reference = stored(await a.reference());
    await a.destroy();
    const provider = service.createProvider(sessionId =>
      service.open(sessionId),
    );
    expect(
      await failureOf(attachSandbox(reference, { type: 'custom', provider })),
    ).toMatchObject({ reason: 'missing' });
  });

  it('is not replaced after an error that says nothing about it', async () => {
    const service = createService();
    const a = await createSandbox({
      type: 'custom',
      provider: service.createProvider(),
    });
    const reference = stored(await a.detach());
    const cause = new Error('unavailable');
    const provider = service.createProvider(() => Promise.reject(cause));
    const error = await failureOf(
      attachSandbox(
        reference,
        { type: 'custom', provider },
        { ifMissing: 'create' },
      ),
    );
    expect(error).toMatchObject({ reason: 'failed', cause });
    expect(service.counts.created).toBe(1);
  });
});

describe('a sandbox that cannot be attached to', () => {
  const provider: SandboxProvider = {
    specificationVersion: 'harness-sandbox-v1',
    providerId: 'simple',
    createSession: () =>
      createPatchedJustBashSandboxSession({ fs: new IndexedInMemoryFs() }),
  };
  const option: SandboxOption = { type: 'custom', provider };

  it.each([
    ['virtual', 'virtual' as const],
    ['custom', option],
  ])('says so, and its handle stays usable: %s', async (_, kind) => {
    const sandbox =
      kind === 'virtual'
        ? await createVirtualSandbox()
        : await createSandbox(kind);
    const lazy = createLazySandbox(kind);
    for (const call of [
      sandbox.reference(),
      sandbox.detach(),
      lazy.reference(),
      lazy.detach(),
      attachSandbox({} as SandboxReference, kind, { ifMissing: 'create' }),
    ]) {
      expect(await failureOf(call)).toMatchObject({
        name: 'SandboxAttachError',
        reason: 'unsupported',
      });
    }
    await sandbox.writeFile('a.txt', 'a');
    await lazy.writeFile('a.txt', 'a');
    await Promise.all([sandbox.destroy(), lazy.destroy()]);
  });
});

describe('references and options', () => {
  const api = createFakeVercelApi();
  const id = '3d813cbb-47fb-4ba1-91df-831e1593ac29';
  const valid: SandboxReference = {
    version: 1,
    type: 'vercel',
    sandboxId: id,
    sessionId: id,
    workspace: `/vercel/pi-${id}`,
    createdAt: 1,
  };

  it.each([
    ['nothing', undefined],
    ['another version', { ...valid, version: 2 }],
    ['another session id', { ...valid, sessionId: '../other' }],
    ['another event id', { ...valid, sandboxId: 'x' }],
    ['another directory', { ...valid, workspace: '/vercel' }],
    ['a relative path', { ...valid, workspace: `vercel/pi-${id}` }],
    ['a path with steps', { ...valid, workspace: `/a/../pi-${id}` }],
    ['a time that is no number', { ...valid, createdAt: '1' }],
  ])('rejects %s before any request', async (_, reference) => {
    await expect(
      attachSandbox(reference as SandboxReference, api.option),
    ).rejects.toThrow(InvalidOptionError);
    expect(api.calls).toEqual([]);
  });

  it('rejects the option of another provider, and a wrong ifMissing', async () => {
    await expect(
      attachSandbox(valid, {
        type: 'host',
        rootDir: '/nowhere',
        isolation: 'external',
      }),
    ).rejects.toThrow('The reference names a vercel sandbox');
    await expect(
      attachSandbox(valid, api.option, { ifMissing: 'new' as never }),
    ).rejects.toThrow(InvalidOptionError);
    expect(api.calls).toEqual([]);
  });

  it('destroys a lazy handle that is detached before it starts', async () => {
    const lazy = createLazySandbox(api.option);
    expect(await lazy.detach()).toBeUndefined();
    await expect(lazy.exec('true')).rejects.toThrow('has been destroyed');
    expect(api.calls).toEqual([]);
  });
});
