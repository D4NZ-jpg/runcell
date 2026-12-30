import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMirroredWorkspaceFile } from './pi-workspace-mirror';

/**
 * Everything the sandbox setup puts into a workspace that starts empty. Pi can
 * start from it while the sandbox itself is still starting.
 */
export interface PiNewWorkspace {
  /** Paths are normalized and relative to the workspace. */
  readonly files: Iterable<{
    readonly path: string;
    readonly content: string | Uint8Array;
  }>;
  /** The Pi journal of a resumed session. */
  readonly journal?: Uint8Array;
  /**
   * Called before a builtin tool does anything; the first call may start the
   * sandbox. Resolves when the sandbox can serve the tool, and rejects when
   * `abortSignal` aborts first.
   */
  readonly waitForSandbox: (
    toolCallId: string,
    abortSignal: AbortSignal | undefined,
  ) => Promise<void>;
  /**
   * Called before a `read` of the file at `path` of `files`. Returns its content
   * as long as nothing has started the sandbox: the workspace then holds exactly
   * `files`, and the read does not call `waitForSandbox`. The sandbox gets the
   * same content if it starts later.
   */
  readonly claimHostRead: (
    toolCallId: string,
    path: string,
  ) => string | Uint8Array | undefined;
  /**
   * Called when the model begins to write a call to a builtin tool, so that the
   * sandbox can start before the call is complete. For a `read` that `files`
   * could answer, called once its path is known and is not one of them. Not
   * called when an extension could still block the call.
   */
  readonly expectSandbox?: () => void;
  /** Takes the Pi journal, which then does not go through the sandbox. */
  readonly saveJournal: (journal: Uint8Array) => void;
}

export interface PiSeededFiles {
  readonly isEmpty: boolean;
  /**
   * The path in `files` of the file that a tool calls `inputPath`. Knows only
   * that path and the same one below the working directory: what another
   * spelling names is for the sandbox to say.
   */
  find(inputPath: unknown): string | undefined;
}

export function createPiSeededFiles(
  files: Iterable<{ readonly path: string }>,
  sandboxWorkDir: string,
): PiSeededFiles {
  const paths = new Set(Array.from(files, file => file.path));
  // No sandbox can hold a file below another file, so it has to refuse them.
  if ([...paths].some(path => isBelowAny(path, paths))) paths.clear();
  const prefix = `${sandboxWorkDir}/`;
  return {
    isEmpty: paths.size === 0,
    find(inputPath) {
      if (typeof inputPath !== 'string') return undefined;
      const path = inputPath.startsWith(prefix)
        ? inputPath.slice(prefix.length)
        : inputPath;
      return paths.has(path) ? path : undefined;
    },
  };
}

function isBelowAny(path: string, files: ReadonlySet<string>): boolean {
  for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
    if (files.has(path.slice(0, at))) return true;
  }
  return false;
}

/** Do for a new workspace what the first mirror sync does for a live one. */
export async function mirrorNewWorkspace(
  { files }: Pick<PiNewWorkspace, 'files'>,
  hostWorkDir: string,
): Promise<void> {
  for (const file of files) {
    if (!isMirroredWorkspaceFile(file.path)) continue;
    const hostPath = path.join(hostWorkDir, ...file.path.split('/'));
    await mkdir(path.dirname(hostPath), { recursive: true });
    await writeFile(hostPath, file.content);
  }
}
