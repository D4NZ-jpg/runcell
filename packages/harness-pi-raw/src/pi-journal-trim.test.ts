import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import {
  buildSessionContext,
  buildSessionProjection,
  SessionManager,
  type FileEntry,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { afterAll, describe, expect, it } from 'vitest';
import { trimCompactedToolResults } from './pi-journal-trim';
import { persistSessionFileToSandbox } from './pi-resume-state';

/** Pi does not export this function, so it is loaded from its own file. */
const { prepareCompaction } = (await import(
  new URL(
    './core/compaction/compaction.js',
    import.meta.resolve('@earendil-works/pi-coding-agent'),
  ).href
)) as {
  prepareCompaction: (
    branch: SessionEntry[],
    settings: typeof SETTINGS,
  ) => { firstKeptEntryId: string } | undefined;
};

const scratch = mkdtempSync(path.join(tmpdir(), 'pi-journal-trim-'));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const LARGE = 'large output '.repeat(400);
const USAGE = {
  input: 10,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 11,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type Message = Parameters<SessionManager['appendMessage']>[0];
type ToolResultContent = Extract<Message, { role: 'toolResult' }>['content'];

const user = (text: string): Message => ({
  role: 'user',
  content: [{ type: 'text', text }],
  timestamp: 1,
});
const assistant = (text: string): Message => ({
  role: 'assistant',
  content: [
    { type: 'text', text },
    { type: 'toolCall', id: 'call', name: 'big', arguments: { path: text } },
  ],
  api: 'anthropic-messages',
  provider: 'anthropic',
  model: 'claude-haiku-4-5',
  usage: USAGE,
  stopReason: 'toolUse',
  timestamp: 2,
});
const toolResult = (content: ToolResultContent | string): Message => ({
  role: 'toolResult',
  toolCallId: 'call',
  toolName: 'big',
  content:
    typeof content === 'string' ? [{ type: 'text', text: content }] : content,
  details: { kept: true },
  isError: false,
  timestamp: 3,
});

function newSession(): SessionManager {
  return SessionManager.create(scratch, scratch);
}

function journalOf(session: SessionManager): Buffer {
  return readFileSync(session.getSessionFile()!);
}

function parse(journal: Buffer): SessionEntry[] {
  return journal
    .toString()
    .trimEnd()
    .split('\n')
    .map(line => JSON.parse(line) as FileEntry)
    .filter(entry => entry.type !== 'session');
}

function resultText(journal: Buffer, id: string): string {
  const entry = parse(journal).find(candidate => candidate.id === id);
  if (entry?.type !== 'message' || entry.message.role !== 'toolResult') {
    throw new Error(`${id} is not a tool result`);
  }
  return entry.message.content
    .map(block => (block.type === 'text' ? block.text : `<${block.type}>`))
    .join('');
}

const marker = (chars: number, images = 0) =>
  `[runcell removed this tool result after compaction: ` +
  `${chars} characters of text, ${images} images]`;

describe('trimCompactedToolResults', () => {
  it('replaces large tool results before the first kept entry and nothing else', () => {
    const session = newSession();
    session.appendMessage(user(LARGE));
    session.appendMessage(assistant(LARGE));
    const old = session.appendMessage(toolResult(LARGE));
    const small = session.appendMessage(toolResult('x'.repeat(2048)));
    session.appendCustomEntry('state', { text: LARGE });
    const kept = session.appendMessage(user('next'));
    const keptResult = session.appendMessage(toolResult(LARGE));
    session.appendCompaction('summary', kept, 1000);
    const recent = session.appendMessage(toolResult(LARGE));
    const journal = journalOf(session);

    const trimmed = trimCompactedToolResults(journal);

    expect(resultText(trimmed, old)).toBe(marker(LARGE.length));
    expect(resultText(trimmed, small)).toBe('x'.repeat(2048));
    expect(resultText(trimmed, keptResult)).toBe(LARGE);
    expect(resultText(trimmed, recent)).toBe(LARGE);
    // Every other line keeps its bytes; the changed one only loses content.
    const before = journal.toString().split('\n');
    const after = trimmed.toString().split('\n');
    expect(after).toHaveLength(before.length);
    const changed = before.flatMap((line, i) => (line === after[i] ? [] : [i]));
    expect(changed).toHaveLength(1);
    expect(after[changed[0]!]).toBe(
      before[changed[0]!]!.replace(LARGE, marker(LARGE.length)),
    );
    expect(trimCompactedToolResults(trimmed)).toBe(trimmed);
  });

  it('counts images and replaces them with the text', () => {
    const session = newSession();
    session.appendMessage(user('look'));
    const shot = session.appendMessage(
      toolResult([
        { type: 'text', text: 'screenshot' },
        { type: 'image', data: 'A'.repeat(4000), mimeType: 'image/png' },
      ]),
    );
    const kept = session.appendMessage(user('next'));
    session.appendCompaction('summary', kept, 1000);

    const trimmed = trimCompactedToolResults(journalOf(session));

    expect(resultText(trimmed, shot)).toBe(marker(10, 1));
  });

  it('uses the last compaction, also when it kept nothing', () => {
    const session = newSession();
    session.appendMessage(user('one'));
    const first = session.appendMessage(toolResult(LARGE));
    const kept = session.appendMessage(user('two'));
    const second = session.appendMessage(toolResult(LARGE));
    session.appendCompaction('summary', kept, 1000);
    const third = session.appendMessage(toolResult(LARGE));

    const once = trimCompactedToolResults(journalOf(session));
    expect(resultText(once, first)).toBe(marker(LARGE.length));
    expect(resultText(once, second)).toBe(LARGE);

    // Without a first kept entry Pi stores the compaction's own id.
    session.appendCompaction('summary', undefined as never, 1000);
    const twice = trimCompactedToolResults(journalOf(session));
    expect(resultText(twice, second)).toBe(marker(LARGE.length));
    expect(resultText(twice, third)).toBe(marker(LARGE.length));
  });

  it('ignores an older compaction inside the kept part', () => {
    const session = newSession();
    const first = session.appendMessage(user('one'));
    const old = session.appendMessage(toolResult(LARGE));
    const kept = session.appendMessage(user('two'));
    session.appendCompaction('older', first, 1000);
    session.appendCompaction('newer', kept, 1000);

    const trimmed = trimCompactedToolResults(journalOf(session));

    expect(resultText(trimmed, old)).toBe(marker(LARGE.length));
  });

  it('keeps what another branch without that compaction still uses', () => {
    const session = newSession();
    session.appendMessage(user('one'));
    const shared = session.appendMessage(toolResult(LARGE));
    const fork = session.appendMessage(user('fork here'));
    session.appendMessage(user('other branch'));
    session.branch(fork);
    const own = session.appendMessage(toolResult(LARGE));
    const kept = session.appendMessage(user('two'));
    session.appendCompaction('summary', kept, 1000);

    const trimmed = trimCompactedToolResults(journalOf(session));

    expect(resultText(trimmed, shared)).toBe(LARGE);
    expect(resultText(trimmed, own)).toBe(marker(LARGE.length));
  });

  it.each<[string, { keepCompactedToolResults?: boolean }, boolean]>([
    ['no setting', {}, false],
    ['undefined', { keepCompactedToolResults: undefined }, false],
    ['true', { keepCompactedToolResults: true }, false],
    ['false', { keepCompactedToolResults: false }, true],
  ])('is used for the stored copy with %s: %o', async (_, setting, trims) => {
    const session = newSession();
    session.appendMessage(user('one'));
    session.appendMessage(toolResult(LARGE));
    const kept = session.appendMessage(user('two'));
    session.appendCompaction('summary', kept, 1000);
    const journal = journalOf(session);
    const hostSessionFile = path.join(
      mkdtempSync(path.join(scratch, 'stored-')),
      'session.jsonl',
    );
    writeFileSync(hostSessionFile, journal);
    const stored: Uint8Array[] = [];

    await persistSessionFileToSandbox({
      sandbox: {
        run: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
        writeBinaryFile: async ({ content }: { content: Uint8Array }) => {
          stored.push(content);
        },
      } as unknown as Experimental_SandboxSession,
      sessionWorkDir: '/workspace',
      hostSessionFile,
      sessionFileName: 'session.jsonl',
      ...setting,
    });

    expect(stored).toHaveLength(1);
    expect(Buffer.from(stored[0]!).equals(journal)).toBe(!trims);
  });

  describe('returns the same buffer', () => {
    /** A journal that would be trimmed, as lines without the last newline. */
    function trimmableLines(): string[] {
      const session = newSession();
      session.appendMessage(user('one'));
      session.appendMessage(toolResult(LARGE));
      const kept = session.appendMessage(user('two'));
      session.appendCompaction('summary', kept, 1000);
      session.appendMessage(user('three'));
      return journalOf(session).toString().trimEnd().split('\n');
    }
    const edit = (line: string, change: Record<string, unknown>) =>
      JSON.stringify({ ...(JSON.parse(line) as object), ...change });

    it('only for the cases below', () => {
      const journal = Buffer.from(trimmableLines().join('\n'));
      expect(trimCompactedToolResults(journal)).not.toBe(journal);
    });

    it.each<[string, (lines: string[]) => string[]]>([
      ['an empty journal', () => []],
      ['no compaction', lines => lines.filter(l => !l.includes('"summary"'))],
      ['a missing header', lines => lines.slice(1)],
      [
        'an unknown version',
        ([header, ...rest]) => [edit(header!, { version: 4 }), ...rest],
      ],
      [
        'an unknown entry type',
        lines => [...lines.slice(0, -1), edit(lines.at(-1)!, { type: 'new' })],
      ],
      ['a cut last line', lines => [...lines.slice(0, -1), '{"type":"mess']],
      [
        'a damaged line in the middle',
        lines => lines.map(l => (l.includes('"two"') ? l.slice(0, -3) : l)),
      ],
      ['a missing parent', lines => lines.filter(l => !l.includes('"one"'))],
      ['a repeated id', lines => [...lines, lines.at(-1)!]],
      [
        'a first kept entry that is not in the journal',
        lines =>
          lines.map(l =>
            l.includes('"summary"')
              ? edit(l, { firstKeptEntryId: 'missing' })
              : l,
          ),
      ],
      [
        'an unknown kind of content',
        lines =>
          lines.map(l =>
            l.includes(LARGE)
              ? l.replace('"content":[', '"content":[{"type":"audio"},')
              : l,
          ),
      ],
    ])('%s', (_name, change) => {
      const journal = Buffer.from(change(trimmableLines()).join('\n'));
      expect(trimCompactedToolResults(journal)).toBe(journal);
    });
  });
});

/** Deterministic pseudo-random numbers (mulberry32). */
function createRandom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return { below, pick: <T>(items: readonly T[]): T => items[below(items.length)]! };
}

const SETTINGS = { enabled: true, reserveTokens: 1000, keepRecentTokens: 1500 };

function randomText(random: ReturnType<typeof createRandom>): string {
  const length = random.pick([5, 300, 2040, 2060, 9000]);
  return `${random.below(1e9)} "é\n😀" `.repeat(length).slice(0, length);
}

/** Append one random entry; branches only start after the last compaction. */
function appendRandomEntry(
  session: SessionManager,
  random: ReturnType<typeof createRandom>,
): void {
  const text = randomText(random);
  const branch = session.getBranch();
  const projected = buildSessionProjection(branch).entries.map(
    entry => entry.sourceEntry,
  );
  switch (random.below(16)) {
    case 0:
      session.appendMessage(user(text));
      return;
    case 1:
    case 2:
      session.appendMessage(assistant(text));
      return;
    case 3:
      session.appendCustomEntry('state', { text });
      return;
    case 4:
      session.appendCustomMessageEntry('note', text, true, { text });
      return;
    case 5:
      session.appendModelChange('anthropic', `model-${random.below(3)}`);
      return;
    case 6:
      session.appendThinkingLevelChange(random.pick(['off', 'high']));
      return;
    case 7: {
      const target = projected.findLast(
        entry =>
          entry.type === 'message' && entry.message.role === 'toolResult',
      );
      if (target) {
        session.appendContextEdit(
          target.id,
          random.pick([null, { content: 'edited' }]),
        );
      }
      return;
    }
    case 8: {
      const lastCompaction = branch.findLastIndex(
        entry => entry.type === 'compaction',
      );
      const target = random.pick(branch.slice(lastCompaction + 1));
      if (target) session.branch(target.id);
      return;
    }
    case 9: {
      const prepared = prepareCompaction(branch, SETTINGS);
      if (prepared) {
        session.appendCompaction(text, prepared.firstKeptEntryId, 1000);
      }
      return;
    }
    case 10: {
      // An extension can choose any entry that is still in context.
      const kept = random.pick([undefined, ...projected]);
      session.appendCompaction(text, kept?.id as never, 1000, {}, true);
      return;
    }
    default:
      session.appendMessage(
        toolResult(
          random.below(5) === 0
            ? [
                { type: 'text', text },
                { type: 'image', data: text, mimeType: 'image/png' },
              ]
            : text,
        ),
      );
  }
}

/** What Pi builds from a journal at one entry: the request and compaction. */
function piView(entries: SessionEntry[], leafId: string) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  for (
    let entry = byId.get(leafId);
    entry;
    entry = entry.parentId === null ? undefined : byId.get(entry.parentId)
  ) {
    branch.unshift(entry);
  }
  return {
    context: buildSessionContext(entries, leafId),
    compaction: prepareCompaction(branch, SETTINGS),
  };
}

