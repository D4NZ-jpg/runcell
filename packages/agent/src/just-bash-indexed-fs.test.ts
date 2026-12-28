import { describe, expect, it, vi } from 'vitest';
import { createJustBashNetworkSandboxSession } from '@ai-sdk/sandbox-just-bash';
import { Bash, InMemoryFs } from 'just-bash';
import { IndexedInMemoryFs } from './just-bash-indexed-fs.js';
import { createVirtualSandbox, restoreSandbox } from './sandbox-handle.js';
import { createVirtualSandboxProvider } from './sandbox.js';

// Pass-through spy so the wiring test can see what the provider hands to
// just-bash while every other test still runs the real implementation.
vi.mock('@ai-sdk/sandbox-just-bash', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@ai-sdk/sandbox-just-bash')>();
  return {
    ...actual,
    createJustBashNetworkSandboxSession: vi.fn(
      actual.createJustBashNetworkSandboxSession,
    ),
  };
});

type Settled<T> = { value: T } | { error: string };

type Dirent = Awaited<ReturnType<InMemoryFs['readdirWithFileTypes']>>;

/** What a from-scratch index of the current paths would list per directory. */
async function rebuildListing(fs: InMemoryFs): Promise<Record<string, Dirent>> {
  const listing: Record<string, Dirent> = {};
  for (const path of fs.getAllPaths()) {
    const stat = await fs.lstat(path);
    if (stat.isDirectory) listing[path] ??= [];
    if (path === '/') continue;
    const slash = path.lastIndexOf('/');
    const parent = slash === 0 ? '/' : path.slice(0, slash);
    (listing[parent] ??= []).push({
      name: path.slice(slash + 1),
      isFile: stat.isFile,
      isDirectory: stat.isDirectory,
      isSymbolicLink: stat.isSymbolicLink,
    });
  }
  for (const entries of Object.values(listing)) {
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  return listing;
}

async function indexedListing(fs: InMemoryFs): Promise<Record<string, Dirent>> {
  const listing: Record<string, Dirent> = {};
  for (const path of fs.getAllPaths()) {
    if ((await fs.lstat(path)).isDirectory) {
      listing[path] = await fs.readdirWithFileTypes(path);
    }
  }
  return listing;
}

async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { value: await promise };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** mulberry32: a tiny seeded PRNG so a failing fuzz case is reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A small pool of overlapping paths so random operations collide, nest,
// overwrite and dangle often.
const fuzzNames = ['a', 'b', 'c', 'd'];
const fuzzPaths = fuzzNames.flatMap(one => [
  `/w/${one}`,
  ...fuzzNames.flatMap(two => [
    `/w/${one}/${two}`,
    ...fuzzNames.map(three => `/w/${one}/${two}/${three}`),
  ]),
]);
const fuzzLinkTargets = [...fuzzPaths, 'a', 'b/c', '../a', '/w/missing'];

interface FuzzOp {
  label: string;
  run: (fs: InMemoryFs) => Promise<unknown>;
}

/** `existing` biases the choice so most operations hit live paths. */
function randomFuzzOp(
  random: () => number,
  existing: readonly string[],
): FuzzOp {
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(random() * items.length)];
    if (item === undefined) throw new Error('empty pool');
    return item;
  };
  const pickPath = () =>
    existing.length > 0 && random() < 0.7 ? pick(existing) : pick(fuzzPaths);
  const path = pickPath();
  const target = pick(fuzzLinkTargets);
  const create: FuzzOp[] = [
    {
      label: `mkdir -p ${path}`,
      run: fs => fs.mkdir(path, { recursive: true }),
    },
    { label: `write ${path}`, run: fs => fs.writeFile(path, 'x') },
    {
      label: `lazy write + read ${path}`,
      run: async fs => {
        fs.writeFileLazy(path, () => 'lazy');
        return settle(fs.readFile(path));
      },
    },
    { label: `ln -s ${target} ${path}`, run: fs => fs.symlink(target, path) },
  ];
  const kind = Math.floor(random() * 9);
  const createOp = create[kind];
  if (createOp) return createOp;
  if (kind === 4) {
    return {
      label: `rm -r ${path}`,
      run: fs => fs.rm(path, { recursive: true }),
    };
  }
  if (kind === 5) return { label: `rmdir ${path}`, run: fs => fs.rm(path) };
  if (kind === 6) {
    const other = pick(create.slice(0, 3)); // anything but another symlink
    return {
      label: `rm -rf ${path} && ${other.label}`,
      run: async fs => {
        await fs.rm(path, { recursive: true, force: true });
        return other.run(fs);
      },
    };
  }
  // mv / cp: upstream recurses forever when the destination is inside the
  // source (stock and indexed alike), so pick a destination outside it.
  let dest = pickPath();
  while (dest === path || dest.startsWith(`${path}/`)) dest = pickPath();
  return kind === 7
    ? { label: `mv ${path} ${dest}`, run: fs => fs.mv(path, dest) }
    : {
        label: `cp -r ${path} ${dest}`,
        run: fs => fs.cp(path, dest, { recursive: true }),
      };
}

