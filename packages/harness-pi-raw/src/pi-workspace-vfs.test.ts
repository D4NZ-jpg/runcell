import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpath,
  realpathSync,
  rmSync,
  writeFileSync,
  promises as fsPromises,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PiWorkspaceVfs } from './pi-workspace-vfs';

let backingRoot: string;
let vfs: PiWorkspaceVfs;
const mountPoint = path.join(path.sep, 'vfs', 'pi', 'test-session');
// Captured before any mount: later tests see whatever the last unmount left.
const originalFsPromises = {
  mkdir: fsPromises.mkdir,
  readFile: fsPromises.readFile,
  writeFile: fsPromises.writeFile,
};

beforeEach(() => {
  backingRoot = mkdtempSync(path.join(tmpdir(), 'pi-vfs-'));
  vfs = new PiWorkspaceVfs();
});

afterEach(() => {
  vfs.unmount();
  rmSync(backingRoot, { recursive: true, force: true });
});

describe('PiWorkspaceVfs', () => {
  it('redirects names beginning with two dots without capturing parent paths', async () => {
    await fsPromises.mkdir(path.join(backingRoot, '..data'));
    writeFileSync(path.join(backingRoot, '..data', 'file'), 'content');
    vfs.mount(backingRoot, mountPoint);
    expect(readFileSync(path.join(mountPoint, '..data', 'file'), 'utf8')).toBe(
      'content',
    );
    expect(() =>
      readFileSync(path.join(mountPoint, '..', 'unmounted-file')),
    ).toThrow();
  });

  it('redirects writeFileSync against the logical mount to the backing root', () => {
    vfs.mount(backingRoot, mountPoint);
    writeFileSync(path.join(mountPoint, 'hello.txt'), 'hi');
    expect(readFileSync(path.join(backingRoot, 'hello.txt'), 'utf8')).toBe(
      'hi',
    );
  });

  it('redirects readFileSync against the logical mount', () => {
    vfs.mount(backingRoot, mountPoint);
    writeFileSync(path.join(backingRoot, 'src.txt'), 'content');
    expect(readFileSync(path.join(mountPoint, 'src.txt'), 'utf8')).toBe(
      'content',
    );
  });

  it('redirects existsSync', () => {
    vfs.mount(backingRoot, mountPoint);
    expect(existsSync(path.join(mountPoint, 'nope.txt'))).toBe(false);
    writeFileSync(path.join(backingRoot, 'real.txt'), 'x');
    expect(existsSync(path.join(mountPoint, 'real.txt'))).toBe(true);
  });

  it('redirects fs.promises.writeFile + readFile', async () => {
    vfs.mount(backingRoot, mountPoint);
    await fsPromises.writeFile(path.join(mountPoint, 'async.txt'), 'async');
    expect(readFileSync(path.join(backingRoot, 'async.txt'), 'utf8')).toBe(
      'async',
    );
    const back = await fsPromises.readFile(
      path.join(mountPoint, 'async.txt'),
      'utf8',
    );
    expect(back).toBe('async');
  });

  it('leaves non-mount paths untouched', () => {
    const unrelatedDir = mkdtempSync(path.join(tmpdir(), 'pi-vfs-unrelated-'));
    try {
      vfs.mount(backingRoot, mountPoint);
      const tmpFile = path.join(unrelatedDir, 'unrelated.txt');
      writeFileSync(tmpFile, 'real');
      expect(readFileSync(tmpFile, 'utf8')).toBe('real');
      expect(existsSync(path.join(backingRoot, 'unrelated.txt'))).toBe(false);
    } finally {
      rmSync(unrelatedDir, { recursive: true, force: true });
    }
  });

  it('restores patches after the last unmount', () => {
    const originalExists = (existsSync as Function).toString();
    vfs.mount(backingRoot, mountPoint);
    expect((existsSync as Function).toString()).not.toBe(originalExists);
    vfs.unmount();
    expect((existsSync as Function).toString()).toBe(originalExists);
  });

  it('restores the original fs.promises functions, not bound copies', () => {
    vfs.mount(backingRoot, mountPoint);
    expect(fsPromises.readFile).not.toBe(originalFsPromises.readFile);
    vfs.unmount();
    expect(fsPromises.mkdir).toBe(originalFsPromises.mkdir);
    expect(fsPromises.readFile).toBe(originalFsPromises.readFile);
    expect(fsPromises.writeFile).toBe(originalFsPromises.writeFile);
  });

  it('keeps callback realpath.native working for host and logical paths', async () => {
    const nativeBefore = realpath.native;
    vfs.mount(backingRoot, mountPoint);
    writeFileSync(path.join(backingRoot, 'linked.txt'), 'x');

    const hostResult = await new Promise<string>((resolve, reject) => {
      realpath.native(backingRoot, (error, resolved) =>
        error ? reject(error) : resolve(resolved),
      );
    });
    expect(hostResult).toBe(realpathSync.native(backingRoot));

    const logicalResult = await new Promise<string>((resolve, reject) => {
      realpath.native(path.join(mountPoint, 'linked.txt'), (error, resolved) =>
        error ? reject(error) : resolve(resolved),
      );
    });
    expect(logicalResult).toBe(path.join(mountPoint, 'linked.txt'));

    vfs.unmount();
    expect(realpath.native).toBe(nativeBefore);
  });

  it('supports multiple concurrent mounts with longest-prefix matching', () => {
    const otherBacking = mkdtempSync(path.join(tmpdir(), 'pi-vfs-other-'));
    const otherMount = path.join(
      path.sep,
      'vfs',
      'pi',
      'test-session',
      'nested',
    );
    const otherVfs = new PiWorkspaceVfs();
    try {
      vfs.mount(backingRoot, mountPoint);
      otherVfs.mount(otherBacking, otherMount);

      // The nested mount should win for paths under it.
      writeFileSync(path.join(otherMount, 'inner.txt'), 'nested');
      expect(readFileSync(path.join(otherBacking, 'inner.txt'), 'utf8')).toBe(
        'nested',
      );
      expect(existsSync(path.join(backingRoot, 'nested', 'inner.txt'))).toBe(
        false,
      );

      // The outer mount handles paths outside the nested mount.
      writeFileSync(path.join(mountPoint, 'outer.txt'), 'outer');
      expect(readFileSync(path.join(backingRoot, 'outer.txt'), 'utf8')).toBe(
        'outer',
      );
    } finally {
      otherVfs.unmount();
      rmSync(otherBacking, { recursive: true, force: true });
    }
  });

  it('reference-counts instances sharing one mount point', () => {
    const otherVfs = new PiWorkspaceVfs();
    vfs.mount(backingRoot, mountPoint);
    otherVfs.mount(backingRoot, mountPoint);

    // The first owner unmounting must not tear the mount down for the second.
    vfs.unmount();
    writeFileSync(path.join(mountPoint, 'still-here.txt'), 'alive');
    expect(readFileSync(path.join(backingRoot, 'still-here.txt'), 'utf8')).toBe(
      'alive',
    );

    otherVfs.unmount();
    expect(() =>
      readFileSync(path.join(mountPoint, 'still-here.txt')),
    ).toThrow();
  });

  it('rejects a shared mount point with a different backing root', () => {
    const otherBacking = mkdtempSync(path.join(tmpdir(), 'pi-vfs-other-'));
    const otherVfs = new PiWorkspaceVfs();
    try {
      vfs.mount(backingRoot, mountPoint);
      expect(() => otherVfs.mount(otherBacking, mountPoint)).toThrow(
        /already backed/,
      );
    } finally {
      otherVfs.unmount();
      rmSync(otherBacking, { recursive: true, force: true });
    }
  });
});