describe('trimCompactedToolResults on random journals', () => {
  it('never changes what Pi sends or compacts, on any branch and any turn', () => {
    let trims = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const random = createRandom(seed);
      const session = newSession();
      session.appendMessage(user('start'));
      let stored: Buffer = Buffer.alloc(0);
      let persistedBytes = 0;
      for (let turn = 0; turn < 8; turn += 1) {
        for (let i = 0; i < 10; i += 1) appendRandomEntry(session, random);

        // Like a thread: Pi appends to the copy the last turn stored.
        const original = journalOf(session);
        const pending = Buffer.concat([
          stored,
          original.subarray(persistedBytes),
        ]);
        persistedBytes = original.length;
        stored = trimCompactedToolResults(pending);
        if (stored !== pending) trims += 1;

        const entries = parse(original);
        const trimmed = parse(stored);
        const parentIds = new Set(entries.map(entry => entry.parentId));
        for (const { id } of entries) {
          if (parentIds.has(id)) continue;
          expect(piView(trimmed, id), `seed ${seed} turn ${turn}`).toEqual(
            piView(entries, id),
          );
        }
        expect(trimmed.map(({ id, parentId }) => [id, parentId])).toEqual(
          entries.map(({ id, parentId }) => [id, parentId]),
        );
      }
    }
    // The property means nothing if the journals were never trimmed.
    expect(trims).toBeGreaterThan(150);
  }, 60_000);
});
