/**
 * Pi VFS — global Node `fs` monkey-patch that redirects reads/writes against a
 * mount point (the session's sandbox working directory, e.g.
 * `/vercel/sandbox/<harnessId>-<sessionId>/...`) to a real backing directory on
 * the host. The mount point is a sandbox path that does not exist on the host,
 * so the redirect never shadows real host files.
 *
 * The mapping is process-global because Pi's upstream runtime reads and
 * writes through the shared `fs` module. Concurrent mounts are supported:
 * distinct mount points coexist, and instances that share a mount point (runs
 * sharing one caller-owned sandbox) reference-count the shared entry.
 *
 * Multi-instance invariants:
 * - Multiple `PiWorkspaceVfs` instances may stay mounted concurrently.
 * - Path routing uses longest-prefix matching, so distinct mount points must
 *   not overlap.
 * - Instances may share a mount point only with an identical backing root;
 *   the entry lives until its last owner unmounts.
 * - Extra `fs` patches stay installed while `mountedRoots.size > 0` and are
 *   restored only after the final unmount.
 * - Mount and unmount remain synchronous, so Node's single-threaded execution
 *   preserves patch/install ordering.
 *
 * Supported logical-path APIs:
 * - Sync: `existsSync`, `readFileSync`, `writeFileSync`, `mkdirSync`,
 *   `readdirSync`, `renameSync`, `rmSync`, `openSync`, `statSync`,
 *   `realpathSync` (+ `.native`).
 * - Callback: `mkdir`, `realpath` (+ `.native`), `stat`, `rmdir`, `utimes`,
 *   `writeFile`.
 * - Promises: `fs.promises.mkdir`, `fs.promises.readFile`,
 *   `fs.promises.writeFile`.
 *
 * Anything else is intentionally unsupported. If Pi starts using additional
 * `fs` APIs against logical roots, those call sites must be added here
 * deliberately with tests.
 */

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

type MountedRoot = {
  backingRoot: string;
  mountPoint: string;
  /** `mountPoint` with a trailing separator: the prefix of every path under it. */
  mountPrefix: string;
  refs: number;
};

type MountedPath = {
  mountedRoot: MountedRoot;
  /** Path relative to the mount point; empty for the mount point itself. */
  relativePath: string;
};

type WrappedRealpathSync = typeof fs.realpathSync & {
  native?: typeof fs.realpathSync.native;
};

type WrappedRealpath = typeof fs.realpath & {
  native?: typeof fs.realpath.native;
};

type Mutable<T> = {
  -readonly [K in keyof T]: T[K];
};

const mountedRoots = new Map<string, MountedRoot>();
/*
 * Longest common prefix of every live mount point. Every path under any mount
 * starts with it, so a path that does not can skip the per-mount scan. Pi's
 * resource scan makes thousands of `fs` calls per session, almost all of them
 * against the real host filesystem (`~/.pi`, `~/.agents`, `node_modules`), and
 * the patched `fs` sees every one of them for every live session.
 */
let mountPointsCommonPrefix = '';
const mutableFs = fs as Mutable<typeof fs>;
const mutableFsPromises = fs.promises as Mutable<typeof fs.promises>;

const originalFsSyncMethods = {
  existsSync: fs.existsSync,
  mkdirSync: fs.mkdirSync,
  openSync: fs.openSync,
  readFileSync: fs.readFileSync,
  readdirSync: fs.readdirSync,
  realpathSync: fs.realpathSync,
  renameSync: fs.renameSync,
  rmSync: fs.rmSync,
  statSync: fs.statSync,
  writeFileSync: fs.writeFileSync,
};

const originalFsCallbackMethods = {
  mkdir: fs.mkdir,
  realpath: fs.realpath,
  rmdir: fs.rmdir,
  stat: fs.stat,
  utimes: fs.utimes,
  writeFile: fs.writeFile,
};

// Unbound, so the last unmount restores the exact functions it found.
const originalFsPromises = {
  mkdir: fs.promises.mkdir,
  readFile: fs.promises.readFile,
  writeFile: fs.promises.writeFile,
};

