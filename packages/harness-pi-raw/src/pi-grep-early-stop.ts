import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';

/*
 * just-bash runs `grep ... | head` one stage after the other, so its grep reads
 * the whole tree even when the first files already fill the limit. A real shell
 * stops grep with SIGPIPE.
 *
 * Its grep prints files in walk order with nothing between them, so the output
 * for the first files is a prefix of the output for the whole tree. When that
 * prefix has `limit` lines, `head` would have printed exactly those lines.
 * Otherwise the caller searches the whole tree as usual.
 *
 * Such a probe is wasted work when it falls short, so a few files are read
 * first to estimate whether it can succeed. The estimate only decides whether
 * to probe; the result always comes from grep itself.
 *
 * This relies on just-bash's walk order, hidden-file skipping and operand
 * globbing. pi-grep-early-stop.test.ts compares both paths; run it when
 * just-bash changes.
 */

/** In a smaller tree a whole search is cheap enough. */
const MIN_TREE_FILES = 100;
/** Files read for the estimate; more than the minimum only in larger trees. */
const MIN_SAMPLE_FILES = 3;
const MAX_SAMPLE_FILES = 10;
const TREE_FILES_PER_SAMPLED_FILE = 50;
/** Matching lines that make an estimate good enough to stop sampling. */
const ENOUGH_SAMPLE_LINES = 10;
const MAX_SAMPLE_FILE_BYTES = 64 * 1024;
/** A failed probe repeats at most this fraction of the files of the search. */
const TREE_FILES_PER_PROBED_FILE = 8;
const MAX_PROBE_FILES = 800;
const MAX_PROBE_BYTES = 256 * 1024;
const MAX_PROBE_BYTES_PER_FILE = 16 * 1024;
/** Kept below the 10,000 entries at which the harness may cut a listing. */
const MAX_WALKED_ENTRIES = 9_000;
/** Well below the depth of 256 at which just-bash stops walking. */
const MAX_WALK_DEPTH = 100;

export interface GrepEarlyStopInput {
  readonly sandbox: Experimental_SandboxSession;
  /** Absolute sandbox path of the directory to search. */
  readonly searchRoot: string;
  /** The operand the whole search passes to grep for `searchRoot`. */
  readonly targetPath: string;
  readonly pattern: string;
  readonly literal: boolean;
  readonly ignoreCase: boolean;
  readonly glob: string | undefined;
  readonly limit: number;
  /** Runs the same grep on `operands` and returns its stdout. */
  readonly search: (operands: readonly string[]) => Promise<string>;
}

type SandboxDirectoryEntries = Awaited<
  ReturnType<Experimental_SandboxSession['listDirectory']>
>;

interface SearchFile {
  readonly absolutePath: string;
  /** The path as grep prints it. */
  readonly printedPath: string;
}

interface OpenDirectory {
  readonly absolutePath: string;
  readonly printedPrefix: string;
  readonly entries: NonNullable<SandboxDirectoryEntries>;
  next: number;
}

/**
 * The first `limit` output lines of a recursive just-bash grep, or `undefined`
 * when the first files do not produce that many.
 */
export async function grepFirstFiles(
  input: GrepEarlyStopInput,
): Promise<string | undefined> {
  if (/[*?[]/.test(input.targetPath)) return undefined;
  const walk = new GrepOrderWalk(input);
  if (!(await walk.has(MIN_TREE_FILES))) return undefined;

  let linesPerFile = await estimateLinesPerFile(input, walk);
  let stdout = '';
  let searched = 0;
  // The second probe goes by what grep found in the first one.
  for (let probes = 0; probes < 2; probes += 1) {
    // A quarter to spare, because matches are not spread evenly.
    const end = Math.ceil((input.limit * 1.25) / linesPerFile);
    if (end > MAX_PROBE_FILES) return undefined;
    if (!(await walk.has(end * TREE_FILES_PER_PROBED_FILE))) return undefined;
    const probe = walk.files.slice(searched, end);
    const operands = probe.map(file => grepOperand(file.printedPath));
    if (!operands.every(operand => operand !== undefined)) return undefined;
    if (!(await isSmall(input.sandbox, probe))) return undefined;

    stdout += await input.search(operands);
    const found = scanLines(stdout, input.limit);
    if (found.lines === input.limit) return stdout.slice(0, found.end);
    searched = end;
    linesPerFile = found.lines / searched;
  }
  return undefined;
}

/**
 * Guesses from the first files how many lines the search prints per file: the
 * lines that contain any word of the pattern. The pattern does not run as a
 * JavaScript RegExp, which could backtrack for minutes where grep does not.
 */
async function estimateLinesPerFile(
  input: GrepEarlyStopInput,
  walk: GrepOrderWalk,
): Promise<number> {
  const fold = (text: string): string =>
    input.ignoreCase ? text.toLowerCase() : text;
  const words = input.literal
    ? [fold(input.pattern)]
    : (fold(input.pattern.replace(/\\.|\[[^\]]*\]/g, ' ')).match(/\w{2,}/g) ??
      // Nothing to look for, as in `^` or `;`: assume that every line matches.
      ['']);
  let lines = 0;
  let sampled = 0;
  while (sampled < MAX_SAMPLE_FILES && lines < ENOUGH_SAMPLE_LINES) {
    if (
      sampled >= MIN_SAMPLE_FILES &&
      !(await walk.has((sampled + 1) * TREE_FILES_PER_SAMPLED_FILE))
    ) {
      break;
    }
    const file = walk.files[sampled];
    if (!file) break;
    const text = fold(await readSmallFile(input.sandbox, file.absolutePath));
    lines += countLinesWithAny(text, words, input.limit);
    sampled += 1;
  }
  return lines / sampled;
}

