import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { shellQuote } from './pi-utils';

/*
 * Pi runs on the host with its working directory pointed at the local mirror,
 * but the only thing it reads from that directory is its own resource
 * configuration: the `.pi` and `.agents` directories (skills, prompts, themes,
 * extensions) and the root-level agent context files (`AGENTS.md`). The model
 * never reads workspace source through the host — file reads, directory
 * listings, and greps all run as tools against the sandbox. Mirroring the whole
 * sandbox workspace to the host would therefore copy files Pi never looks at,
 * one `readBinaryFile` round-trip per file. For a real project that has been
 * cloned and had its dependencies installed (hundreds of thousands of files
 * under `node_modules`) that makes session startup take hours. The mirror is
 * consequently scoped to exactly the paths Pi's resource loader consults.
 *
 * Within those config directories, symlinks are resolved and their targets
 * copied as real files. `.agents/skills` is frequently a symlink to a `skills`
 * directory living elsewhere in the workspace; a mirrored symlink would dangle
 * because its target falls outside the scoped mirror, so the linked content is
 * walked and copied verbatim instead. This needs `find -L`; the virtual
 * sandbox's `find` has no `-L` and cannot list through links at all, so on the
 * virtual sandbox links inside the config directories are not mirrored.
 *
 * The context file names are the candidates of Pi's `loadContextFileFromDir`;
 * every one present is mirrored and Pi applies its own precedence.
 */
const PI_CONFIG_DIRS = ['.pi', '.agents'] as const;
const PI_CONTEXT_FILENAMES = [
  'AGENTS.override.md',
  'AGENTS.md',
  'AGENTS.MD',
  'CLAUDE.md',
  'CLAUDE.MD',
] as const;