function updateMountPointsCommonPrefix(): void {
  let prefix: string | undefined;
  for (const { mountPoint } of mountedRoots.values()) {
    if (prefix === undefined) {
      prefix = mountPoint;
      continue;
    }
    let length = 0;
    while (
      length < prefix.length &&
      length < mountPoint.length &&
      prefix.charCodeAt(length) === mountPoint.charCodeAt(length)
    ) {
      length += 1;
    }
    prefix = prefix.slice(0, length);
  }
  mountPointsCommonPrefix = prefix ?? '';
}

function isInsidePath(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/*
 * Matches a separator followed by an empty, `.`, or `..` segment (including a
 * trailing separator), i.e. anything `path.normalize` would rewrite. A POSIX
 * absolute path without such a segment is already normalised and can be
 * compared against the mount points as a plain string.
 */
const UNNORMALIZED_POSIX_SEGMENT = /\/(?:\.{1,2})?(?:\/|$)/;
const POSIX_SEPARATORS = path.sep === '/';

function resolveAbsolutePath(inputPath: string): string {
  if (
    POSIX_SEPARATORS &&
    inputPath.startsWith('/') &&
    !UNNORMALIZED_POSIX_SEGMENT.test(inputPath)
  ) {
    return inputPath;
  }
  const resolved = path.isAbsolute(inputPath)
    ? path.normalize(inputPath)
    : path.resolve(inputPath);
  // `path.relative` ignores a trailing separator; drop it so the string
  // comparison below does too.
  return resolved.length > 1 && resolved.endsWith(path.sep)
    ? resolved.slice(0, -1)
    : resolved;
}

/*
 * String-prefix equivalent of `isInsidePath(mountPoint, resolvedPath)` for a
 * normalised absolute path: the mount point itself, or anything under its
 * trailing-separator prefix. A normalised path has no `..` segment left, so a
 * name such as `..data` is an ordinary entry.
 */
function relativeToMount(
  mountedRoot: MountedRoot,
  resolvedPath: string,
): string | undefined {
  if (resolvedPath === mountedRoot.mountPoint) {
    return '';
  }
  if (!resolvedPath.startsWith(mountedRoot.mountPrefix)) {
    return undefined;
  }
  return resolvedPath.slice(mountedRoot.mountPrefix.length);
}

function findMountedPath(inputPath: string): MountedPath | undefined {
  if (mountedRoots.size === 0) {
    return undefined;
  }
  const resolvedPath = resolveAbsolutePath(inputPath);
  if (!resolvedPath.startsWith(mountPointsCommonPrefix)) {
    return undefined;
  }

  let bestMatch: MountedPath | undefined;
  for (const mountedRoot of mountedRoots.values()) {
    const relativePath = relativeToMount(mountedRoot, resolvedPath);
    if (relativePath === undefined) {
      continue;
    }
    if (
      !bestMatch ||
      mountedRoot.mountPoint.length > bestMatch.mountedRoot.mountPoint.length
    ) {
      bestMatch = { mountedRoot, relativePath };
    }
  }

  return bestMatch;
}

function findMountedRoot(inputPath: string): MountedRoot | undefined {
  return findMountedPath(inputPath)?.mountedRoot;
}

/** Exported for testing. */
export function mapToBackingPath(inputPath: string): string | null {
  const mountedPath = findMountedPath(inputPath);
  if (!mountedPath) {
    return null;
  }

  const { mountedRoot, relativePath } = mountedPath;
  return relativePath
    ? path.join(mountedRoot.backingRoot, relativePath)
    : mountedRoot.backingRoot;
}

function mapRealpathResult(inputPath: string, result: string): string {
  const mountedRoot = findMountedRoot(inputPath);
  if (!mountedRoot) {
    return result;
  }

  let normalizedBackingRoot = path.resolve(mountedRoot.backingRoot);
  try {
    const realpath =
      originalFsSyncMethods.realpathSync.native ??
      originalFsSyncMethods.realpathSync;
    normalizedBackingRoot = path.resolve(realpath(mountedRoot.backingRoot));
  } catch {
    // Fall back to the configured backing root when canonicalization fails.
  }

  const normalizedResult = path.resolve(result);
  if (!isInsidePath(normalizedBackingRoot, normalizedResult)) {
    return result;
  }

  const relativePath = path.relative(normalizedBackingRoot, normalizedResult);
  return relativePath
    ? path.join(mountedRoot.mountPoint, relativePath)
    : mountedRoot.mountPoint;
}

function mapRenamePaths(
  sourcePath: string,
  destinationPath: string,
): [string, string] | null {
  const sourceRoot = findMountedRoot(sourcePath);
  const destinationRoot = findMountedRoot(destinationPath);

  if (!sourceRoot && !destinationRoot) {
    return null;
  }

  if (
    !sourceRoot ||
    !destinationRoot ||
    sourceRoot.mountPoint !== destinationRoot.mountPoint
  ) {
    throw new Error(
      'Pi logical VFS paths cannot rename across mount boundaries',
    );
  }

  return [
    mapToBackingPath(sourcePath) ?? sourcePath,
    mapToBackingPath(destinationPath) ?? destinationPath,
  ];
}

function wrapSinglePathSync<Fn extends (...args: never[]) => unknown>(
  original: Fn,
  options: {
    mapResult?: (inputPath: string, result: ReturnType<Fn>) => ReturnType<Fn>;
  } = {},
): Fn {
  return ((...args: Parameters<Fn>) => {
    const [inputPath] = args;
    if (typeof inputPath === 'string') {
      const mappedPath = mapToBackingPath(inputPath);
      if (mappedPath) {
        const result = original(
          ...([mappedPath, ...args.slice(1)] as Parameters<Fn>),
        ) as ReturnType<Fn>;
        return options.mapResult
          ? options.mapResult(inputPath, result)
          : result;
      }
    }
    return original(...args);
  }) as Fn;
}

function wrapRenameSync<Fn extends (...args: never[]) => unknown>(
  original: Fn,
): Fn {
  return ((...args: Parameters<Fn>) => {
    const [sourcePath, destinationPath] = args;
    if (typeof sourcePath === 'string' && typeof destinationPath === 'string') {
      const mappedPaths = mapRenamePaths(sourcePath, destinationPath);
      if (mappedPaths) {
        return original(
          ...([
            mappedPaths[0],
            mappedPaths[1],
            ...args.slice(2),
          ] as Parameters<Fn>),
        );
      }
    }
    return original(...args);
  }) as Fn;
}

function wrapSinglePathCallback<Fn extends (...args: never[]) => unknown>(
  original: Fn,
  options: {
    mapCallbackResult?: (inputPath: string, result: unknown) => unknown;
  } = {},
): Fn {
  return ((...args: Parameters<Fn>) => {
    const [inputPath] = args;
    if (typeof inputPath === 'string') {
      const mappedPath = mapToBackingPath(inputPath);
      if (mappedPath) {
        const nextArgs = [mappedPath, ...args.slice(1)] as unknown[];
        const maybeCallback = nextArgs.at(-1);
        if (options.mapCallbackResult && typeof maybeCallback === 'function') {
          nextArgs[nextArgs.length - 1] = (
            error: NodeJS.ErrnoException | null,
            result: unknown,
            ...rest: unknown[]
          ) => {
            const mappedResult = error
              ? result
              : options.mapCallbackResult?.(inputPath, result);
            (maybeCallback as (...callbackArgs: unknown[]) => void)(
              error,
              mappedResult,
              ...rest,
            );
          };
        }
        return original(...(nextArgs as Parameters<Fn>));
      }
    }
    return original(...args);
  }) as Fn;
}

function wrapSinglePathPromise<
  Fn extends (...args: never[]) => Promise<unknown>,
>(original: Fn): Fn {
  return (async (...args: Parameters<Fn>) => {
    const [inputPath] = args;
    if (typeof inputPath === 'string') {
      const mappedPath = mapToBackingPath(inputPath);
      if (mappedPath) {
        return await original(
          ...([mappedPath, ...args.slice(1)] as Parameters<Fn>),
        );
      }
    }
    return await original(...args);
  }) as Fn;
}

function createWrappedRealpathSync(): WrappedRealpathSync {
  const wrapped = wrapSinglePathSync(originalFsSyncMethods.realpathSync, {
    mapResult: (inputPath, result) =>
      typeof result === 'string'
        ? mapRealpathResult(inputPath, result)
        : result,
  }) as WrappedRealpathSync;

  if (originalFsSyncMethods.realpathSync.native) {
    wrapped.native = wrapSinglePathSync(
      originalFsSyncMethods.realpathSync.native,
      {
        mapResult: (inputPath, result) =>
          typeof result === 'string'
            ? mapRealpathResult(inputPath, result)
            : result,
      },
    ) as typeof fs.realpathSync.native;
  }

  return wrapped;
}

function createWrappedRealpath(): WrappedRealpath {
  const mapCallbackResult = (inputPath: string, result: unknown) =>
    typeof result === 'string' ? mapRealpathResult(inputPath, result) : result;
  const wrapped = wrapSinglePathCallback(originalFsCallbackMethods.realpath, {
    mapCallbackResult,
  }) as WrappedRealpath;

  if (originalFsCallbackMethods.realpath.native) {
    wrapped.native = wrapSinglePathCallback(
      originalFsCallbackMethods.realpath.native,
      { mapCallbackResult },
    ) as typeof fs.realpath.native;
  }

  return wrapped;
}

const wrappedFsSyncMethods = {
  existsSync: wrapSinglePathSync(originalFsSyncMethods.existsSync),
  mkdirSync: wrapSinglePathSync(originalFsSyncMethods.mkdirSync),
  openSync: wrapSinglePathSync(originalFsSyncMethods.openSync),
  readFileSync: wrapSinglePathSync(originalFsSyncMethods.readFileSync),
  readdirSync: wrapSinglePathSync(originalFsSyncMethods.readdirSync),
  realpathSync: createWrappedRealpathSync(),
  renameSync: wrapRenameSync(originalFsSyncMethods.renameSync),
  rmSync: wrapSinglePathSync(originalFsSyncMethods.rmSync),
  statSync: wrapSinglePathSync(originalFsSyncMethods.statSync),
  writeFileSync: wrapSinglePathSync(originalFsSyncMethods.writeFileSync),
};

const wrappedFsCallbackMethods = {
  mkdir: wrapSinglePathCallback(originalFsCallbackMethods.mkdir),
  realpath: createWrappedRealpath(),
  rmdir: wrapSinglePathCallback(originalFsCallbackMethods.rmdir),
  stat: wrapSinglePathCallback(originalFsCallbackMethods.stat),
  utimes: wrapSinglePathCallback(originalFsCallbackMethods.utimes),
  writeFile: wrapSinglePathCallback(originalFsCallbackMethods.writeFile),
};

const wrappedFsPromises = {
  mkdir: wrapSinglePathPromise(originalFsPromises.mkdir.bind(fs.promises)),
  readFile: wrapSinglePathPromise(
    originalFsPromises.readFile.bind(fs.promises),
  ),
  writeFile: wrapSinglePathPromise(
    originalFsPromises.writeFile.bind(fs.promises),
  ),
};

function areExtraFsPatchesInstalled(): boolean {
  return mutableFs.existsSync === wrappedFsSyncMethods.existsSync;
}

function installExtraFsPatches() {
  if (areExtraFsPatchesInstalled()) return;

  mutableFs.existsSync = wrappedFsSyncMethods.existsSync;
  mutableFs.mkdirSync = wrappedFsSyncMethods.mkdirSync;
  mutableFs.openSync = wrappedFsSyncMethods.openSync;
  mutableFs.readFileSync = wrappedFsSyncMethods.readFileSync;
  mutableFs.readdirSync = wrappedFsSyncMethods.readdirSync;
  mutableFs.realpathSync = wrappedFsSyncMethods.realpathSync;
  mutableFs.renameSync = wrappedFsSyncMethods.renameSync;
  mutableFs.rmSync = wrappedFsSyncMethods.rmSync;
  mutableFs.statSync = wrappedFsSyncMethods.statSync;
  mutableFs.writeFileSync = wrappedFsSyncMethods.writeFileSync;

  mutableFs.mkdir = wrappedFsCallbackMethods.mkdir;
  mutableFs.realpath = wrappedFsCallbackMethods.realpath;
  mutableFs.rmdir = wrappedFsCallbackMethods.rmdir;
  mutableFs.stat = wrappedFsCallbackMethods.stat;
  mutableFs.utimes = wrappedFsCallbackMethods.utimes;
  mutableFs.writeFile = wrappedFsCallbackMethods.writeFile;

  mutableFsPromises.mkdir = wrappedFsPromises.mkdir;
  mutableFsPromises.readFile = wrappedFsPromises.readFile;
  mutableFsPromises.writeFile = wrappedFsPromises.writeFile;

  syncBuiltinESMExports();
}

function restoreExtraFsPatches() {
  if (!areExtraFsPatchesInstalled()) return;

  mutableFs.existsSync = originalFsSyncMethods.existsSync;
  mutableFs.mkdirSync = originalFsSyncMethods.mkdirSync;
  mutableFs.openSync = originalFsSyncMethods.openSync;
  mutableFs.readFileSync = originalFsSyncMethods.readFileSync;
  mutableFs.readdirSync = originalFsSyncMethods.readdirSync;
  mutableFs.realpathSync = originalFsSyncMethods.realpathSync;
  mutableFs.renameSync = originalFsSyncMethods.renameSync;
  mutableFs.rmSync = originalFsSyncMethods.rmSync;
  mutableFs.statSync = originalFsSyncMethods.statSync;
  mutableFs.writeFileSync = originalFsSyncMethods.writeFileSync;

  mutableFs.mkdir = originalFsCallbackMethods.mkdir;
  mutableFs.realpath = originalFsCallbackMethods.realpath;
  mutableFs.rmdir = originalFsCallbackMethods.rmdir;
  mutableFs.stat = originalFsCallbackMethods.stat;
  mutableFs.utimes = originalFsCallbackMethods.utimes;
  mutableFs.writeFile = originalFsCallbackMethods.writeFile;

  mutableFsPromises.mkdir = originalFsPromises.mkdir;
  mutableFsPromises.readFile = originalFsPromises.readFile;
  mutableFsPromises.writeFile = originalFsPromises.writeFile;

  syncBuiltinESMExports();
}

export class PiWorkspaceVfs {
  private backingRoot: string | null = null;
  private mountPoint: string | null = null;

  private disposeMount(): void {
    if (this.mountPoint) {
      const entry = mountedRoots.get(this.mountPoint);
      if (entry && --entry.refs === 0) {
        mountedRoots.delete(this.mountPoint);
        updateMountPointsCommonPrefix();
      }
    }
    this.backingRoot = null;
    this.mountPoint = null;
  }

  mount(backingRoot: string, mountPoint: string): void {
    if (this.backingRoot === backingRoot && this.mountPoint === mountPoint) {
      return;
    }

    const resolvedBackingRoot = path.resolve(backingRoot);
    const resolvedMountPoint = path.resolve(mountPoint);
    if (this.mountPoint) {
      this.disposeMount();
    }

    const existing = mountedRoots.get(resolvedMountPoint);
    if (existing) {
      if (existing.backingRoot !== resolvedBackingRoot) {
        throw new Error(
          `VFS mount point ${resolvedMountPoint} is already backed by ${existing.backingRoot}`,
        );
      }
      existing.refs += 1;
    } else {
      mountedRoots.set(resolvedMountPoint, {
        backingRoot: resolvedBackingRoot,
        mountPoint: resolvedMountPoint,
        mountPrefix: resolvedMountPoint.endsWith(path.sep)
          ? resolvedMountPoint
          : resolvedMountPoint + path.sep,
        refs: 1,
      });
      updateMountPointsCommonPrefix();
    }
    installExtraFsPatches();

    this.backingRoot = resolvedBackingRoot;
    this.mountPoint = resolvedMountPoint;
  }

  unmount(): void {
    this.disposeMount();

    if (mountedRoots.size === 0) {
      restoreExtraFsPatches();
    }
  }
}
