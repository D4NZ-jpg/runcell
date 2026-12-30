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
   * Called before a `read` of one of `files`. Returns true as long as nothing
   * has started the sandbox: the workspace then holds exactly `files`, so the
   * read takes the bytes from there and does not call `waitForSandbox`.
   */
  readonly claimHostRead: (toolCallId: string) => boolean;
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
   * The content of the file that a tool calls `inputPath`. Knows only the path
   * in `files` and the same path below the working directory: what another
   * spelling names is for the sandbox to say.
   */
  find(inputPath: unknown): string | Uint8Array | undefined;
}

export function createPiSeededFiles(
  files: PiNewWorkspace['files'],
  sandboxWorkDir: string,
): PiSeededFiles {
  const contents = new Map(
    Array.from(files, file => [file.path, file.content] as const),
  );
  const prefix = `${sandboxWorkDir}/`;
  return {
    isEmpty: contents.size === 0,
    find(inputPath) {
      if (typeof inputPath !== 'string') return undefined;
      return contents.get(
        inputPath.startsWith(prefix)
          ? inputPath.slice(prefix.length)
          : inputPath,
      );
    },
  };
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
