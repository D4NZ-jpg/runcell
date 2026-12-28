import { InMemoryFs } from 'just-bash';
import type { FsEntry } from 'just-bash';

type DirentEntry = Awaited<
  ReturnType<InMemoryFs['readdirWithFileTypes']>
>[number];

/*
 * just-bash's `InMemoryFs` stores every path in one flat `Map` and lists a
 * directory by scanning the whole map (O(total entries) per readdir), so a
 * tree walk such as `find`, `ls -R`, `grep -R` or `Sandbox.snapshot()` costs
 * O(directories × entries). This subclass swaps the map for one that keeps a
 * parent → children index up to date on every `set`/`delete`/`clear`, so
 * readdir is O(children) and tree walks are linear, at O(1) extra work per
 * mutation.
 *
 * It relies on upstream internals: the private `data` map keyed by normalized
 * absolute paths, node `type` in {file, directory, symlink} and a string
 * `target` on symlinks. `verifyUpstreamShape` checks exactly that at
 * construction; when the check fails, or the map is replaced later, the
 * subclass falls back to the stock implementation and emits one warning, so
 * an upstream change degrades to slow-and-visible rather than wrong. Bumping
 * `just-bash` (pinned exactly in package.json) must re-run the differential
 * tests in just-bash-indexed-fs.test.ts. The long-term fix is an index inside
 * just-bash itself (src/fs/in-memory-fs/in-memory-fs.ts,
 * `readdirWithFileTypes`); drop this subclass once upstream ships one.
 */

function parentOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash <= 0 ? '/' : path.slice(0, slash);
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function direntOf(name: string, node: FsEntry): DirentEntry {
  return {
    name,
    isFile: node.type === 'file',
    isDirectory: node.type === 'directory',
    isSymbolicLink: node.type === 'symlink',
  };
}

function compareByName(a: DirentEntry, b: DirentEntry): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * The upstream path map plus a parent → children index. Upstream only
 * mutates the map through these three methods. The index holds the node
 * objects themselves and derives each dirent when listing, so even an
 * in-place change of a node's `type` cannot make it stale.
 */
class IndexedPathMap extends Map<string, FsEntry> {
  private readonly children = new Map<string, Map<string, FsEntry>>();

  override set(path: string, node: FsEntry): this {
    if (path !== '/') {
      const parent = parentOf(path);
      let bucket = this.children.get(parent);
      if (!bucket) {
        bucket = new Map();
        this.children.set(parent, bucket);
      }
      bucket.set(baseName(path), node);
    }
    return super.set(path, node);
  }

  override delete(path: string): boolean {
    const parent = parentOf(path);
    const bucket = this.children.get(parent);
    if (bucket) {
      bucket.delete(baseName(path));
      if (bucket.size === 0) this.children.delete(parent);
    }
    return super.delete(path);
  }

  override clear(): void {
    this.children.clear();
    super.clear();
  }

  /** Sorted direct children of `directory`, which must be a normalized path. */
  listChildren(directory: string): DirentEntry[] {
    const bucket = this.children.get(directory);
    if (!bucket) return [];
    const entries: DirentEntry[] = [];
    for (const [name, node] of bucket) entries.push(direntOf(name, node));
    return entries.sort(compareByName);
  }
}

/** The upstream private fields this subclass depends on. */
interface InMemoryFsInternals {
  data: Map<string, FsEntry>;
}

const NODE_TYPES: ReadonlySet<string> = new Set([
  'file',
  'directory',
  'symlink',
]);

function isNormalizedAbsolutePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    (path === '/' || (path.startsWith('/') && !path.endsWith('/')))
  );
}

/**
 * Describes how `data` departs from the upstream shape the index relies on,
 * or returns `undefined` when it matches. Exported for the fallback tests.
 */
export function verifyUpstreamShape(data: unknown): string | undefined {
  if (!(data instanceof Map)) return 'data is not a Map';
  // A Map subclass would carry upstream behaviour that replacing it loses.
  if (Object.getPrototypeOf(data) !== Map.prototype) {
    return 'data is not a plain Map';
  }
  for (const [path, node] of data as Map<unknown, unknown>) {
    if (!isNormalizedAbsolutePath(path)) {
      return `key ${JSON.stringify(path)} is not a normalized absolute path`;
    }
    if (typeof node !== 'object' || node === null) {
      return `node at ${path} is not an object`;
    }
    const { type, target } = node as { type?: unknown; target?: unknown };
    if (typeof type !== 'string' || !NODE_TYPES.has(type)) {
      return `node at ${path} has unknown type ${JSON.stringify(type)}`;
    }
    if (type === 'symlink' && typeof target !== 'string') {
      return `symlink at ${path} has no string target`;
    }
  }
  const root = data.get('/') as { type?: unknown } | undefined;
  if (root?.type !== 'directory') return 'root is not a directory';
  return undefined;
}

let warnedFallback = false;

/** One warning per process: a silent fallback would look like a slow box. */
function warnFallbackOnce(reason: string): void {
  if (warnedFallback) return;
  warnedFallback = true;
  process.emitWarning(
    `just-bash InMemoryFs internals changed (${reason}); directory listings ` +
      'fall back to the stock full scan, so tree walks in the virtual ' +
      'sandbox will be slow. Re-check just-bash-indexed-fs.ts against the ' +
      'installed just-bash version.',
    { code: 'RUNCELL_INDEXED_FS_FALLBACK' },
  );
}

export class IndexedInMemoryFs extends InMemoryFs {
  constructor(...args: ConstructorParameters<typeof InMemoryFs>) {
    super(...args);
    const internals = this as unknown as Partial<InMemoryFsInternals>;
    const data: unknown = internals.data;
    const mismatch = verifyUpstreamShape(data);
    if (mismatch !== undefined) {
      // Unexpected upstream shape: leave stock behaviour untouched.
      warnFallbackOnce(mismatch);
      return;
    }
    const indexed = new IndexedPathMap();
    for (const [path, entry] of data as Map<string, FsEntry>) {
      indexed.set(path, entry);
    }
    internals.data = indexed;
  }

  /** The indexed map, or `undefined` when the stock fallback is in effect. */
  private indexedData(): IndexedPathMap | undefined {
    const data = (this as unknown as Partial<InMemoryFsInternals>).data;
    if (data instanceof IndexedPathMap) return data;
    warnFallbackOnce('the data map was replaced after construction');
    return undefined;
  }

  override async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    const data = this.indexedData();
    if (!data) return super.readdirWithFileTypes(path);

    // Mirrors upstream validation and directory-symlink resolution so the
    // error messages stay identical.
    if (path.includes('\0')) {
      throw new Error(`ENOENT: path contains null byte, scandir '${path}'`);
    }
    let resolved = this.resolvePath('/', path);
    let node = data.get(resolved);
    if (!node) {
      throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
    }
    const seen = new Set<string>();
    while (node?.type === 'symlink') {
      if (seen.has(resolved)) {
        throw new Error(
          `ELOOP: too many levels of symbolic links, scandir '${path}'`,
        );
      }
      seen.add(resolved);
      resolved = this.resolvePath(parentOf(resolved), node.target);
      node = data.get(resolved);
    }
    if (!node) {
      throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
    }
    if (node.type !== 'directory') {
      throw new Error(`ENOTDIR: not a directory, scandir '${path}'`);
    }
    return data.listChildren(resolved);
  }
}
