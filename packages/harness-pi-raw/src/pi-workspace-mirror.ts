import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { shellQuote } from './pi-utils';

/*
 * Pi runs on the host with its working directory pointed at the local mirror,
 * but the only thing it reads from that directory is its own resource
 * configuration: the `.pi` and `.agents` directories (skills, prompts, themes,
 * extensions, system prompt files) and the root-level agent context files
 * (`AGENTS.md`). The model never reads workspace source through the host —
 * file reads, directory listings, and greps all run as tools against the
 * sandbox. Mirroring the whole sandbox workspace to the host would therefore
 * copy files Pi never looks at, one `readBinaryFile` round-trip per file. For
 * a real project that has been cloned and had its dependencies installed
 * (hundreds of thousands of files under `node_modules`) that makes session
 * startup take hours. The mirror is consequently scoped to exactly the paths
 * Pi's resource loader consults.
 *
 * Within those config directories, symlinks are resolved and their targets
 * copied as real files. `.agents/skills` is frequently a symlink to a `skills`
 * directory living elsewhere in the workspace; a mirrored symlink would dangle
 * because its target falls outside the scoped mirror, so the linked content is
 * walked and copied verbatim instead. Links are followed by the sandbox's own
 * `find -L`, which also cuts link loops. The virtual sandbox's `find` has
 * no `-L` and does not descend into links at all: there, only regular files
 * and directories are mirrored and links are skipped.
 *
 * `.pi/extensions` is code that Pi imports into the host process when
 * extension discovery is on. The agent can write it, so it never enters the
 * mirror on any sandbox type; trusted extensions come from the host
 * `agentDir`, `extensionFactories` and `additionalExtensionPaths`.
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

/** The host filesystem may be case-insensitive, hence the comparison. */
function isWorkspaceExtensionPath(relativePath: string): boolean {
  const [configDir, child] = relativePath.split(path.sep);
  return configDir === '.pi' && child?.toLowerCase() === 'extensions';
}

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

/*
 * One command lists the config subtrees as NUL-delimited `directories` and
 * `files` sections, parsed in TypeScript because POSIX sh (dash) has no
 * `read -d`, then the root-level context files. `find -L` is used where the
 * sandbox's `find` accepts it. The `find` statuses are checked at the end so
 * that a directory it cannot read, or a link loop that GNU `find -L` reports,
 * does not cut the listing short: the listing is then marked incomplete. The
 * agent can create such an entry, so it must not fail every later turn. Two
 * concessions to the virtual shell: it misroutes `2>&1`, so the probe uses
 * separate redirections, and it gives an assignment the status of the
 * command before it, hence the trailing `true` of each group.
 */
async function listRemoteWorkspaceEntries(
  sandbox: Experimental_SandboxSession,
  sandboxWorkDir: string,
): Promise<{ directories: string[]; files: string[]; isComplete: boolean }> {
  const contextPredicate = PI_CONTEXT_FILENAMES.map(
    name => `-name ${shellQuote(name)}`,
  ).join(' -o ');
  const command = [
    `cd ${shellQuote(sandboxWorkDir)}`,
    '{ find -L . -maxdepth 0 >/dev/null 2>/dev/null && follow=-L || follow=; true; }',
    'set --',
    ...PI_CONFIG_DIRS.map(
      dir => `{ [ ! -d ./${dir} ] || set -- "$@" ./${dir}; }`,
    ),
    `printf 'directories\\0'`,
    '{ [ $# -eq 0 ] || find $follow "$@" -type d -print0; directories=$?; true; }',
    `printf 'files\\0'`,
    '{ [ $# -eq 0 ] || find $follow "$@" -type f -print0; files=$?; true; }',
    `find . -maxdepth 1 -type f \\( ${contextPredicate} \\) -print0`,
    '[ "$directories" -eq 0 ]',
    '[ "$files" -eq 0 ]',
  ].join(' && ');

  const result = await sandbox.run({ command });
  const isComplete = result.exitCode == null || result.exitCode === 0;

  const directories: string[] = [];
  const files: string[] = [];
  let section: string[] | undefined;
  for (const record of result.stdout.split('\0')) {
    if (record === 'directories') section = directories;
    else if (record === 'files') section = files;
    else if (record !== '') {
      if (!section) {
        throw new Error(
          `Sandbox workspace listing is malformed: ${JSON.stringify(record)}`,
        );
      }
      const relativePath = normalizeRelativePath(record);
      if (!isWorkspaceExtensionPath(relativePath)) section.push(relativePath);
    }
  }

  if (!isComplete && section !== files) {
    throw new Error(
      result.stderr ||
        result.stdout ||
        `Sandbox command failed with exit code ${result.exitCode}`,
    );
  }

  return { directories, files, isComplete };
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

/**
 * Whether the mirrored workspace holds anything Pi's resource loader would
 * read from it: a `.pi`/`.agents` directory or a root context file. Reads one
 * directory, since the mirror is scoped to exactly these entries.
 */
export async function hostWorkspaceHasPiConfig(
  hostWorkDir: string,
): Promise<boolean> {
  const entries = await readdir(hostWorkDir, { withFileTypes: true });
  return entries.some(entry =>
    entry.isDirectory()
      ? (PI_CONFIG_DIRS as readonly string[]).includes(entry.name)
      : entry.isFile() &&
        (PI_CONTEXT_FILENAMES as readonly string[]).includes(entry.name),
  );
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

/**
 * Reconcile the host mirror with the sandbox's Pi-scoped entries. Calls
 * `onChange` after each host file or directory it creates, rewrites, or
 * removes, so callers can skip re-reading Pi's resources when nothing changed.
 * Reported per change so that a sync that fails halfway is not missed.
 */
export async function syncHostWorkspaceFromSandbox(args: {
  sandbox: Experimental_SandboxSession;
  sandboxWorkDir: string;
  hostWorkDir: string;
  onChange?: () => void;
}): Promise<void> {
  const { sandbox, sandboxWorkDir, hostWorkDir, onChange } = args;
  const remoteEntries = await listRemoteWorkspaceEntries(
    sandbox,
    sandboxWorkDir,
  );
  const hostEntries = await collectHostScopedEntries(hostWorkDir);
  const hostDirectories = new Set(hostEntries.directories);
  const requiredDirectories = buildRequiredDirectories(
    remoteEntries.directories,
    remoteEntries.files,
  );

  // An entry missing from an incomplete listing may still exist.
  if (remoteEntries.isComplete) {
    const remoteFiles = new Set(remoteEntries.files);
    for (const relativePath of hostEntries.files) {
      if (!remoteFiles.has(relativePath)) {
        await rm(path.join(hostWorkDir, relativePath), { force: true });
        onChange?.();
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
      onChange?.();
    }
  }

  for (const relativePath of [...requiredDirectories].sort(
    (a, b) => a.length - b.length,
  )) {
    await mkdir(path.join(hostWorkDir, relativePath), { recursive: true });
    if (!hostDirectories.has(relativePath)) {
      onChange?.();
    }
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
      onChange?.();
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