/**
 * Lists files in the order just-bash's recursive grep reads them, no further
 * than asked. It ends early at a symlink, whose handling is left to grep; what
 * came before is still a prefix. Directories are kept on a stack, because
 * nested async generators cost more than the listings themselves.
 */
class GrepOrderWalk {
  readonly files: SearchFile[] = [];
  private readonly open: OpenDirectory[] = [];
  private entriesLeft = MAX_WALKED_ENTRIES;
  private started = false;
  /** Only a plain suffix is filtered here; grep still gets the glob. */
  private readonly suffix: string | undefined;

  constructor(private readonly input: GrepEarlyStopInput) {
    this.suffix = /^\*(\.[\w.-]+)$/.exec(input.glob ?? '')?.[1];
  }

  /** Walks on until `count` files are listed; false when there are fewer. */
  async has(count: number): Promise<boolean> {
    if (!this.started) {
      this.started = true;
      const { searchRoot, targetPath } = this.input;
      await this.enter(searchRoot, targetPath === '.' ? '' : `${targetPath}/`);
    }
    while (this.files.length < count) {
      const directory = this.open.at(-1);
      if (!directory) return false;
      const entry = directory.entries[directory.next];
      if (!entry) {
        this.open.pop();
        continue;
      }
      directory.next += 1;
      const { name, type } = entry;
      if (name.startsWith('.')) continue;
      const absolutePath = `${directory.absolutePath}/${name}`;
      const printedPath = directory.printedPrefix + name;
      if (type === 'directory') {
        await this.enter(absolutePath, `${printedPath}/`);
      } else if (type !== 'file') {
        this.stop();
      } else if (this.suffix === undefined || name.endsWith(this.suffix)) {
        this.files.push({ absolutePath, printedPath });
      }
    }
    return true;
  }

  private async enter(
    absolutePath: string,
    printedPrefix: string,
  ): Promise<void> {
    let entries: SandboxDirectoryEntries = null;
    try {
      entries = await this.input.sandbox.listDirectory({ path: absolutePath });
    } catch {
      // Not a readable directory: grep reports it.
    }
    this.entriesLeft -= entries?.length ?? 0;
    if (!entries || this.entriesLeft < 0 || this.open.length > MAX_WALK_DEPTH) {
      this.stop();
      return;
    }
    this.open.push({ absolutePath, printedPrefix, entries, next: 0 });
  }

  private stop(): void {
    this.open.length = 0;
  }
}

/**
 * The operand that makes just-bash's grep read exactly this file and print this
 * path, or `undefined` when there is none. It globs the last segment of an
 * operand with `*`, `?` or `[`, knows no backslash escape and no `--`, and
 * strips quotes around a glob.
 */
function grepOperand(printedPath: string): string | undefined {
  if (printedPath.startsWith('-')) return undefined;
  if (!/[*?[]/.test(printedPath)) return printedPath;
  const nameStart = printedPath.lastIndexOf('/') + 1;
  const directory = printedPath.slice(0, nameStart);
  const name = printedPath.slice(nameStart);
  if (directory.includes('**') || /^["']/.test(name)) return undefined;
  return directory + name.replace(/[*?[]/g, '[$&]');
}

async function fileSize(
  sandbox: Experimental_SandboxSession,
  file: string,
): Promise<number> {
  try {
    return (await sandbox.stat({ path: file }))?.size ?? Infinity;
  } catch {
    return Infinity;
  }
}

/** The text of a file, or nothing when it is large or cannot be read. */
async function readSmallFile(
  sandbox: Experimental_SandboxSession,
  file: string,
): Promise<string> {
  if ((await fileSize(sandbox, file)) > MAX_SAMPLE_FILE_BYTES) return '';
  try {
    return (await sandbox.readTextFile({ path: file })) ?? '';
  } catch {
    return '';
  }
}

/** Keeps a probe that falls short from reading a few large files twice. */
async function isSmall(
  sandbox: Experimental_SandboxSession,
  files: readonly SearchFile[],
): Promise<boolean> {
  let bytesLeft = Math.max(
    MAX_PROBE_BYTES,
    files.length * MAX_PROBE_BYTES_PER_FILE,
  );
  for (const file of files) {
    bytesLeft -= await fileSize(sandbox, file.absolutePath);
    if (bytesLeft < 0) return false;
  }
  return true;
}

function countLinesWithAny(
  text: string,
  words: readonly string[],
  limit: number,
): number {
  let lines = 0;
  let start = 0;
  while (lines < limit && start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end);
    if (words.some(word => line.includes(word))) lines += 1;
    start = end + 1;
  }
  return lines;
}

/** Counts up to `limit` lines of `text` and finds where the last one ends. */
function scanLines(
  text: string,
  limit: number,
): { lines: number; end: number } {
  let lines = 0;
  let end = 0;
  while (lines < limit) {
    const newline = text.indexOf('\n', end);
    if (newline === -1) break;
    lines += 1;
    end = newline + 1;
  }
  return { lines, end };
}
