/**
 * Provider prompt caches match on identical request text. These tests run the
 * real Pi loop with Pi's own Anthropic and OpenAI providers, replace `fetch`,
 * and compare the request bodies of `host` and `vercel` sandboxes.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgent } from './create-agent.js';
import { createPatchedJustBashSandboxSession } from './just-bash-env.js';
import { IndexedInMemoryFs } from './just-bash-indexed-fs.js';
import type { SandboxOption, SandboxProvider } from './sandbox.js';
import { createThread, threadFromJSON } from './thread.js';

const vercel = vi.hoisted(() => ({
  create: vi.fn(),
  resume: vi.fn(),
}));
vi.mock('@ai-sdk/sandbox-vercel', () => ({
  createVercelNetworkSandboxSession: vercel.create,
  resumeVercelNetworkSandboxSession: vercel.resume,
}));

const UUID_DIR = /\/pi-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;

interface Block {
  type: string;
  text?: string;
  content?: unknown;
}

interface Turn {
  role: string;
  content: string | Block[];
}

/** One request, split into the parts a provider hashes in this order. */
interface Sent {
  tools: string;
  system: string;
  messages: Turn[];
}

type Reply = { text: string } | { tool: string; input: object };
type Script = (sent: Sent) => Reply | Promise<Reply>;

const sent: Sent[] = [];
let script: Script;

/** Cache markers move with the last message and are not part of the prompt. */
function withoutCacheMarkers(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, entry: unknown) =>
      key === 'cache_control' ? undefined : entry,
    ),
  );
}

function parseRequest(body: Record<string, unknown>): Sent {
  const { tools, system, messages, input } = withoutCacheMarkers(
    body,
  ) as Record<string, unknown>;
  const turns = (messages ?? input) as Turn[];
  // OpenAI carries the prompt as the first input item.
  return messages
    ? {
        tools: JSON.stringify(tools),
        system: JSON.stringify(system),
        messages: turns,
      }
    : {
        tools: JSON.stringify(tools),
        system: JSON.stringify(turns[0]),
        messages: turns.slice(1),
      };
}

