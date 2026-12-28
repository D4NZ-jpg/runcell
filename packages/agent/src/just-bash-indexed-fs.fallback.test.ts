import { describe, expect, it, vi } from 'vitest';
import { Bash, InMemoryFs } from 'just-bash';
import {
  IndexedInMemoryFs,
  verifyUpstreamShape,
} from './just-bash-indexed-fs.js';

// Simulates an upstream release whose InMemoryFs constructor leaves `data`
// in a shape we do not understand. The tamper runs inside `super()`, i.e.
// before IndexedInMemoryFs inspects the map, which is exactly when a real
// shape change would show up.
const upstream = vi.hoisted(() => ({
  tamper: undefined as ((internals: { data: unknown }) => void) | undefined,
}));

vi.mock('just-bash', async importOriginal => {
  const actual = await importOriginal<typeof import('just-bash')>();
  class TamperedInMemoryFs extends actual.InMemoryFs {
    constructor(...args: ConstructorParameters<typeof actual.InMemoryFs>) {
      super(...args);
      upstream.tamper?.(this as unknown as { data: unknown });
    }
  }
  return { ...actual, InMemoryFs: TamperedInMemoryFs };
});

const initialFiles = {
  '/w/src/a/one.txt': 'one',
  '/w/src/a/b/two.txt': 'two',
  '/w/docs/readme.md': '# hi',
};

const script = [
  'find / | sort',
  'mkdir -p /w/new/deep && printf x > /w/new/deep/f.txt',
  'mv /w/src/a /w/new/moved',
  'ln -s /w/new /w/link',
  'ls -R /w',
  'ls /w/link',
  'rm -r /w/new/moved',
  'find / | sort',
];

async function runScript(bash: Bash): Promise<string[]> {
  const transcript: string[] = [];
  for (const command of script) {
    const { stdout, stderr, exitCode } = await bash.exec(command);
    transcript.push(`$ ${command}\n${stdout}${stderr}[${exitCode}]`);
  }
  return transcript;
}

function dataOf(fs: InMemoryFs): unknown {
  return (fs as unknown as { data: unknown }).data;
}

function setData(fs: InMemoryFs, data: unknown): void {
  (fs as unknown as { data: unknown }).data = data;
}

/** Stock and indexed must produce the same transcript and listings. */
async function expectIdenticalBehaviour(
  stock: InMemoryFs,
  indexed: IndexedInMemoryFs,
): Promise<void> {
  expect(await indexed.readdirWithFileTypes('/w')).toEqual(
    await stock.readdirWithFileTypes('/w'),
  );
  expect(await runScript(new Bash({ fs: indexed }))).toEqual(
    await runScript(new Bash({ fs: stock })),
  );
}

describe('IndexedInMemoryFs fallback', { timeout: 60_000 }, () => {
  it('describes the shapes it refuses to index', () => {
    const node: unknown = { type: 'file', content: 'x', mode: 420 };
    const root: unknown = { type: 'directory', mode: 493 };
    const shape = (entries: [unknown, unknown][]) =>
      verifyUpstreamShape(new Map(entries));
    expect(shape([['/', root]])).toBeUndefined();
    expect(verifyUpstreamShape({ '/': root })).toBe('data is not a Map');
    expect(
      verifyUpstreamShape(new (class extends Map<unknown, unknown> {})()),
    ).toBe('data is not a plain Map');
    expect(shape([['/', node]])).toBe('root is not a directory');
    expect(shape([])).toBe('root is not a directory');
    expect(
      shape([
        ['/', root],
        ['/s', { type: 'socket' }],
      ]),
    ).toBe('node at /s has unknown type "socket"');
    expect(
      shape([
        ['/', root],
        ['/l', { type: 'symlink', target: 42 }],
      ]),
    ).toBe('symlink at /l has no string target');
    expect(
      shape([
        ['/', root],
        ['w/f', node],
      ]),
    ).toBe('key "w/f" is not a normalized absolute path');
  });

  it('falls back to stock behaviour with identical output and warns once per process', async () => {
    const emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    try {
      // 1. A node with an unknown type.
      upstream.tamper = ({ data }) => {
        (data as Map<string, unknown>).set('/w/sock', {
          type: 'socket',
          mode: 420,
          mtime: new Date(),
        });
      };
      const stock = new InMemoryFs(initialFiles);
      const indexed = new IndexedInMemoryFs(initialFiles);
      expect(emitWarning).toHaveBeenCalledTimes(1);
      expect(emitWarning).toHaveBeenCalledWith(
        expect.stringContaining('node at /w/sock has unknown type "socket"'),
        { code: 'RUNCELL_INDEXED_FS_FALLBACK' },
      );
      expect(Object.getPrototypeOf(dataOf(indexed))).toBe(Map.prototype);
      await expectIdenticalBehaviour(stock, indexed);

      // 2. `data` replaced by a plain object. Stock InMemoryFs is itself
      // broken by this, so put a plain Map back on both sides afterwards and
      // check the indexed instance keeps running the stock code on it.
      upstream.tamper = internals => {
        internals.data = Object.fromEntries(
          internals.data as Map<string, unknown>,
        );
      };
      const stock2 = new InMemoryFs(initialFiles);
      const indexed2 = new IndexedInMemoryFs(initialFiles);
      for (const fs of [stock2, indexed2]) {
        setData(fs, new Map(Object.entries(dataOf(fs) as object)));
      }
      await expectIdenticalBehaviour(stock2, indexed2);

      // Only the first fallback in the process warns.
      expect(emitWarning).toHaveBeenCalledTimes(1);
    } finally {
      upstream.tamper = undefined;
      emitWarning.mockRestore();
    }
  });
});

describe('virtual sandbox provider', () => {
  it('loads the indexed filesystem with the first session, and still warns once on a changed upstream', async () => {
    vi.resetModules();
    const loaded = vi.fn();
    vi.doMock('./just-bash-indexed-fs.js', async importOriginal => {
      loaded();
      return importOriginal();
    });
    const emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    upstream.tamper = ({ data }) => {
      (data as Map<string, unknown>).set('/sock', { type: 'socket' });
    };
    try {
      const { createVirtualSandboxProvider } = await import('./sandbox.js');
      const provider = createVirtualSandboxProvider();
      expect(loaded).not.toHaveBeenCalled();

      for (let turn = 0; turn < 2; turn += 1) {
        const session = await provider.createSession();
        await expect(
          session.run({
            command: 'mkdir -p /w/a && echo hi > /w/a/f && find /w -type f',
          }),
        ).resolves.toMatchObject({ exitCode: 0, stdout: '/w/a/f\n' });
        await session.stop();
      }
      expect(loaded).toHaveBeenCalledTimes(1);
      const warnings = emitWarning.mock.calls.filter(
        ([, options]) => options?.code === 'RUNCELL_INDEXED_FS_FALLBACK',
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.[0]).toContain('node at /sock has unknown type');
    } finally {
      upstream.tamper = undefined;
      emitWarning.mockRestore();
      vi.doUnmock('./just-bash-indexed-fs.js');
      vi.resetModules();
    }
  }, 60_000);
});
