import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import { HARNESS_ID } from '@local/harness-pi-raw';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { InvalidOptionError } from './errors.js';
import {
  createReusedSandboxProvider,
  createSandbox,
  createVirtualSandbox,
  getSandboxInternals,
  restoreSandbox,
  type Sandbox,
} from './sandbox-handle.js';
import { createSandboxProvider, type SandboxProvider } from './sandbox.js';

const vercelMock = vi.hoisted(() => ({
  createSession: vi.fn(),
  resumeSession: vi.fn(),
}));

vi.mock('@ai-sdk/sandbox-vercel', () => ({
  createVercelNetworkSandboxSession: vercelMock.createSession,
  resumeVercelNetworkSandboxSession: vercelMock.resumeSession,
}));

afterEach(() => {
  vercelMock.createSession.mockReset();
  vercelMock.resumeSession.mockReset();
});

async function withSandbox(fn: (sandbox: Sandbox) => Promise<void> | void) {
  const sandbox = await createVirtualSandbox();
  try {
    await fn(sandbox);
  } finally {
    await sandbox.destroy();
  }
}

/**
 * A custom-provider session shaped like user code: a class whose
 * `defaultWorkingDirectory` getter reads a `#private` field, with `run` on the
 * prototype and the lifecycle methods as own properties.
 */
class PrivateFieldSession implements HarnessV1NetworkSandboxSession {
  readonly #inner: HarnessV1NetworkSandboxSession;
  readonly #cwd: string;
  readonly id: string;
  readonly description: string;
  readonly ports: HarnessV1NetworkSandboxSession['ports'];
  readonly readFile: HarnessV1NetworkSandboxSession['readFile'];
  readonly readBinaryFile: HarnessV1NetworkSandboxSession['readBinaryFile'];
  readonly readTextFile: HarnessV1NetworkSandboxSession['readTextFile'];
  readonly writeFile: HarnessV1NetworkSandboxSession['writeFile'];
  readonly writeBinaryFile: HarnessV1NetworkSandboxSession['writeBinaryFile'];
  readonly writeTextFile: HarnessV1NetworkSandboxSession['writeTextFile'];
  readonly stat: HarnessV1NetworkSandboxSession['stat'];
  readonly listDirectory: HarnessV1NetworkSandboxSession['listDirectory'];
  readonly deleteFile: HarnessV1NetworkSandboxSession['deleteFile'];
  readonly spawn: HarnessV1NetworkSandboxSession['spawn'];
  readonly getPortEndpoint: HarnessV1NetworkSandboxSession['getPortEndpoint'];
  readonly restricted: HarnessV1NetworkSandboxSession['restricted'];
  readonly stop: HarnessV1NetworkSandboxSession['stop'];
  readonly destroy: HarnessV1NetworkSandboxSession['destroy'];

  constructor(inner: HarnessV1NetworkSandboxSession) {
    this.#inner = inner;
    this.#cwd = inner.defaultWorkingDirectory;
    this.id = inner.id;
    this.description = inner.description;
    this.ports = inner.ports;
    this.readFile = inner.readFile.bind(inner);
    this.readBinaryFile = inner.readBinaryFile.bind(inner);
    this.readTextFile = inner.readTextFile.bind(inner);
    this.writeFile = inner.writeFile.bind(inner);
    this.writeBinaryFile = inner.writeBinaryFile.bind(inner);
    this.writeTextFile = inner.writeTextFile.bind(inner);
    this.stat = inner.stat.bind(inner);
    this.listDirectory = inner.listDirectory.bind(inner);
    this.deleteFile = inner.deleteFile.bind(inner);
    this.spawn = inner.spawn.bind(inner);
    this.getPortEndpoint = inner.getPortEndpoint.bind(inner);
    this.restricted = inner.restricted.bind(inner);
    this.stop = inner.stop.bind(inner);
    this.destroy = inner.destroy.bind(inner);
  }