const initialFiles = {
  '/w/src/a/one.txt': 'one',
  '/w/src/a/b/two.txt': 'two',
  '/w/src/c/three.txt': 'three',
  '/w/docs/readme.md': '# hi',
};

// Mutations interleaved with tree walks, so every walk sees a fresh index.
const mutationScript = [
  'find /w | sort',
  'mkdir -p /w/src/d/e/f /w/tmp',
  'printf four > /w/src/d/e/f/four.txt',
  'printf five > /w/tmp/five.txt',
  'ls -R /w',
  'mv /w/src/c /w/docs/c',
  'mv /w/tmp/five.txt /w/src/five.txt',
  'find /w | sort',
  'rm -r /w/src/a/b',
  'rm /w/docs/readme.md',
  'ln -s /w/src /w/link',
  'ln -s a/one.txt /w/src/one-link',
  'ln -s /w/missing /w/dangling',
  'ln -s /w/loop2 /w/loop1',
  'ln -s /w/loop1 /w/loop2',
  'find /w | sort',
  'find -L /w -type f | sort',
  'find /w -type d | sort',
  'ls /w/link',
  'ls -R /w/link',
  'ls /w/src/one-link',
  'ls /w/dangling',
  'ls /w/loop1',
  'ls /w/missing',
  'ls /w/src/one.txt/x',
  'ls /w/src/five.txt',
  'rm -r /w/src',
  'find /w | sort',
  'ls -R /w',
  'rmdir /w/docs/c',
  'ls /w/docs',
  'cp -r /w/docs /w/docs-copy',
  'find /w | sort',
];

