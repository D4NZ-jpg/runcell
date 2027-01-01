/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import path from 'node:path';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { runFileMutation, type PiFileMutations } from './pi-file-mutations';
import { grepFirstFiles } from './pi-grep-early-stop';
import type { PiPathMapper } from './pi-paths';
import { shellQuote } from './pi-utils';

/** Pi's `GREP_MAX_LINE_LENGTH`, which the package does not export. */
const GREP_MAX_LINE_LENGTH = 500;

export type PiRemoteFileChangeKind = 'create' | 'modify';

export interface PiRemoteOpsOptions {
  readonly sandbox: Experimental_SandboxSession;
  readonly paths: PiPathMapper;
  readonly fileMutations: PiFileMutations;
  /** Tells the files of this sandbox apart from others in `fileMutations`. */
  readonly sandboxId: string;
  /** Whether an abort cancels an edit or write that waits for its turn. */
  readonly settleOnAbort: () => boolean;
  /** Whether the session has ended, so no edit or write may start. */
  readonly isStopped: () => boolean;
  /** See `PiSessionSettings.stopGrepEarly`. */
  readonly stopGrepEarly?: boolean;
  readonly onFileChange?: (
    event: PiRemoteFileChangeKind,
    relativePath: string,
  ) => void;
}

export interface PiRemoteOps {
  readBuffer(inputPath: string): Promise<Buffer>;
  writeFile(
    inputPath: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<void>;
  editFile(
    inputPath: string,
    oldText: string,
    newText: string,
    signal?: AbortSignal,
  ): Promise<void>;
  listDirectory(inputPath?: string, limit?: number): Promise<string[]>;
  findFiles(
    pattern: string,
    inputPath?: string,
    limit?: number,
  ): Promise<string[]>;
  grepFiles(
    pattern: string,
    input: {
      path?: string;
      glob?: string;
      ignoreCase?: boolean;
      literal?: boolean;
      context?: number;
      limit?: number;
    },
  ): Promise<string>;
  exec(
    command: string,
    cwd: string,
    input: {
      /** Called with all of stdout, then all of stderr, unless empty. */
      onData: (data: Buffer, stream: 'stdout' | 'stderr') => void;
      signal?: AbortSignal;
      timeout?: number;
    },
  ): Promise<{ exitCode: number | null }>;
}

interface RunShellInput {
  cwd?: string;
  signal?: AbortSignal;
  onData?: (data: Buffer, stream: 'stdout' | 'stderr') => void;
}

interface RunShellResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Check whether a file exists, without downloading it when `stat` works.
 *
 * Custom sandbox providers may predate `stat`. Testing for the method is not
 * enough: `@ai-sdk/harness` hands us a wrapper that always has `stat` and
 * only fails once it calls the provider's session. So any `stat` failure
 * falls back to reading the file, which every session supports.
 */
async function fileExists(
  sandbox: Experimental_SandboxSession,
  remotePath: string,
): Promise<boolean> {
  let found: Awaited<ReturnType<Experimental_SandboxSession['stat']>>;
  try {
    found = await sandbox.stat({ path: remotePath });
  } catch {
    return (await sandbox.readBinaryFile({ path: remotePath })) != null;
  }
  // Reading a directory fails, so `stat` must not let a write go ahead that
  // could replace it on some backends.
  if (found?.type === 'directory') {
    throw new Error(`Path is a directory: ${remotePath}`);
  }
  return found != null;
}

export function createPiRemoteOps(options: PiRemoteOpsOptions): PiRemoteOps {
  const runShell = async (
    command: string,
    input: RunShellInput = {},
  ): Promise<RunShellResult> => {
    // `sandbox.run({ command })` already wraps in `bash -c`; we pass the
    // shell snippet directly. shellQuote is still used inside `command`
    // for path/value interpolation by the callers.
    const result = await options.sandbox.run({
      command,
      ...(input.cwd
        ? { workingDirectory: options.paths.toSandboxPath(input.cwd) }
        : {}),
      ...(input.signal ? { abortSignal: input.signal } : {}),
    });

    // The contract requires both, but a custom sandbox may leave one out.
    const output: Partial<typeof result> = result;
    const stdout = output.stdout ?? '';
    const stderr = output.stderr ?? '';
    for (const [stream, text] of [
      ['stdout', stdout],
      ['stderr', stderr],
    ] as const) {
      const data = Buffer.from(text, 'utf8');
      if (data.length > 0) input.onData?.(data, stream);
    }

    return { exitCode: result.exitCode, stdout, stderr };
  };

  const readBuffer = async (inputPath: string): Promise<Buffer> => {
    const bytes = await options.sandbox.readBinaryFile({
      path: options.paths.toSandboxPath(inputPath),
    });
    if (!bytes) {
      throw new Error(`Path not found: ${inputPath}`);
    }
    return Buffer.from(bytes);
  };

  // An absolute input path keeps its trailing slash, but names the same file.
  const mutationKey = (remotePath: string) =>
    `${options.sandboxId}\0${remotePath.replace(/\/$/, '')}`;

  const replaceFile = async (
    remotePath: string,
    content: string,
  ): Promise<void> => {
    const existed = await fileExists(options.sandbox, remotePath);
    await runShell(`mkdir -p ${shellQuote(path.posix.dirname(remotePath))}`);
    await options.sandbox.writeTextFile({ path: remotePath, content });
    options.onFileChange?.(
      existed ? 'modify' : 'create',
      options.paths.toRelativePath(remotePath),
    );
  };

  const writeFile = async (
    inputPath: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const remotePath = options.paths.toSandboxPath(inputPath);
    await runFileMutation({
      mutations: options.fileMutations,
      file: mutationKey(remotePath),
      signal,
      settleOnAbort: options.settleOnAbort,
      isStopped: options.isStopped,
      mutate: () => replaceFile(remotePath, content),
    });
  };

  const editFile = async (
    inputPath: string,
    oldText: string,
    newText: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const remotePath = options.paths.toSandboxPath(inputPath);
    await runFileMutation({
      mutations: options.fileMutations,
      file: mutationKey(remotePath),
      signal,
      settleOnAbort: options.settleOnAbort,
      isStopped: options.isStopped,
      mutate: async () => {
        const current = (await readBuffer(inputPath)).toString('utf8');
        const index = current.indexOf(oldText);
        if (index === -1) {
          throw new Error(`Text to replace was not found in ${inputPath}`);
        }
        if (current.lastIndexOf(oldText) !== index) {
          throw new Error(
            `Text to replace appears more than once in ${inputPath}. ` +
              'Include more of the surrounding text so that it matches one place.',
          );
        }
        const updated = `${current.slice(0, index)}${newText}${current.slice(
          index + oldText.length,
        )}`;
        await replaceFile(remotePath, updated);
      },
    });
  };

  const listDirectory = async (
    inputPath: string = '.',
    limit: number = 500,
  ): Promise<string[]> => {
    const remotePath = options.paths.toSandboxPath(inputPath);
    const info = await options.sandbox.stat({ path: remotePath });
    if (!info) {
      throw new Error(`Path not found: ${inputPath}`);
    }
    if (info.type !== 'directory') {
      throw new Error(`Not a directory: ${inputPath}`);
    }
    const entries = await options.sandbox.listDirectory({ path: remotePath });
    if (!entries) {
      throw new Error(`Path not found: ${inputPath}`);
    }

    return entries
      .map(entry => `${entry.name}${entry.type === 'directory' ? '/' : ''}`)
      .map(name => name.replaceAll('\n', '\\n').replaceAll('\r', '\\r'))
      .sort((left, right) =>
        left.toLowerCase().localeCompare(right.toLowerCase()),
      )
      .slice(0, limit);
  };

  const findFiles = async (
    pattern: string,
    inputPath: string = '.',
    limit: number = 1_000,
  ): Promise<string[]> => {
    const remotePath = options.paths.toSandboxPath(inputPath);
    const result = await runShell(
      [
        `if [ ! -e ${shellQuote(remotePath)} ]; then echo "__PI_FIND_NOT_FOUND__"; exit 2; fi`,
        `if [ -d ${shellQuote(remotePath)} ]; then find ${shellQuote(remotePath)} -type f -print; else printf '%s\\n' ${shellQuote(remotePath)}; fi`,
      ].join('; '),
    );

    const output = result.stdout.trim();
    if (result.exitCode === 2 && result.stdout === '__PI_FIND_NOT_FOUND__\n') {
      throw new Error(`Path not found: ${inputPath}`);
    }

    if (result.exitCode !== 0 && !result.stdout) {
      throw new Error(`File search failed: ${result.stderr || result.stdout}`);
    }

    const searchRoot = remotePath;
    return output
      .split('\n')
      .filter(Boolean)
      .map(absolutePath => {
        if (absolutePath === searchRoot) {
          return path.posix.basename(absolutePath);
        }
        return path.posix.relative(searchRoot, absolutePath);
      })
      .filter(
        candidate =>
          candidate.length > 0 && path.matchesGlob(candidate, pattern),
      )
      .sort((left, right) =>
        left.toLowerCase().localeCompare(right.toLowerCase()),
      )
      .slice(0, limit);
  };

  const grepFiles = async (
    pattern: string,
    input: {
      path?: string;
      glob?: string;
      ignoreCase?: boolean;
      literal?: boolean;
      context?: number;
      limit?: number;
    },
  ): Promise<string> => {
    const remotePath = options.paths.toSandboxPath(input.path ?? '.');
    const relativeTarget = options.paths.toRelativePath(remotePath);
    const targetPath = relativeTarget.startsWith('-')
      ? `./${relativeTarget}`
      : relativeTarget;
    if (input.glob?.includes('/')) {
      throw new Error(
        'grep glob must be a basename pattern; use path to select a directory and a basename glob such as *.ts.',
      );
    }
    const limit = Math.max(1, Math.floor(input.limit ?? 100));
    const flags = [
      '-r',
      '-n',
      '-m',
      String(limit),
      ...(input.glob ? [`--include=${input.glob}`] : []),
      ...(input.ignoreCase ? ['-i'] : []),
      input.literal ? '-F' : '-E',
      ...(typeof input.context === 'number' && input.context > 0
        ? ['-C', String(input.context)]
        : []),
    ];
    const grepCommand = `grep ${flags.map(shellQuote).join(' ')} -e ${shellQuote(pattern)}`;
    const firstLines = options.stopGrepEarly
      ? await grepFirstFiles({
          sandbox: options.sandbox,
          searchRoot: remotePath,
          targetPath,
          pattern,
          literal: input.literal === true,
          ignoreCase: input.ignoreCase === true,
          glob: input.glob,
          limit,
          search: async operands => {
            // No /dev/null here: just-bash keeps what is written to it, and its
            // grep prints file names for `-r` even with a single file.
            const { stdout } = await runShell(
              `${grepCommand} ${operands.map(shellQuote).join(' ')} | head -n ${limit}`,
              { cwd: options.paths.sandboxWorkDir },
            );
            return stdout;
          },
        })
      : undefined;
    // GNU grep omits the name of a single file; a second operand restores it.
    // The virtual sandbox's grep has no -H.
    const result =
      firstLines !== undefined
        ? { exitCode: 0, stdout: firstLines, stderr: '' }
        : await runShell(
            [
              `if [ ! -e ${shellQuote(remotePath)} ]; then echo "__PI_GREP_NOT_FOUND__"; exit 2; fi`,
              `cd ${shellQuote(options.paths.sandboxWorkDir)}`,
              `{ ${grepCommand} ${shellQuote(targetPath)} /dev/null; grep_status=$?; printf '\\n__PI_GREP_EXIT__%s\\n' "$grep_status" >&2; } | head -n ${limit}`,
            ].join('; '),
          );

    if (result.exitCode === 2 && result.stdout === '__PI_GREP_NOT_FOUND__\n') {
      throw new Error(`Path not found: ${input.path ?? '.'}`);
    }
    // The pipeline returns head's status; grep reports its own on stderr.
    const status = /\n__PI_GREP_EXIT__(\d+)\n$/.exec(result.stderr);
    const exitCode = status ? Number(status[1]) : result.exitCode;
    const stderr = status
      ? result.stderr.slice(0, -status[0].length)
      : result.stderr;
    if (
      !result.stdout &&
      exitCode !== 0 &&
      exitCode !== 1 &&
      exitCode !== 141
    ) {
      throw new Error(`Text search failed: ${stderr}`);
    }

    const output = result.stdout.trim().split('\n').slice(0, limit).join('\n');
    if (!output) return 'No matches found';

    // A match inside a minified bundle is one multi-megabyte line; cap each
    // line the way Pi's grep does and point the model at `read` for the rest.
    // Loaded here, not statically, so that this module does not make
    // `import('runcell')` load Pi.
    const { truncateLine } = await import('@earendil-works/pi-coding-agent');
    let linesTruncated = false;
    const lines = output.split('\n').map(line => {
      const { text, wasTruncated } = truncateLine(line, GREP_MAX_LINE_LENGTH);
      if (wasTruncated) linesTruncated = true;
      return text;
    });
    if (!linesTruncated) return output;
    return `${lines.join('\n')}\n\n[Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines]`;
  };

  return {
    readBuffer,
    writeFile,
    editFile,
    listDirectory,
    findFiles,
    grepFiles,
    async exec(command, cwd, input): Promise<{ exitCode: number | null }> {
      input.signal?.throwIfAborted();
      const controller = new AbortController();
      // `input.timeout` is expressed in seconds (Pi's `bash` tool contract),
      // so convert to milliseconds for `setTimeout`.
      const timeoutId =
        typeof input.timeout === 'number' && input.timeout > 0
          ? setTimeout(() => controller.abort(), input.timeout * 1000)
          : undefined;

      const forwardedSignal = input.signal;
      const onAbort = () => controller.abort();
      forwardedSignal?.addEventListener('abort', onAbort, { once: true });

      try {
        const result = await runShell(command, {
          cwd,
          signal: controller.signal,
          onData: input.onData,
        });
        return { exitCode: result.exitCode };
      } finally {
        forwardedSignal?.removeEventListener('abort', onAbort);
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }
    },
  };
}