  get defaultWorkingDirectory(): string {
    return this.#cwd;
  }

  run(options: Parameters<HarnessV1NetworkSandboxSession['run']>[0]) {
    return this.#inner.run(options);
  }
}

describe('createSandbox', () => {
  it('defaults to a caller-owned virtual sandbox', async () => {
    const sandbox = await createSandbox();
    try {
      expect(sandbox.capabilities).toEqual({
        ports: false,
        nativeSnapshot: false,
        resume: false,
      });
      await sandbox.writeFile('input.txt', 'hello');
      expect(await sandbox.readTextFile('input.txt')).toBe('hello');
      expect((await sandbox.exec('cat input.txt')).stdout).toBe('hello');
      expect(await sandbox.snapshot()).toEqual({
        version: 1,
        files: [{ path: 'input.txt', data: 'aGVsbG8=' }],
      });
    } finally {
      await sandbox.destroy();
    }
    await expect(sandbox.exec('true')).rejects.toThrow(/destroyed/);
  });

  it('creates a caller-owned host sandbox', async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-handle-host-'));
    try {
      const sandbox = await createSandbox({
        type: 'host',
        rootDir,
        isolation: 'external',
      });
      try {
        expect(sandbox.capabilities).toEqual({
          ports: false,
          nativeSnapshot: false,
          resume: true,
        });
        await sandbox.writeFile('marker.txt', 'host workspace');
        expect(await sandbox.readTextFile('marker.txt')).toBe('host workspace');
        // The handle and agent workspace both map directly to rootDir. A
        // mismatched provider session id would leave this under rootDir/pi-*.
        await expect(
          readFile(path.join(rootDir, 'marker.txt'), 'utf8'),
        ).resolves.toBe('host workspace');
        await sandbox.writeFile('notes.txt ', 'trailing space');
        await sandbox.writeFile('multi\nline.txt', 'newline');
        expect((await sandbox.snapshot()).files.map(file => file.path)).toEqual(
          ['marker.txt', 'multi\nline.txt', 'notes.txt '],
        );
      } finally {
        await sandbox.destroy();
      }
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it('creates one custom-provider session and reports conservative capabilities', async () => {
    const base = createSandboxProvider({ type: 'virtual' });
    const createSession = vi.fn(
      (options?: Parameters<SandboxProvider['createSession']>[0]) =>
        base.createSession(options),
    );
    const provider: SandboxProvider = {
      ...base,
      providerId: 'test-custom',
      createSession,
      resumeSession: options => base.createSession(options),
    };

    const sandbox = await createSandbox({ type: 'custom', provider });
    try {
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(sandbox.capabilities).toEqual({
        ports: false,
        nativeSnapshot: false,
        resume: true,
      });
      await sandbox.writeFile('shared.txt', 'same vm');
      expect(await sandbox.readTextFile('shared.txt')).toBe('same vm');
    } finally {
      await sandbox.destroy();
    }
  });

  it('uses the harness workdir composition for root-based custom providers', async () => {
    const base = createSandboxProvider({ type: 'virtual' });
    const created = await base.createSession();
    const writeTextFile = vi.fn(created.writeTextFile.bind(created));
    const createSession = vi.fn(() =>
      Promise.resolve(
        Object.assign(created, {
          defaultWorkingDirectory: '/',
          writeTextFile,
        }),
      ),
    );
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'root-custom',
      createSession,
    };

    const sandbox = await createSandbox({ type: 'custom', provider });
    try {
      const token = getSandboxInternals(sandbox)?.sessionToken;
      expect(token).toBeDefined();
      expect(createSession).toHaveBeenCalledWith({ sessionId: token });
      await sandbox.writeFile('marker.txt', 'root workspace');
      expect(writeTextFile).toHaveBeenNthCalledWith(1, {
        path: path.posix.join('/', `${HARNESS_ID}-${token}`, 'marker.txt'),
        content: 'root workspace',
      });
    } finally {
      await sandbox.destroy();
    }
  });

  it('loads the Vercel provider lazily and exposes configured ports', async () => {
    const base = createSandboxProvider({ type: 'virtual' });
    vercelMock.createSession.mockImplementation(async () => {
      const session = await base.createSession();
      return Object.assign(session, {
        getPortEndpoint: ({ port }: { port: number }) =>
          Promise.resolve({ url: `https://sandbox.test:${port}` }),
      });
    });

    const sandbox = await createSandbox({
      type: 'vercel',
      runtime: 'node24',
      ports: [3000],
    });
    try {
      expect(vercelMock.createSession).toHaveBeenCalledOnce();
      const [options] = vercelMock.createSession.mock.calls[0] as [
        Record<string, unknown>,
      ];
      const { sandboxId, ...settings } = options;
      expect(settings).toEqual({ runtime: 'node24', ports: [3000] });
      expect(sandboxId).toMatch(/^ai-sdk-harness-session-/);
      expect(sandbox.capabilities).toEqual({
        ports: true,
        nativeSnapshot: false,
        resume: true,
      });
      await expect(sandbox.exposeUrl?.(3000)).resolves.toBe(
        'https://sandbox.test:3000',
      );
    } finally {
      await sandbox.destroy();
    }
  });

  it('propagates Vercel session creation failures', async () => {
    vercelMock.createSession.mockRejectedValue(new Error('create failed'));

    await expect(createSandbox({ type: 'vercel' })).rejects.toThrow(
      'create failed',
    );
  });

  it('destroys an acquired session when workspace setup fails', async () => {
    const base = createSandboxProvider({ type: 'virtual' });
    const session = await base.createSession();
    const destroy = vi.fn(session.destroy.bind(session));
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'failing-custom',
      createSession: () =>
        Promise.resolve(
          Object.assign(session, {
            run: () => Promise.reject(new Error('mkdir failed')),
            destroy,
          }),
        ),
    };

    await expect(createSandbox({ type: 'custom', provider })).rejects.toThrow(
      'mkdir failed',
    );
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('destroys an acquired session when workspace setup exits nonzero', async () => {
    const base = createSandboxProvider({ type: 'virtual' });
    const session = await base.createSession();
    const destroy = vi.fn(session.destroy.bind(session));
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'nonzero-custom',
      createSession: () =>
        Promise.resolve(
          Object.assign(session, {
            run: () =>
              Promise.resolve({
                exitCode: 13,
                stdout: '',
                stderr: 'permission denied',
              }),
            destroy,
          }),
        ),
    };

    await expect(createSandbox({ type: 'custom', provider })).rejects.toThrow(
      /exit code 13.*permission denied/,
    );
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('uses existing sandbox option validation', async () => {
    await expect(
      createSandbox({ type: 'host', isolation: 'external' } as never),
    ).rejects.toThrow(InvalidOptionError);
  });
});

describe('createVirtualSandbox', () => {
  it('reports virtual capabilities and a stable id', async () => {
    await withSandbox(sandbox => {
      expect(sandbox.id.length).toBeGreaterThan(0);
      expect(sandbox.capabilities).toEqual({
        ports: false,
        nativeSnapshot: false,
        resume: false,
      });
      expect(sandbox.exposeUrl === undefined).toBe(true);
    });
  });

  it('runs commands and returns exit code, stdout, and stderr', async () => {
    await withSandbox(async sandbox => {
      const ok = await sandbox.exec('echo hello');
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout.trim()).toBe('hello');

      const fail = await sandbox.exec('echo oops >&2; exit 3');
      expect(fail.exitCode).toBe(3);
      expect(fail.stderr.trim()).toBe('oops');
    });
  });

  it('writes and reads text and binary files', async () => {
    await withSandbox(async sandbox => {
      await sandbox.writeFile('notes/hello.txt', 'hi there');
      expect(await sandbox.readTextFile('notes/hello.txt')).toBe('hi there');

      const bytes = new Uint8Array([0, 1, 2, 250, 255]);
      await sandbox.writeFile('assets/blob.bin', bytes);
      expect(await sandbox.readFile('assets/blob.bin')).toEqual(bytes);
    });
  });

  it('returns null for missing files', async () => {
    await withSandbox(async sandbox => {
      expect(await sandbox.readFile('nope.bin')).toBeNull();
      expect(await sandbox.readTextFile('nope.txt')).toBeNull();
    });
  });

  it('removes files and directories', async () => {
    await withSandbox(async sandbox => {
      await sandbox.writeFile('dir/a.txt', 'a');
      await sandbox.remove('dir/a.txt');
      expect(await sandbox.readTextFile('dir/a.txt')).toBeNull();

      await sandbox.writeFile('tree/nested/b.txt', 'b');
      await sandbox.remove('tree');
      expect(await sandbox.readTextFile('tree/nested/b.txt')).toBeNull();

      // removing a missing path is a no-op
      await expect(sandbox.remove('gone')).resolves.toBeUndefined();
    });
  });

  it('rejects when rm fails', async () => {
    const base = createSandboxProvider({ type: 'virtual' });
    const session = await base.createSession();
    const run = session.run.bind(session);
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'readonly-custom',
      createSession: () =>
        Promise.resolve(
          new Proxy(session, {
            get(target, property, receiver) {
              if (property === 'run') {
                return (options: Parameters<typeof run>[0]) =>
                  options.command.startsWith('rm ')
                    ? Promise.resolve({
                        exitCode: 1,
                        stdout: '',
                        stderr: 'rm: cannot remove: Permission denied',
                      })
                    : run(options);
              }
              const value = Reflect.get(target, property, receiver) as unknown;
              return typeof value === 'function'
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
            },
          }),
        ),
    };

    const sandbox = await createSandbox({ type: 'custom', provider });
    try {
      await sandbox.writeFile('locked.txt', 'keep');
      await expect(sandbox.remove('locked.txt')).rejects.toThrow(
        /exit code 1.*Permission denied/,
      );
      expect(await sandbox.readTextFile('locked.txt')).toBe('keep');
    } finally {
      await sandbox.destroy();
    }
  });

  it('exposes lock as an opt-in mutex that serializes by key', async () => {
    await withSandbox(async sandbox => {
      const order: string[] = [];
      const first = sandbox.lock('k', async () => {
        order.push('a-start');
        await new Promise(resolve => setTimeout(resolve, 20));
        order.push('a-end');
      });
      const second = sandbox.lock('k', () => {
        order.push('b-start');
        order.push('b-end');
        return Promise.resolve();
      });
      await Promise.all([first, second]);
      expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
    });
  });

  it('keeps the lock chain alive after a rejection', async () => {
    await withSandbox(async sandbox => {
      await expect(
        sandbox.lock('k', () => Promise.reject(new Error('boom'))),
      ).rejects.toThrow('boom');
      await expect(
        sandbox.lock('k', () => Promise.resolve('recovered')),
      ).resolves.toBe('recovered');
    });
  });
});

describe('agent reuse', () => {
  it('reuses the session without stopping or destroying it', async () => {
    await withSandbox(async sandbox => {
      const internals = getSandboxInternals(sandbox);
      if (!internals) throw new Error('expected sandbox internals');
      const provider = createReusedSandboxProvider(internals);
      const guarded = await provider.createSession();

      // The guarded session shares the underlying workspace: a write into the
      // handle's workdir is visible through the handle's relative-path API...
      await guarded.writeTextFile({
        path: `${guarded.defaultWorkingDirectory}/pi-${internals.sessionToken}/shared.txt`,
        content: 'from agent',
      });
      // ...and cleanup calls are no-ops, so the caller keeps ownership.
      await guarded.stop();
      await guarded.destroy();

      const alive = await sandbox.exec('echo alive');
      expect(alive.exitCode).toBe(0);
      expect(alive.stdout.trim()).toBe('alive');
      expect(await sandbox.readTextFile('shared.txt')).toBe('from agent');
    });
  });

  it('reuses a session whose getters read private fields', async () => {
    const base = await createSandboxProvider({
      type: 'virtual',
    }).createSession();
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'private-custom',
      createSession: () => Promise.resolve(new PrivateFieldSession(base)),
    };

    const sandbox = await createSandbox({ type: 'custom', provider });
    try {
      const internals = getSandboxInternals(sandbox);
      if (!internals) throw new Error('expected sandbox internals');
      const reused =
        await createReusedSandboxProvider(internals).createSession();
      expect(reused.defaultWorkingDirectory).toBe(base.defaultWorkingDirectory);
      expect('restricted' in reused).toBe(true);
      expect('setNetworkPolicy' in reused).toBe('setNetworkPolicy' in base);
      await reused.writeTextFile({
        path: `${reused.defaultWorkingDirectory}/${HARNESS_ID}-${internals.sessionToken}/shared.txt`,
        content: 'from agent',
      });
      expect(await sandbox.readTextFile('shared.txt')).toBe('from agent');
    } finally {
      await sandbox.destroy();
    }
  });

  it('neutralizes stop and destroy on a frozen session', async () => {
    const base = await createSandboxProvider({
      type: 'virtual',
    }).createSession();
    const stop = vi.fn(() => base.stop());
    const destroy = vi.fn(() => base.destroy());
    const frozen = Object.freeze(
      Object.assign(new PrivateFieldSession(base), { stop, destroy }),
    );
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'frozen-custom',
      createSession: () => Promise.resolve(frozen),
    };

    const sandbox = await createSandbox({ type: 'custom', provider });
    try {
      const internals = getSandboxInternals(sandbox);
      if (!internals) throw new Error('expected sandbox internals');
      const reused =
        await createReusedSandboxProvider(internals).createSession();
      await reused.stop();
      await reused.destroy();
      expect(stop).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
      expect((await reused.run({ command: 'echo alive' })).stdout.trim()).toBe(
        'alive',
      );
    } finally {
      await sandbox.destroy();
    }
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('reuses a session that exposes its members only through Proxy traps', async () => {
    const base = await createSandboxProvider({
      type: 'virtual',
    }).createSession();
    const stop = vi.fn(() => base.stop());
    const destroy = vi.fn(() => base.destroy());
    const session = new Proxy({} as HarnessV1NetworkSandboxSession, {
      get(_target, property) {
        if (property === 'stop') return stop;
        if (property === 'destroy') return destroy;
        const value = Reflect.get(base, property) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(base)
          : value;
      },
      has(_target, property) {
        return property in base;
      },
    });
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'proxy-custom',
      createSession: () => Promise.resolve(session),
    };

    const sandbox = await createSandbox({ type: 'custom', provider });
    try {
      const internals = getSandboxInternals(sandbox);
      if (!internals) throw new Error('expected sandbox internals');
      const reused =
        await createReusedSandboxProvider(internals).createSession();
      expect(reused.defaultWorkingDirectory).toBe(base.defaultWorkingDirectory);
      expect('restricted' in reused).toBe(true);
      expect('setNetworkPolicy' in reused).toBe('setNetworkPolicy' in base);
      expect((await reused.run({ command: 'echo alive' })).stdout.trim()).toBe(
        'alive',
      );
      await reused.stop();
      await reused.destroy();
      expect(stop).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      await sandbox.destroy();
    }
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('does not expose reuse state for foreign objects', () => {
    expect(getSandboxInternals(undefined)).toBeUndefined();
    expect(getSandboxInternals({ id: 'x' })).toBeUndefined();
    expect(getSandboxInternals('virtual')).toBeUndefined();
  });
});

describe('snapshot and restoreSandbox', () => {
  it('captures workspace files as a serializable snapshot', async () => {
    await withSandbox(async sandbox => {
      await sandbox.writeFile('a.txt', 'alpha');
      await sandbox.writeFile('nested/b.bin', new Uint8Array([1, 2, 3]));

      // Internal agent journal files must never leak into snapshots.
      await sandbox.writeFile('.pi-sessions/journal.jsonl', 'internal');

      const snapshot = await sandbox.snapshot();
      expect(snapshot.version).toBe(1);
      expect(snapshot.files.map(file => file.path)).toEqual([
        'a.txt',
        'nested/b.bin',
      ]);
      // round-trips through JSON without loss
      expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
    });
  });

  it('captures an empty workspace', async () => {
    await withSandbox(async sandbox => {
      expect(await sandbox.snapshot()).toEqual({ version: 1, files: [] });
    });
  });

  it('round-trips file names with surrounding whitespace and newlines', async () => {
    const names = ['notes.txt', 'notes.txt ', ' notes.txt', 'multi\nline.txt'];
    const source = await createVirtualSandbox();
    let snapshot;
    try {
      for (const name of names) await source.writeFile(name, `content:${name}`);
      snapshot = await source.snapshot();
    } finally {
      await source.destroy();
    }
    expect(snapshot.files.map(file => file.path)).toEqual([...names].sort());

    const restored = await restoreSandbox(snapshot);
    try {
      for (const name of names) {
        expect(await restored.readTextFile(name)).toBe(`content:${name}`);
      }
    } finally {
      await restored.destroy();
    }
  });

  describe('on a custom provider', () => {
    type Session = Awaited<ReturnType<SandboxProvider['createSession']>>;
    type Read = Session['readBinaryFile'];

    /** A handle whose reads go through `onRead`, with the peak of reads at once. */
    async function createObservedSandbox(
      onRead: (input: Parameters<Read>[0], read: Read) => ReturnType<Read>,
      options: { maxConcurrentFileCalls?: number } = {
        maxConcurrentFileCalls: 16,
      },
    ) {
      const reads = { inFlight: 0, peak: 0, paths: [] as string[] };
      const base = createSandboxProvider({ type: 'virtual' });
      const sandbox = await createSandbox({
        type: 'custom',
        ...options,
        provider: {
          specificationVersion: 'harness-sandbox-v1',
          providerId: 'observed',
          createSession: async sessionOptions => {
            const session = await base.createSession(sessionOptions);
            const read = session.readBinaryFile.bind(session);
            return new Proxy(session, {
              get(target, property) {
                if (property === 'readBinaryFile') {
                  return async (input: Parameters<Read>[0]) => {
                    reads.paths.push(path.posix.basename(input.path));
                    reads.inFlight += 1;
                    reads.peak = Math.max(reads.peak, reads.inFlight);
                    try {
                      await new Promise(resolve => setTimeout(resolve, 2));
                      return await onRead(input, read);
                    } finally {
                      reads.inFlight -= 1;
                    }
                  };
                }
                const value = Reflect.get(target, property, target) as unknown;
                return typeof value === 'function'
                  ? (value as (...args: unknown[]) => unknown).bind(target)
                  : value;
              },
            });
          },
        },
      });
      return { sandbox, reads };
    }

    const names = Array.from(
      { length: 40 },
      (_, index) => `f${String(index).padStart(2, '0')}.txt`,
    );
    const snapshotOf = (paths: string[]) => ({
      version: 1,
      files: paths.map(name => ({
        path: name,
        data: Buffer.from(name).toString('base64'),
      })),
    });

    it.each([
      [undefined, 1],
      [16, 16],
      [3, 3],
    ])(
      'reads files in path order with maxConcurrentFileCalls %s, %i at once',
      async (maxConcurrentFileCalls, peak) => {
        const { sandbox, reads } = await createObservedSandbox(
          (input, read) => read(input),
          maxConcurrentFileCalls === undefined
            ? {}
            : { maxConcurrentFileCalls },
        );
        try {
          for (const name of [...names].reverse()) {
            await sandbox.writeFile(name, name);
          }
          expect(await sandbox.snapshot()).toEqual(snapshotOf(names));
          expect(reads.peak).toBe(peak);
        } finally {
          await sandbox.destroy();
        }
      },
    );

    it('leaves out a file that disappears and captures an empty workspace', async () => {
      const { sandbox } = await createObservedSandbox((input, read) =>
        input.path.endsWith('f05.txt') ? Promise.resolve(null) : read(input),
      );
      try {
        expect(await sandbox.snapshot()).toEqual(snapshotOf([]));
        for (const name of names) await sandbox.writeFile(name, name);
        expect(await sandbox.snapshot()).toEqual(
          snapshotOf(names.filter(name => name !== 'f05.txt')),
        );
      } finally {
        await sandbox.destroy();
      }
    });

    it('rejects with a failed read once no read is in flight', async () => {
      const { sandbox, reads } = await createObservedSandbox((input, read) =>
        input.path.endsWith('f05.txt')
          ? Promise.reject(new Error('connection lost'))
          : read(input),
      );
      try {
        for (const name of names) await sandbox.writeFile(name, name);
        await expect(sandbox.snapshot()).rejects.toThrow('connection lost');
        expect(reads.inFlight).toBe(0);
        expect(reads.paths.length).toBeLessThan(names.length);
      } finally {
        await sandbox.destroy();
      }
    });

    it('reads files above 1 MiB one at a time', async () => {
      const largeInFlight = { now: 0, peak: 0 };
      const { sandbox } = await createObservedSandbox(async (input, read) => {
        const isLarge = input.path.endsWith('.bin');
        if (isLarge) largeInFlight.now += 1;
        largeInFlight.peak = Math.max(largeInFlight.peak, largeInFlight.now);
        await new Promise(resolve => setTimeout(resolve, 2));
        if (isLarge) largeInFlight.now -= 1;
        return read(input);
      });
      try {
        const large = ['a.bin', 'm.bin', 'z.bin'];
        for (const name of large) {
          await sandbox.writeFile(name, new Uint8Array(1024 * 1024 + 1));
        }
        for (const name of names) await sandbox.writeFile(name, name);
        const { files } = await sandbox.snapshot();
        expect(files.map(file => file.path)).toEqual(
          [...names, ...large].sort(),
        );
        expect(files[0]?.data).toHaveLength(1_398_104);
        expect(largeInFlight.peak).toBe(1);
      } finally {
        await sandbox.destroy();
      }
    });
  });

  it('rejects when the file listing fails', async () => {
    const base = createSandboxProvider({ type: 'virtual' });
    const session = await base.createSession();
    const run = session.run.bind(session);
    let listing = { exitCode: 127, stdout: '', stderr: 'find: not found' };
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'no-find-custom',
      createSession: () =>
        Promise.resolve(
          new Proxy(session, {
            get(target, property, receiver) {
              if (property === 'run') {
                return (options: Parameters<typeof run>[0]) =>
                  options.command.startsWith('find ')
                    ? Promise.resolve(listing)
                    : run(options);
              }
              const value = Reflect.get(target, property, receiver) as unknown;
              return typeof value === 'function'
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
            },
          }),
        ),
    };

    const sandbox = await createSandbox({ type: 'custom', provider });
    try {
      await sandbox.writeFile('a.txt', 'alpha');
      await expect(sandbox.snapshot()).rejects.toThrow(
        /exit code 127.*find: not found/,
      );

      listing = {
        exitCode: 1,
        stdout: './a.txt\0',
        stderr: 'find: ./locked: Permission denied',
      };
      await expect(sandbox.snapshot()).rejects.toThrow(
        /exit code 1.*Permission denied/,
      );
    } finally {
      await sandbox.destroy();
    }
  });

  it('restores a snapshot into a fresh sandbox', async () => {
    const source = await createVirtualSandbox();
    let snapshot;
    try {
      await source.writeFile('src/index.ts', 'export const x = 1;\n');
      await source.writeFile(
        'data/blob.bin',
        new Uint8Array([9, 8, 7, 0, 255]),
      );
      snapshot = await source.snapshot();
    } finally {
      await source.destroy();
    }

    const restored = await restoreSandbox(snapshot);
    try {
      expect(await restored.readTextFile('src/index.ts')).toBe(
        'export const x = 1;\n',
      );
      expect(await restored.readFile('data/blob.bin')).toEqual(
        new Uint8Array([9, 8, 7, 0, 255]),
      );
    } finally {
      await restored.destroy();
    }
  });

  it('rejects hostile or malformed snapshots before creating anything', async () => {
    const data = Buffer.from('x').toString('base64');
    await expect(
      restoreSandbox({ version: 1, files: [{ path: '../escape.txt', data }] }),
    ).rejects.toThrow(InvalidOptionError);
    await expect(
      restoreSandbox({ version: 1, files: [{ path: '/etc/passwd', data }] }),
    ).rejects.toThrow(InvalidOptionError);
    await expect(
      restoreSandbox({
        version: 1,
        files: [
          { path: 'a.txt', data },
          { path: './a.txt', data },
        ],
      }),
    ).rejects.toThrow(/duplicate path/);
    await expect(
      restoreSandbox({
        version: 1,
        files: [{ path: 'a.txt', data: 'not base64!!' }],
      }),
    ).rejects.toThrow(/invalid base64/);
    await expect(
      restoreSandbox({ version: 2, files: [] } as never),
    ).rejects.toThrow(/version 1/);
  });
});

describe('path containment', () => {
  it('rejects paths that escape the workspace', async () => {
    await withSandbox(async sandbox => {
      await expect(sandbox.readFile('../outside.txt')).rejects.toThrow(
        InvalidOptionError,
      );
      await expect(sandbox.readTextFile('/etc/passwd')).rejects.toThrow(
        InvalidOptionError,
      );
      await expect(sandbox.writeFile('../../evil.sh', 'x')).rejects.toThrow(
        InvalidOptionError,
      );
      await expect(sandbox.remove('..')).rejects.toThrow(InvalidOptionError);
      await expect(sandbox.remove('a/../../b')).rejects.toThrow(
        InvalidOptionError,
      );
    });
  });
});

describe('destroyed lifecycle', () => {
  it('rejects operations on a destroyed handle and stays idempotent', async () => {
    const sandbox = await createVirtualSandbox();
    await sandbox.writeFile('a.txt', 'alpha');

    await Promise.all([sandbox.destroy(), sandbox.destroy()]);
    await sandbox.destroy();

    await expect(sandbox.exec('echo hi')).rejects.toThrow(/destroyed/);
    await expect(sandbox.readFile('a.txt')).rejects.toThrow(/destroyed/);
    await expect(sandbox.writeFile('b.txt', 'x')).rejects.toThrow(/destroyed/);
    await expect(sandbox.snapshot()).rejects.toThrow(/destroyed/);
    await expect(sandbox.lock('k', () => Promise.resolve())).rejects.toThrow(
      /destroyed/,
    );
    expect(getSandboxInternals(sandbox)).toBeUndefined();
  });

  it('fails lock callbacks queued before destroy', async () => {
    const sandbox = await createVirtualSandbox();
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let started!: () => void;
    const firstStarted = new Promise<void>(resolve => (started = resolve));

    const first = sandbox.lock('k', () => {
      started();
      return gate;
    });
    const second = sandbox.lock('k', () => {
      entered = true;
      return Promise.resolve();
    });

    await firstStarted;
    const destroyed = sandbox.destroy();
    release();
    await first;
    await expect(second).rejects.toThrow(/destroyed/);
    expect(entered).toBe(false);
    await destroyed;
  });
});