// just-bash lazy-loads a chunk per command, which is slow on a cold, loaded box.
describe('IndexedInMemoryFs', { timeout: 60_000 }, () => {
  it('matches stock InMemoryFs output for a mutation script', async () => {
    const stock = new Bash({ fs: new InMemoryFs(initialFiles) });
    const indexed = new Bash({ fs: new IndexedInMemoryFs(initialFiles) });

    for (const command of mutationScript) {
      const expected = await stock.exec(command);
      const actual = await indexed.exec(command);
      expect({ command, ...pick(actual) }).toEqual({
        command,
        ...pick(expected),
      });
    }
  });

  it('matches stock readdir results and errors on edge-case paths', async () => {
    const stock = new InMemoryFs(initialFiles);
    const indexed = new IndexedInMemoryFs(initialFiles);
    for (const fs of [stock, indexed]) {
      await fs.symlink('/w/src', '/w/link');
      await fs.symlink('/w/src/a/one.txt', '/w/file-link');
      await fs.symlink('/w/missing', '/w/dangling');
      await fs.symlink('/w/loop2', '/w/loop1');
      await fs.symlink('/w/loop1', '/w/loop2');
    }

    const paths = [
      '/',
      '',
      '/w',
      '/w/',
      'w/src',
      '/w/../w/./src//a',
      '/w/link',
      '/w/link/a',
      '/w/file-link',
      '/w/dangling',
      '/w/loop1',
      '/w/src/a/one.txt',
      '/w/src/a/one.txt/x',
      '/nope',
      '/w/src\0',
    ];
    for (const path of paths) {
      expect({
        path,
        withTypes: await settle(indexed.readdirWithFileTypes(path)),
        names: await settle(indexed.readdir(path)),
      }).toEqual({
        path,
        withTypes: await settle(stock.readdirWithFileTypes(path)),
        names: await settle(stock.readdir(path)),
      });
    }
  });

  it('keeps the index equal to a full rebuild through every mutation path', async () => {
    const fs = new IndexedInMemoryFs(initialFiles);
    const bash = new Bash({ fs });
    const steps = [
      'mkdir -p /w/new/deep/er',
      'printf x > /w/new/deep/er/f.txt',
      'cp -r /w/src /w/copy',
      'mv /w/copy/a /w/new/moved',
      'mv /w/new/deep/er/f.txt /w/new/renamed.txt',
      'rm -r /w/src/a',
      'rm /w/docs/readme.md',
      'ln -s /w/new /w/link',
      // same path, different node type: file -> directory -> symlink -> file
      'rm /w/new/renamed.txt && mkdir /w/new/renamed.txt',
      'rm -r /w/new/renamed.txt && ln -s /w/docs /w/new/renamed.txt',
      'rm -r /w/new/renamed.txt && printf y > /w/new/renamed.txt',
      'rmdir /w/new/deep/er',
    ];
    for (const step of steps) {
      const result = await bash.exec(step);
      expect({
        step,
        exitCode: result.exitCode,
        stderr: result.stderr,
      }).toEqual({
        step,
        exitCode: 0,
        stderr: '',
      });
      expect(await indexedListing(fs)).toEqual(await rebuildListing(fs));
    }

    // Lazy entries are materialized by replacing the node on first read.
    fs.writeFileLazy('/w/new/lazy.txt', () => 'lazy');
    expect(await fs.readFile('/w/new/lazy.txt')).toBe('lazy');
    expect(await indexedListing(fs)).toEqual(await rebuildListing(fs));

    // Upstream never calls `clear`, but the index must survive it too.
    const internals = fs as unknown as { data: Map<string, unknown> };
    const root = internals.data.get('/');
    internals.data.clear();
    internals.data.set('/', root);
    await fs.mkdir('/fresh');
    expect(await indexedListing(fs)).toEqual(await rebuildListing(fs));
    expect(await fs.readdir('/')).toEqual(['fresh']);
  });

  it('matches stock output for random mutation sequences', async () => {
    const sequences = 300;
    const opsPerSequence = 12;
    const seedFiles = { '/w/a/b/one.txt': 'one', '/w/c/two.txt': 'two' };
    // One pair for all sequences (a Bash instance costs ~5 ms to build);
    // every sequence starts by wiping /w, which is itself a mutation path.
    const stock = new InMemoryFs();
    const indexed = new IndexedInMemoryFs();
    const stockBash = new Bash({ fs: stock });
    const indexedBash = new Bash({ fs: indexed });
    for (let seed = 1; seed <= sequences; seed++) {
      const random = seededRandom(seed);
      for (const fs of [stock, indexed]) {
        await fs.rm('/w', { recursive: true, force: true });
        for (const [path, content] of Object.entries(seedFiles)) {
          await fs.writeFile(path, content);
        }
      }
      const log: string[] = [];
      for (let i = 0; i < opsPerSequence; i++) {
        const existing = stock
          .getAllPaths()
          .filter(path => path.startsWith('/w/'))
          .sort();
        const op = randomFuzzOp(random, existing);
        log.push(op.label);
        const expected = await settle(op.run(stock));
        const actual = await settle(op.run(indexed));
        expect({ seed, log, result: actual }).toEqual({
          seed,
          log,
          result: expected,
        });
      }

      for (const path of ['/', '/w', ...fuzzPaths]) {
        expect({
          seed,
          log,
          path,
          withTypes: await settle(indexed.readdirWithFileTypes(path)),
          names: await settle(indexed.readdir(path)),
        }).toEqual({
          seed,
          log,
          path,
          withTypes: await settle(stock.readdirWithFileTypes(path)),
          names: await settle(stock.readdir(path)),
        });
      }
      // Shell walks cost a few ms each; every third sequence keeps the test
      // within budget while still covering find/ls over hundreds of trees.
      if (seed % 3 !== 0) continue;
      for (const command of ['find /', 'ls -R /']) {
        expect({
          seed,
          log,
          command,
          ...pick(await indexedBash.exec(command)),
        }).toEqual({
          seed,
          log,
          command,
          ...pick(await stockBash.exec(command)),
        });
      }
    }
  });

  // Shape changes at construction time are covered in
  // just-bash-indexed-fs.fallback.test.ts, which mocks just-bash.
  it('uses stock behaviour and warns once when the backing map is replaced', async () => {
    const emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    try {
      const fs = new IndexedInMemoryFs(initialFiles);
      expect(await fs.readdir('/w/src')).toEqual(['a', 'c']);
      expect(emitWarning).not.toHaveBeenCalled();

      // Simulate an upstream that replaced the map after construction; the
      // plain copy is no longer indexed, so readdir must take the stock path.
      const internals = fs as unknown as { data: Map<string, unknown> };
      internals.data = new Map(internals.data);
      await fs.mkdir('/w/src/z');
      expect(await fs.readdir('/w/src')).toEqual(['a', 'c', 'z']);
      await expect(fs.readdir('/nope')).rejects.toThrow(
        "ENOENT: no such file or directory, scandir '/nope'",
      );
      expect(emitWarning).toHaveBeenCalledTimes(1);
      expect(emitWarning).toHaveBeenCalledWith(
        expect.stringContaining('the data map was replaced after construction'),
        { code: 'RUNCELL_INDEXED_FS_FALLBACK' },
      );
    } finally {
      emitWarning.mockRestore();
    }
  });
});