function normalizeRelativePath(inputPath: string): string {
  const normalized = inputPath.split(path.posix.sep).join(path.sep);
  const relative = path.normalize(normalized);
  if (
    relative === '' ||
    relative === '.' ||
    path.isAbsolute(relative) ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`)
  ) {
    throw new Error(
      `Sandbox workspace mirror received an invalid relative path: ${inputPath}`,
    );
  }
  return relative;
}

async function readCommandOutput(
  sandbox: Experimental_SandboxSession,
  command: string,
): Promise<string> {
  const result = await sandbox.run({ command });
  if (result.exitCode != null && result.exitCode !== 0) {
    throw new Error(
      result.stderr ||
        result.stdout ||
        `Sandbox command failed with exit code ${result.exitCode}`,
    );
  }
  return result.stdout;
}

async function listRemoteWorkspaceEntries(
  sandbox: Experimental_SandboxSession,
  sandboxWorkDir: string,
): Promise<{ directories: string[]; files: string[] }> {
  const contextPredicate = PI_CONTEXT_FILENAMES.map(
    name => `-name ${shellQuote(name)}`,
  ).join(' -o ');

  // Enumerate only the `.pi`/`.agents` config subtrees plus the root-level
  // context files — never the rest of the workspace. The output is two
  // NUL-delimited sections parsed here, because POSIX sh (dash) has no
  // `read -d`. `find -L` dereferences symlinks so that linked targets (e.g.
  // `.agents/skills` pointing elsewhere) are walked and reported through the
  // symlinked path; it is used only where the sandbox's `find` accepts it
  // (probed with separate redirections: the virtual sandbox misroutes `2>&1`).
  // Every step is chained so a failed enumeration fails the sync instead of
  // reconciling against a partial listing.
  const listCommand = [
    `cd ${shellQuote(sandboxWorkDir)}`,
    'set --',
    ...PI_CONFIG_DIRS.map(
      dir => `{ [ ! -d ./${dir} ] || set -- "$@" ./${dir}; }`,
    ),
    'follow=$(find -L . -maxdepth 0 >/dev/null 2>/dev/null && printf %s -L; true)',
    `printf 'directories\\0'`,
    '{ [ $# -eq 0 ] || find $follow "$@" -type d -print0; }',
    `printf 'files\\0'`,
    '{ [ $# -eq 0 ] || find $follow "$@" -type f -print0; }',
    `find $follow . -maxdepth 1 -type f \\( ${contextPredicate} \\) -print0`,
  ].join(' && ');

  const output = await readCommandOutput(sandbox, listCommand);

  const directories: string[] = [];
  const files: string[] = [];
  let section: string[] | undefined;

  for (const record of output.split('\0')) {
    if (record === 'directories') section = directories;
    else if (record === 'files') section = files;
    else if (record !== '') {
      if (!section) {
        throw new Error(
          `Sandbox workspace listing is malformed: ${JSON.stringify(record)}`,
        );
      }
      section.push(normalizeRelativePath(record));
    }
  }

  return { directories, files };
}

async function collectHostSubtree(
  rootDir: string,
  currentDir: string,
  directories: string[],
  files: string[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const absolutePath = path.join(currentDir, entry.name);
    const relativePath = path.relative(rootDir, absolutePath);
    if (entry.isDirectory()) {
      directories.push(relativePath);
      await collectHostSubtree(rootDir, absolutePath, directories, files);
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
}

/**
 * Enumerate the locally-mirrored entries that fall within Pi's scope: the
 * `.pi`/`.agents` config subtrees and the root-level context files. Anything
 * else on the local side (it should not normally exist) is intentionally
 * ignored so the reconcile below neither copies nor deletes it. Entries are
 * matched by their exact directory-listing name: probing each name with
 * `stat` would report `AGENTS.MD` on a case-insensitive filesystem that only
 * holds `AGENTS.md`, and the stale-file pass would delete the real file.
 */
async function collectHostScopedEntries(
  rootDir: string,
): Promise<{ directories: string[]; files: string[] }> {
  const directories: string[] = [];
  const files: string[] = [];

  for (const entry of await readdir(rootDir, { withFileTypes: true })) {
    if (
      entry.isDirectory() &&
      (PI_CONFIG_DIRS as readonly string[]).includes(entry.name)
    ) {
      directories.push(entry.name);
      await collectHostSubtree(
        rootDir,
        path.join(rootDir, entry.name),
        directories,
        files,
      );
    } else if (
      entry.isFile() &&
      (PI_CONTEXT_FILENAMES as readonly string[]).includes(entry.name)
    ) {
      files.push(entry.name);
    }
  }

  return { directories, files };
}

function buildRequiredDirectories(
  remoteDirectories: string[],
  remoteFiles: string[],
): Set<string> {
  const directories = new Set<string>();
  for (const directory of remoteDirectories) {
    directories.add(normalizeRelativePath(directory));
  }
  for (const file of remoteFiles) {
    let current = path.dirname(normalizeRelativePath(file));
    while (current !== '.' && current !== path.sep && current.length > 0) {
      directories.add(current);
      current = path.dirname(current);
    }
  }
  return directories;
}

export async function syncHostWorkspaceFromSandbox(args: {
  sandbox: Experimental_SandboxSession;
  sandboxWorkDir: string;
  hostWorkDir: string;
}): Promise<void> {
  const { sandbox, sandboxWorkDir, hostWorkDir } = args;
  const remoteEntries = await listRemoteWorkspaceEntries(
    sandbox,
    sandboxWorkDir,
  );
  const hostEntries = await collectHostScopedEntries(hostWorkDir);
  const remoteFiles = new Set(remoteEntries.files);
  const requiredDirectories = buildRequiredDirectories(
    remoteEntries.directories,
    remoteEntries.files,
  );

  for (const relativePath of hostEntries.files) {
    if (!remoteFiles.has(relativePath)) {
      await rm(path.join(hostWorkDir, relativePath), { force: true });
    }
  }

  const removableDirectories = [...hostEntries.directories]
    .filter(p => !requiredDirectories.has(p))
    .sort((a, b) => b.length - a.length);
  for (const relativePath of removableDirectories) {
    await rm(path.join(hostWorkDir, relativePath), {
      recursive: true,
      force: true,
    });
  }

  for (const relativePath of [...requiredDirectories].sort(
    (a, b) => a.length - b.length,
  )) {
    await mkdir(path.join(hostWorkDir, relativePath), { recursive: true });
  }

  for (const relativePath of remoteEntries.files) {
    const remotePath = path.posix.join(
      sandboxWorkDir,
      relativePath.split(path.sep).join('/'),
    );
    const bytes = await sandbox.readBinaryFile({ path: remotePath });
    if (!bytes) {
      throw new Error(
        `Sandbox workspace file disappeared during mirror sync: ${remotePath}`,
      );
    }
    const content = Buffer.from(bytes);

    const hostPath = path.join(hostWorkDir, relativePath);
    let shouldWrite = true;
    try {
      const existing = await readFile(hostPath);
      shouldWrite = !existing.equals(content);
    } catch {
      shouldWrite = true;
    }

    if (shouldWrite) {
      await mkdir(path.dirname(hostPath), { recursive: true });
      await writeFile(hostPath, content);
    }
  }
}

export async function writeHostWorkspaceFile(
  hostWorkDir: string,
  relativePath: string,
  content: Buffer,
): Promise<void> {
  const normalizedPath = normalizeRelativePath(relativePath);
  const hostPath = path.join(hostWorkDir, normalizedPath);
  await mkdir(path.dirname(hostPath), { recursive: true });
  await writeFile(hostPath, content);
}
