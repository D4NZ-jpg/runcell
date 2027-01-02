import path from 'node:path';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { forEachConcurrent } from '@local/harness-pi-raw';
import type { NormalizedFile } from './files.js';
import type { FileCallLimits } from './sandbox.js';
import { shellQuote } from './shell.js';
import { isTooLargeError, vercelWriteFiles } from './vercel-files.js';

/**
 * Directories per `mkdir -p` command when seeding files. Bounds the command
 * length so deep trees with long names stay well under shell argument limits.
 */
const SEED_MKDIR_BATCH_SIZE = 200;

/** Write the files of a run into its workspace. */
export async function seedFiles({
  session,
  workDir,
  files,
  limits,
  abortSignal,
}: {
  session: Experimental_SandboxSession;
  workDir: string;
  files: readonly NormalizedFile[];
  limits: FileCallLimits;
  abortSignal?: AbortSignal;
}): Promise<void> {
  // Every `session.run` is a shell spawn (host) or an HTTP round trip
  // (remote), so create all parent directories in a few commands up front
  // instead of one per file. Directories are created explicitly because not
  // every sandbox backend creates parents on write.
  const parentDirs = [
    ...new Set(
      files.map(file =>
        path.posix.dirname(path.posix.join(workDir, file.path)),
      ),
    ),
  ];
  let madeParentDirs = true;
  for (let i = 0; i < parentDirs.length; i += SEED_MKDIR_BATCH_SIZE) {
    // Checked here too, because not every session honours the signal.
    abortSignal?.throwIfAborted();
    const batch = parentDirs.slice(i, i + SEED_MKDIR_BATCH_SIZE);
    const { exitCode } = await session.run({
      command: `mkdir -p ${batch.map(shellQuote).join(' ')}`,
      ...(abortSignal ? { abortSignal } : {}),
    });
    if (exitCode !== 0) madeParentDirs = false;
  }

  const writeSeedFile = async (file: NormalizedFile): Promise<void> => {
    abortSignal?.throwIfAborted();
    const filePath = path.posix.join(workDir, file.path);
    if (file.kind === 'text') {
      await session.writeTextFile({
        path: filePath,
        content: file.text,
        ...(abortSignal ? { abortSignal } : {}),
      });
    } else {
      await session.writeBinaryFile({
        path: filePath,
        content: file.bytes,
        ...(abortSignal ? { abortSignal } : {}),
      });
    }
  };
  // The call for a single file makes its parent directory again, so it is also
  // the way to write if a directory is missing.
  const { batch: batchLimits, writes: maxConcurrentWrites } = limits;
  const writeFiles =
    batchLimits && madeParentDirs ? vercelWriteFiles(session) : undefined;
  const rounds = maxConcurrentWrites === 1 ? [files] : toSeedRounds(files);
  for (const round of rounds) {
    if (!batchLimits || !writeFiles) {
      await forEachConcurrent(round, maxConcurrentWrites, writeSeedFile);
      continue;
    }
    await forEachConcurrent(
      toSeedBatches(round, batchLimits),
      maxConcurrentWrites,
      async batch => {
        abortSignal?.throwIfAborted();
        try {
          await writeFiles(
            batch.map(file => ({
              path: path.posix.join(workDir, file.path),
              content:
                file.kind === 'text' ? Buffer.from(file.text) : file.bytes,
            })),
            abortSignal ? { signal: abortSignal } : undefined,
          );
        } catch (error) {
          if (!isTooLargeError(error)) throw error;
          for (const file of batch) await writeSeedFile(file);
        }
      },
    );
  }
}

/** A file above the byte limit gets a batch of its own. */
function toSeedBatches(
  files: readonly NormalizedFile[],
  limits: { files: number; bytes: number },
): NormalizedFile[][] {
  const batches: NormalizedFile[][] = [];
  let batch: NormalizedFile[] = [];
  let batchBytes = 0;
  for (const file of files) {
    const bytes =
      file.kind === 'text'
        ? Buffer.byteLength(file.text)
        : file.bytes.byteLength;
    if (
      batch.length === 0 ||
      batch.length === limits.files ||
      batchBytes + bytes > limits.bytes
    ) {
      batch = [];
      batchBytes = 0;
      batches.push(batch);
    }
    batch.push(file);
    batchBytes += bytes;
  }
  return batches;
}

/**
 * Split files into rounds that are written one after the other. Paths that
 * differ only in case or Unicode form go into different rounds: a filesystem
 * that stores them as one file keeps the last one, whatever finishes first.
 */
function toSeedRounds(files: readonly NormalizedFile[]): NormalizedFile[][] {
  const rounds: NormalizedFile[][] = [];
  const roundsByPath = new Map<string, number>();
  for (const file of files) {
    const key = file.path.normalize('NFC').toLowerCase();
    const round = roundsByPath.get(key) ?? 0;
    roundsByPath.set(key, round + 1);
    (rounds[round] ??= []).push(file);
  }
  return rounds;
}