describe('createVirtualSandboxProvider', { timeout: 60_000 }, () => {
  it('uses the indexed filesystem unless settings supply one', async () => {
    const createSession = vi.mocked(createJustBashNetworkSandboxSession);
    createSession.mockClear();

    await createVirtualSandboxProvider().createSession({ sessionId: 's1' });
    expect(createSession.mock.calls.at(-1)?.[0]?.fs).toBeInstanceOf(
      IndexedInMemoryFs,
    );

    const custom = new InMemoryFs();
    const settings = { fs: custom } as Parameters<
      typeof createVirtualSandboxProvider
    >[0];
    await createVirtualSandboxProvider(settings).createSession({
      sessionId: 's2',
    });
    expect(createSession.mock.calls.at(-1)?.[0]?.fs).toBe(custom);
  });

  it('round-trips a nested workspace through snapshot and restoreSandbox', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        `dir${i % 4}/sub${i % 3}/file${i}.txt`,
        `content ${i}`,
      ]),
    );
    const source = await createVirtualSandbox();
    let snapshot;
    try {
      for (const [path, content] of Object.entries(files)) {
        await source.writeFile(path, content);
      }
      snapshot = await source.snapshot();
    } finally {
      await source.destroy();
    }
    expect(snapshot.files.map(file => file.path).sort()).toEqual(
      Object.keys(files).sort(),
    );

    const restored = await restoreSandbox(snapshot);
    try {
      for (const [path, content] of Object.entries(files)) {
        expect(await restored.readTextFile(path)).toBe(content);
      }
      expect(await restored.snapshot()).toEqual(snapshot);
    } finally {
      await restored.destroy();
    }
  });
});

function pick({
  stdout,
  stderr,
  exitCode,
}: {
  stdout: string;
  stderr: string;
  exitCode: number;
}) {
  return { stdout, stderr, exitCode };
}