function sse(events: { type: string; [field: string]: unknown }[]): Response {
  return new Response(
    events
      .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function anthropicResponse(reply: Reply, id: number): Response {
  const isText = 'text' in reply;
  const usage = { input_tokens: 1, output_tokens: 1 };
  return sse([
    {
      type: 'message_start',
      message: {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        model: 'mock',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: isText
        ? { type: 'text', text: '' }
        : { type: 'tool_use', id: `toolu_${id}`, name: reply.tool, input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: isText
        ? { type: 'text_delta', text: reply.text }
        : {
            type: 'input_json_delta',
            partial_json: JSON.stringify(reply.input),
          },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: {
        stop_reason: isText ? 'end_turn' : 'tool_use',
        stop_sequence: null,
      },
      usage,
    },
    { type: 'message_stop' },
  ]);
}

function openaiResponse(reply: Reply, id: number): Response {
  if (!('text' in reply)) throw new Error('OpenAI replies are text only.');
  const message = { type: 'message', id: `m_${id}`, role: 'assistant' };
  const part = { type: 'output_text', text: reply.text, annotations: [] };
  return sse([
    { type: 'response.created', response: { id: `r_${id}` } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...message, content: [] },
    },
    {
      type: 'response.content_part.added',
      output_index: 0,
      content_index: 0,
      item_id: message.id,
      part: { ...part, text: '' },
    },
    {
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      item_id: message.id,
      delta: reply.text,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { ...message, status: 'completed', content: [part] },
    },
    {
      type: 'response.completed',
      response: {
        id: `r_${id}`,
        status: 'completed',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]);
}

/** Runs on one shared filesystem, as with a reused container. */
function sharedFilesystemProvider(): SandboxProvider {
  const fs = new IndexedInMemoryFs();
  return {
    specificationVersion: 'harness-sandbox-v1',
    providerId: 'shared-filesystem',
    createSession: () => createPatchedJustBashSandboxSession({ fs }),
  };
}

const text = (turn: Turn | undefined): string =>
  typeof turn?.content === 'string'
    ? turn.content
    : (turn?.content ?? [])
        .map(block =>
          typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? (block.content as Block[]).map(part => part.text).join('')
              : (block.text ?? ''),
        )
        .join('');

/** Text of the newest message, without the exit code `bash` results end with. */
const lastText = ({ messages }: Sent): string =>
  text(messages.at(-1))
    .replace(/\(exit \d+\)\s*$/, '')
    .trim();

/** The absolute workspace path the newest prompt states. */
function statedCwd(request: Sent | undefined): string | undefined {
  if (!request) return undefined;
  return [
    ...(request.system + request.messages.map(text).join('\n')).matchAll(
      /<cwd>(?:\\n|\n)(\/[^\s\\<]+)(?:\\n|\n)<\/cwd>/g,
    ),
  ].at(-1)?.[1];
}

const skillLocation = ({ system }: Sent): string | undefined =>
  /<location>([^<]*)<\/location>/.exec(system)?.[1];

/** `next` starts with the whole of `previous`. */
function expectExtends(next: Sent | undefined, previous: Sent | undefined) {
  expect(next?.tools).toBe(previous?.tools);
  expect(next?.system).toBe(previous?.system);
  expect(
    JSON.stringify(next?.messages.slice(0, previous?.messages.length)),
  ).toBe(JSON.stringify(previous?.messages));
}

const MODELS = [
  'anthropic/claude-sonnet-4-6',
  // Pi sends later system messages in place to this model.
  'anthropic/claude-sonnet-5-5',
  'openai/gpt-5.1',
];

let rootDir: string;
beforeEach(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-prefix-'));
  sent.length = 0;
  script = () => ({ text: 'done' });
  vercel.create.mockReset();
  vercel.resume.mockReset();
  vi.stubGlobal('fetch', async (input: string | URL | Request, init = {}) => {
    const request = new Request(input, init);
    const parsed = parseRequest(
      (await request.json()) as Record<string, unknown>,
    );
    const id = sent.push(parsed);
    const reply = await Promise.race([
      script(parsed),
      new Promise<never>((_, reject) => {
        const abort = () => {
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (request.signal.aborted) abort();
        else request.signal.addEventListener('abort', abort);
      }),
    ]);
    return request.url.includes('anthropic')
      ? anthropicResponse(reply, id)
      : openaiResponse(reply, id);
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(rootDir, { recursive: true, force: true });
});

function agentFor(sandbox: SandboxOption, model = MODELS[0]) {
  return createAgent({
    model: model ?? '',
    sandbox,
    credentials: {
      type: 'apiKeys',
      keys: { anthropic: 'test-key', openai: 'test-key' },
    },
  });
}

const host = (dir = rootDir): SandboxOption => ({
  type: 'host',
  rootDir: dir,
  isolation: 'external',
});

/** The fake Vercel API: every sandbox starts with the files of `snapshot`. */
function useVercel(
  snapshot?: Record<string, string>,
  settings: object = { source: { type: 'snapshot', snapshotId: 'snap_1' } },
): SandboxOption {
  const create = async () => {
    const fs = new IndexedInMemoryFs();
    for (const [file, content] of Object.entries(snapshot ?? {})) {
      await fs.mkdir(path.posix.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
    return createPatchedJustBashSandboxSession({ fs });
  };
  vercel.create.mockImplementation(create);
  vercel.resume.mockImplementation(create);
  return {
    type: 'vercel',
    ...(snapshot ? settings : {}),
  };
}

const SANDBOXES: [string, () => SandboxOption][] = [
  ['host', () => host()],
  ['vercel', () => useVercel()],
];

describe.each(SANDBOXES)('%s sandbox', { timeout: 60_000 }, (type, sandbox) => {
  it.each(MODELS)(
    'sends each thread turn as an extension of the last: %s',
    async model => {
      const agent = agentFor(sandbox(), model);
      let thread = createThread();
      for (const prompt of ['one', 'two', 'three']) {
        await agent.run({ prompt, thread });
        thread = threadFromJSON(structuredClone(thread.toJSON()));
      }
      expect(sent).toHaveLength(3);
      expectExtends(sent[1], sent[0]);
      expectExtends(sent[2], sent[1]);
      expect(new Set(sent.map(statedCwd)).size).toBe(1);
    },
  );

  it.each(MODELS)(
    'shares everything before the prompt between fresh runs: %s',
    async model => {
      const agent = agentFor(sandbox(), model);
      await agent.run({ prompt: 'one' });
      await agent.run({ prompt: 'two' });
      expect(sent[1]?.tools).toBe(sent[0]?.tools);
      expect(sent[1]?.system).toBe(sent[0]?.system);
      expect(sent[0]?.system).not.toMatch(UUID_DIR);
      expect(
        sent.map(request => text(request.messages[0]).slice(0, 3)),
      ).toEqual(['one', 'two']);
    },
  );

  it('states the directory that commands run in', async () => {
    script = request =>
      request.messages.length === 1
        ? { tool: 'bash', input: { command: 'pwd' } }
        : { text: lastText(request) };
    const { text: pwd } = await agentFor(sandbox()).run({ prompt: 'where' });
    expect(pwd).toMatch(/\/pi_workspace$/);
    expect(statedCwd(sent[0])).toBe(pwd);
  });

  it('names project files and skills by paths that work and stay the same', async () => {
    const agent = agentFor(sandbox());
    const files = [
      { path: 'AGENTS.md', text: 'Project rules.' },
      {
        path: '.agents/skills/demo/SKILL.md',
        text: '---\nname: demo\ndescription: A demo skill.\n---\nBody',
      },
    ];
    script = request =>
      request.messages.length === 1
        ? { tool: 'read', input: { file_path: skillLocation(request) } }
        : { text: lastText(request) };
    const first = await agent.run({ prompt: 'one', files });
    await agent.run({ prompt: 'two', files });
    expect(sent[2]?.system).toBe(sent[0]?.system);
    expect(sent[0]?.system).toContain('Project rules.');
    expect(sent.map(skillLocation)).toEqual(
      sent.map(() => `${statedCwd(sent[0])}/.agents/skills/demo/SKILL.md`),
    );
    // The location the prompt shows can be read as it is.
    expect(first.text).toContain('A demo skill.');
  });

  if (type !== 'host') {
    it('keeps the files of 16 parallel runs apart', async () => {
      script = request => {
        const { messages } = request;
        const name = text(messages[0]).split('\n')[0];
        if (messages.length === 1) {
          return {
            tool: 'bash',
            input: { command: `ls -A; echo ${name} > same.txt; sleep 0.05` },
          };
        }
        return messages.length === 3
          ? { tool: 'bash', input: { command: 'cat same.txt' } }
          : { text: lastText(request) };
      };
      const agent = agentFor(sandbox());
      const names = Array.from({ length: 16 }, (_, index) => `run-${index}`);
      const results = await Promise.all(
        names.map(prompt => agent.run({ prompt })),
      );
      expect(results.map(result => result.text)).toEqual(names);
      // None of the directories had a file of another run.
      for (const { messages } of sent.filter(r => r.messages.length === 3)) {
        expect(text(messages[2])).not.toContain('same.txt');
      }
      const first = sent.filter(request => request.messages.length === 1);
      expect(new Set(first.map(statedCwd)).size).toBe(16);
    });
  }

  it('keeps parallel copies of one thread on the same prefix', async () => {
    // Two copies in one host root can also mix their journals on main (#137).
    const separateRoots = type === 'host';
    const option = sandbox();
    const agent = agentFor(option);
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    const copies = Array.from({ length: 4 }, () => thread.clone());
    await Promise.all(
      copies.map(async (copy, index) => {
        let own = option;
        if (separateRoots) {
          const dir = path.join(rootDir, `copy-${index}`);
          await mkdir(dir);
          own = host(dir);
        }
        await agent.run({
          prompt: `copy ${index}`,
          thread: copy,
          sandbox: own,
        });
      }),
    );
    expect(sent).toHaveLength(5);
    // One copy keeps the name; the others cannot use it at the same time.
    const same = sent.slice(1).filter(r => statedCwd(r) === statedCwd(sent[0]));
    expect(same).toHaveLength(1);
    expectExtends(same[0], sent[0]);
    expect(new Set(sent.slice(1).map(statedCwd)).size).toBe(4);
  });
});

describe('host roots', { timeout: 60_000 }, () => {
  it('keeps 16 parallel runs in their own roots', async () => {
    script = request =>
      request.messages.length === 1
        ? {
            tool: 'write',
            input: {
              file_path: `${statedCwd(request)}/same.txt`,
              content: text(request.messages[0]).split('\n')[0],
            },
          }
        : { text: 'done' };
    const agent = agentFor(host());
    const roots = await Promise.all(
      Array.from({ length: 16 }, async (_, index) => {
        const dir = path.join(rootDir, `root-${index}`);
        await mkdir(dir);
        // One root's project file must never reach another root's prompt.
        await writeFile(path.join(dir, 'AGENTS.md'), `Rules of ${index}.`);
        await agent.run({ prompt: `run-${index}`, sandbox: host(dir) });
        return readFile(path.join(dir, 'same.txt'), 'utf8');
      }),
    );
    expect(roots).toEqual(roots.map((_, index) => `run-${index}`));
    for (const { system, messages } of sent) {
      const index = /^run-(\d+)/.exec(text(messages[0]))?.[1];
      expect(system).toContain(`Rules of ${index}.`);
      expect(system.match(/Rules of/g)).toHaveLength(1);
    }
  });
});

describe('host directory name', { timeout: 60_000 }, () => {
  const bash =
    (command: string): Script =>
    request =>
      request.messages.at(-1)?.role === 'user' &&
      !JSON.stringify(request.messages.at(-1)).includes('tool_result')
        ? { tool: 'bash', input: { command } }
        : { text: lastText(request) };

  it('reads and writes the root under the same path on every turn', async () => {
    const agent = agentFor(host());
    const thread = createThread();
    script = bash('pwd');
    const { text: first } = await agent.run({ prompt: 'one', thread });
    script = bash(`echo two > ${first}/note.txt; ls`);
    const { text: listing } = await agent.run({ prompt: 'two', thread });
    expect(listing).toBe('note.txt');
    script = request =>
      lastText(request).startsWith('three')
        ? { tool: 'read', input: { file_path: `${first}/note.txt` } }
        : { text: lastText(request) };
    const { text: note } = await agent.run({ prompt: 'three', thread });
    expect(note).toContain('two');
    // No directory of that name was made in the user's root.
    expect(await readdir(rootDir)).not.toContain(path.basename(first));
    expect(await readFile(path.join(rootDir, 'note.txt'), 'utf8')).toBe(
      'two\n',
    );
  });

  it('leaves a real directory of the same name reachable', async () => {
    await mkdir(path.join(rootDir, 'pi_workspace'));
    await writeFile(path.join(rootDir, 'pi_workspace/mine.txt'), 'mine');
    script = bash('pwd; cat /workspace/pi_workspace/mine.txt');
    const agent = agentFor(host());
    const { text: output } = await agent.run({ prompt: 'one' });
    expect(output).toBe('/workspace/pi_workspace-2\nmine');
    await agent.run({ prompt: 'two' });
    expect(sent[2]?.system).toBe(sent[0]?.system);
  });

  it('gives a thread a new name when its own exists in the root', async () => {
    const agent = agentFor(host());
    const thread = createThread();
    await agent.run({ prompt: 'one', thread });
    const name = path.basename(statedCwd(sent[0]) ?? '');
    expect(name).toMatch(/^pi_[0-9a-f]{16}$/);
    await mkdir(path.join(rootDir, name));
    await agent.run({ prompt: 'two', thread });
    expect(statedCwd(sent[1])).not.toBe(statedCwd(sent[0]));
    await agent.run({ prompt: 'three', thread });
    expectExtends(sent[2], sent[1]);
  });

  it('keeps two roots apart when one run never ends', async () => {
    const roots = ['a', 'b'].map(name => path.join(rootDir, name));
    for (const dir of roots) {
      await mkdir(dir);
      await writeFile(
        path.join(dir, 'AGENTS.md'),
        `Rules of ${path.basename(dir)}.`,
      );
    }
    const controller = new AbortController();
    const reachedProvider = vi.fn();
    script = () => {
      reachedProvider();
      return new Promise<Reply>(() => undefined);
    };
    const agent = agentFor(host());
    const stuck = agent.run({
      prompt: 'hang',
      sandbox: host(roots[0]),
      signal: controller.signal,
    });
    await vi.waitFor(() => {
      expect(reachedProvider).toHaveBeenCalled();
    }, 10_000);
    script = bash('pwd; cat AGENTS.md');
    const next = await agent.run({ prompt: 'one', sandbox: host(roots[1]) });
    controller.abort();
    await expect(stuck).rejects.toThrow();
    expect(next.text).toBe('/workspace/pi_workspace-2\nRules of b.');
    expect(sent[1]?.system).toContain('Rules of b.');
    expect(sent[1]?.system).not.toContain('Rules of a.');
  });
});

describe('sandboxes that can already have files', { timeout: 60_000 }, () => {
  const old = { '/home/user/pi_workspace/old.txt': 'old' };

  it.each<[string, () => SandboxOption]>([
    [
      'custom',
      () => ({ type: 'custom', provider: sharedFilesystemProvider() }),
    ],
    ['vercel snapshot', () => useVercel(old)],
    ['vercel template', () => useVercel(old, { template: { identity: 't' } })],
    ['vercel image of the caller', () => useVercel(old, { image: 'repo:v1' })],
  ])('get a new directory per run: %s', async (_name, sandbox) => {
    const agent = agentFor(sandbox());
    script = request =>
      request.messages.length === 1
        ? { tool: 'bash', input: { command: 'ls -A' } }
        : { text: lastText(request) };
    const files = [{ path: 'own.txt', text: 'own' }];
    const first = await agent.run({ prompt: 'one', files });
    const second = await agent.run({ prompt: 'two' });
    expect(first.text).toBe('own.txt');
    expect(second.text).not.toContain('.txt');
    const [one, , two] = sent.map(statedCwd);
    expect(one).toMatch(UUID_DIR);
    expect(two).toMatch(UUID_DIR);
    expect(two).not.toBe(one);
  });
});
