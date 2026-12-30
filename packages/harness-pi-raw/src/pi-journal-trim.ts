/** Tool results with at most this many characters keep their content. */
const MAX_COMPACTED_TOOL_RESULT_CHARS = 2048;

/** The only session file version whose entries this module understands. */
const JOURNAL_VERSION = 3;

/*
 * Every entry type of that version. Pi adds types without a new version, and a
 * new one can change what the model sees, so a journal with an unknown type is
 * left alone.
 */
const ENTRY_TYPES: ReadonlySet<unknown> = new Set([
  'message',
  'thinking_level_change',
  'model_change',
  'usage',
  'compaction',
  'branch_summary',
  'custom',
  'custom_message',
  'context_edit',
  'label',
  'session_info',
]);

const COMPACTION_LINE_START = '\n{"type":"compaction"';
const NEWLINE = 0x0a;

interface JournalEntry {
  type: string;
  id: string;
  parentId: string | null;
  firstKeptEntryId?: unknown;
  message?: { role?: unknown; content?: unknown };
}

interface JournalLine {
  start: number;
  /** Offset of the newline that ends the line, or the journal's length. */
  end: number;
}

/**
 * Replace the content of large tool results that Pi no longer sends to the
 * model with a short marker. A compaction stored in the journal replaces the
 * entries before its `firstKeptEntryId`, but Pi keeps them in the file for
 * ever, so a long conversation would carry all its old tool output.
 *
 * Every entry stays, with its id, parent, order and other fields. Returns the
 * same buffer when there is nothing to replace, and for a journal that is
 * damaged or has an unknown format.
 */
export function trimCompactedToolResults(journal: Buffer): Buffer {
  if (!hasCompactedToolResult(journal)) return journal;

  const lines = journalLines(journal, journal.length);
  const entries = parseEntries(journal, lines);
  if (!entries) return journal;
  const inContext = entryIdsInContext(entries);

  const chunks: Buffer[] = [];
  let copiedTo = 0;
  entries.forEach((entry, index) => {
    if (inContext.has(entry.id)) return;
    const marker = compactedToolResultMarker(entry);
    if (marker === undefined) return;
    // The header is the first line and not an entry.
    const { start, end } = lines[index + 1]!;
    const trimmed = {
      ...entry,
      message: {
        ...entry.message,
        content: [{ type: 'text', text: marker }],
      },
    };
    chunks.push(
      journal.subarray(copiedTo, start),
      Buffer.from(JSON.stringify(trimmed)),
    );
    copiedTo = end;
  });
  if (chunks.length === 0) return journal;
  chunks.push(journal.subarray(copiedTo));
  return Buffer.concat(chunks);
}

/**
 * Cheap check that spares most turns the full parse: whether a large tool
 * result lies before the first entry the last compaction kept.
 */
function hasCompactedToolResult(journal: Buffer): boolean {
  const compactionStart = journal.lastIndexOf(COMPACTION_LINE_START);
  if (compactionStart < 0) return false;
  const [compactionLine] = journalLines(
    journal,
    journal.length,
    compactionStart + 1,
  );
  const compaction = parseLine(journal, compactionLine!);
  if (typeof compaction?.firstKeptEntryId !== 'string') return false;
  const keptStart = journal.indexOf(
    `"id":${JSON.stringify(compaction.firstKeptEntryId)}`,
  );
  if (keptStart < 0) return false;
  return journalLines(journal, keptStart).some(line => {
    if (line.end - line.start <= MAX_COMPACTED_TOOL_RESULT_CHARS) return false;
    if (
      !journal.subarray(line.start, line.end).includes('"role":"toolResult"')
    ) {
      return false;
    }
    const entry = parseLine(journal, line);
    return entry !== undefined && compactedToolResultMarker(entry) !== undefined;
  });
}

/** The non-empty lines that start at or after `from` and end by `to`. */
function journalLines(journal: Buffer, to: number, from = 0): JournalLine[] {
  const lines: JournalLine[] = [];
  let start = from;
  while (start < to) {
    const newline = journal.indexOf(NEWLINE, start);
    const end = newline < 0 ? journal.length : newline;
    if (end > to) break;
    if (end > start) lines.push({ start, end });
    start = end + 1;
  }
  return lines;
}

function parseLine(
  journal: Buffer,
  { start, end }: JournalLine,
): Partial<JournalEntry> | undefined {
  try {
    const value: unknown = JSON.parse(journal.toString('utf8', start, end));
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The entries after the header, or `undefined` unless all are understood. */
function parseEntries(
  journal: Buffer,
  lines: readonly JournalLine[],
): JournalEntry[] | undefined {
  const [headerLine, ...entryLines] = lines;
  const header: { type?: unknown; version?: unknown } | undefined =
    headerLine && parseLine(journal, headerLine);
  if (header?.type !== 'session' || header.version !== JOURNAL_VERSION) {
    return undefined;
  }
  const ids = new Set<unknown>();
  const entries: JournalEntry[] = [];
  for (const line of entryLines) {
    const entry = parseLine(journal, line);
    if (
      !entry ||
      !ENTRY_TYPES.has(entry.type) ||
      typeof entry.id !== 'string' ||
      ids.has(entry.id) ||
      (entry.parentId !== null && !ids.has(entry.parentId)) ||
      (entry.type === 'compaction' &&
        typeof entry.firstKeptEntryId !== 'string')
    ) {
      return undefined;
    }
    ids.add(entry.id);
    entries.push(entry as JournalEntry);
  }
  return entries;
}

/**
 * Ids of the entries that Pi can still send to the model from the end of any
 * branch. This follows Pi's `buildContextEntries`: the last compaction on a
 * branch hides the entries before the first one it kept. When that entry is
 * not on the branch, the whole branch counts as in context.
 */
function entryIdsInContext(entries: readonly JournalEntry[]): Set<string> {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const parentIds = new Set(entries.map(entry => entry.parentId));
  const inContext = new Set<string>();
  for (const leaf of entries) {
    if (parentIds.has(leaf.id)) continue;
    let firstKeptEntryId: unknown;
    let entry: JournalEntry | undefined = leaf;
    while (entry) {
      inContext.add(entry.id);
      if (entry.type === 'compaction') {
        firstKeptEntryId ??= entry.firstKeptEntryId;
      }
      if (entry.id === firstKeptEntryId) break;
      entry = entry.parentId === null ? undefined : byId.get(entry.parentId);
    }
  }
  return inContext;
}

/**
 * The text that replaces the content of a large tool result, or `undefined`
 * for any other entry and for content with an unknown kind of block.
 */
function compactedToolResultMarker(
  entry: Partial<JournalEntry>,
): string | undefined {
  if (entry.type !== 'message' || entry.message?.role !== 'toolResult') {
    return undefined;
  }
  const { content } = entry.message;
  if (!Array.isArray(content)) return undefined;
  let textChars = 0;
  let imageChars = 0;
  let images = 0;
  for (const block of content as readonly unknown[]) {
    const { type, text, data } = (block ?? {}) as Record<string, unknown>;
    if (type === 'text' && typeof text === 'string') {
      textChars += text.length;
    } else if (type === 'image' && typeof data === 'string') {
      imageChars += data.length;
      images += 1;
    } else {
      return undefined;
    }
  }
  if (textChars + imageChars <= MAX_COMPACTED_TOOL_RESULT_CHARS) {
    return undefined;
  }
  return (
    `[runcell removed this tool result after compaction: ` +
    `${textChars} characters of text, ${images} images]`
  );
}
