import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  HarnessV1NetworkSandboxSession,
  HarnessV1PromptControl,
  HarnessV1Session,
  HarnessV1StreamPart,
} from '@ai-sdk/harness';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import {
  DefaultResourceLoader,
  SettingsManager,
  type ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import { createPiSession } from './pi-session';

/*
 * Pi's real resource loader and agent session, unlike `pi-session.test.ts`:
 * disposing a Pi session invalidates the extension runtime its loader still
 * holds, and a mocked loader hides that.
 */
describe('Pi extension runtime across turns', () => {
  it('keeps extension actions live when the tool set changes between turns', async () => {
    const extension = createProbeExtension();
    const session = await startSession('tools-change', {
      extensionFactories: [extension.factory],
    });

    await prompt(session, ['a']);
    await prompt(session, ['a', 'b']);
    await prompt(session, ['a', 'b']);
    await prompt(session, ['a']);

    expect(extension.turns.map(turn => turn.activeUserTools)).toEqual([
      ['a'],
      ['a', 'b'],
      ['a', 'b'],
      ['a'],
    ]);
    await session.doDestroy();
  });

  it('keeps extension actions live when a continued turn has other tools', async () => {
    const extension = createProbeExtension();
    const session = await startSession('continue-tools-change', {
      extensionFactories: [extension.factory],
    });

    await prompt(session, ['a']);
    const parts: HarnessV1StreamPart[] = [];
    await settle(
      await session.doContinueTurn({
        tools: [{ name: 'b' }],
        emit: part => parts.push(part),
      }),
      parts,
    );

    expect(extension.turns.map(turn => turn.activeUserTools)).toEqual([
      ['a'],
      ['b'],
    ]);
    await session.doDestroy();
  });

  it('keeps extension actions live when a session parked mid-turn resumes with other tools', async () => {
    const extension = createProbeExtension({ firstReplyCallsTool: 'a' });
    const settings = { extensionFactories: [extension.factory] };
    const session = await startSession('parked-tools-change', settings);

    const parts: HarnessV1StreamPart[] = [];
    const parked = await session.doPromptTurn({
      prompt: 'go',
      tools: [{ name: 'a' }],
      emit: part => parts.push(part),
    });
    await expect
      .poll(() => parts.some(part => part.type === 'tool-call'))
      .toBe(true);
    const state = await session.doDetach();

    const resumed = await startSession('parked-tools-change', settings, {
      isResume: true,
      resumeSessionFileName: (state.data as { sessionFileName?: string })
        .sessionFileName,
    });
    expect(resumed.doStop).toBe(session.doStop);
    await parked.submitToolResult({ toolCallId: 'call-1', output: 'done' });
    await settle(parked, parts);
    await prompt(resumed, ['b']);

    expect(extension.turns.map(turn => turn.activeUserTools)).toEqual([
      ['a'],
      ['b'],
    ]);
    await resumed.doDestroy();
  });

  it('gives a rebuilt session the context files the previous turn wrote', async () => {
    const extension = createProbeExtension();
    const files = new Map<string, string>();
    const session = await startSession(
      'context-file-change',
      { extensionFactories: [extension.factory] },
      { files },
    );

    await prompt(session, ['a']);
    files.set('AGENTS.md', 'Written mid-session.');
    await prompt(session, ['b']);

    expect(
      extension.turns.map(turn =>
        turn.systemPrompt.includes('Written mid-session.'),
      ),
    ).toEqual([false, true]);
    await session.doDestroy();
  });

  it('does not share one extension runtime between sessions on a supplied loader', async () => {
    const extension = createProbeExtension();
    const resourceLoader = createRealResourceLoader(extension.factory);
    const first = await startSession('shared-loader-1', { resourceLoader });
    const second = await startSession('shared-loader-2', { resourceLoader });

    await prompt(first, ['a']);
    await prompt(second, ['a']);
    await first.doDestroy();
    await prompt(second, ['a']);

    expect(extension.turns).toHaveLength(3);
    await second.doDestroy();
  });

  it('reloads every session on a shared mirror after one of them synced a new skill', async () => {
    const files = new Map<string, string>();
    const start = async () => {
      const extension = createProbeExtension();
      const session = await startSession(
        'shared-mirror',
        { extensionFactories: [extension.factory] },
        { files },
      );
      const expanded = async () => {
        await prompt(session, ['a'], '/skill:new');
        return extension.turns.at(-1)?.prompt.includes('Steps of the skill.');
      };
      return { session, expanded };
    };
    const first = await start();
    const second = await start();
    const idle = await start();
    expect(await first.expanded()).toBe(false);
    expect(await second.expanded()).toBe(false);

    files.set(
      '.pi/skills/new/SKILL.md',
      '---\nname: new\ndescription: A new skill.\n---\nSteps of the skill.',
    );
    // The first sync copies the file, so the others find nothing to copy.
    expect(await first.expanded()).toBe(true);
    expect(await second.expanded()).toBe(true);
    // Its first turn skips the sync, but the mirror moved on since it loaded.
    expect(await idle.expanded()).toBe(true);

    // A session that starts later can be the one whose sync changes the mirror.
    files.delete('.pi/skills/new/SKILL.md');
    const late = await start();
    expect(await first.expanded()).toBe(false);
    expect(await second.expanded()).toBe(false);

    for (const { session } of [first, second, idle, late]) {
      await session.doDestroy();
    }
  });

  it('reloads after another session changed the mirror in a sync that failed', async () => {
    const files = new Map<string, string>();
    const unreadable = new Set<string>();
    const extension = createProbeExtension();
    const settings = { extensionFactories: [extension.factory] };
    const first = await startSession('failed-sync', settings, {
      files,
      unreadable,
    });
    const second = await startSession('failed-sync', settings, {
      files,
      unreadable,
    });
    await prompt(first, ['a']);
    await prompt(second, ['a']);

    files.set(
      '.pi/skills/new/SKILL.md',
      '---\nname: new\ndescription: A new skill.\n---\nSteps of the skill.',
    );
    files.set('AGENTS.md', 'Written mid-session.');
    unreadable.add('AGENTS.md');
    await expect(prompt(first, ['a'])).rejects.toThrow('disappeared');
    files.delete('AGENTS.md');
    await prompt(second, ['a'], '/skill:new');

    expect(extension.turns.at(-1)?.prompt).toContain('Steps of the skill.');
    await first.doDestroy();
    await second.doDestroy();
  });

  it.each([
    { change: 'the tool set', tools: ['b'], file: undefined },
    { change: 'a context file', tools: ['a'], file: 'Written mid-session.' },
  ])(
    'retries a failed reload on the next turn after $change changed',
    async ({ tools, file }) => {
      const extension = createProbeExtension();
      const resourceLoader = createRealResourceLoader(extension.factory);
      const files = new Map<string, string>();
      const session = await startSession(
        `failed-reload-${tools.join()}`,
        { resourceLoader },
        { files },
      );
      await prompt(session, ['a']);

      if (file) files.set('AGENTS.md', file);
      const reload = resourceLoader.reload.bind(resourceLoader);
      resourceLoader.reload = () => Promise.reject(new Error('reload failed'));
      await expect(prompt(session, tools)).rejects.toThrow('reload failed');

      let reloads = 0;
      resourceLoader.reload = options => {
        reloads += 1;
        return reload(options);
      };
      await prompt(session, tools);

      expect(reloads).toBe(1);
      expect(extension.turns.map(turn => turn.activeUserTools)).toEqual([
        ['a'],
        tools,
      ]);
      await session.doDestroy();
    },
  );
});

/**
 * An extension that supplies the model and, before every turn, records what
 * it sees through `pi.*`. A stale runtime makes that call throw, so the turn
 * goes unrecorded.
 */
function createProbeExtension(options: { firstReplyCallsTool?: string } = {}) {
  const turns: {
    activeUserTools: string[];
    prompt: string;
    systemPrompt: string;
  }[] = [];
  let toolToCall = options.firstReplyCallsTool;
  const factory: ExtensionFactory = pi => {
    pi.registerProvider('fake', {
      baseUrl: 'http://fake.invalid',
      apiKey: 'test-key',
      api: 'fake-api',
      models: [
        {
          id: 'model',
          name: 'Fake',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 1000,
        },
      ],
      streamSimple: () => {
        const stream = createAssistantMessageEventStream();
        const stopReason = toolToCall ? 'toolUse' : 'stop';
        const message = {
          role: 'assistant' as const,
          content: toolToCall
            ? [
                {
                  type: 'toolCall' as const,
                  id: 'call-1',
                  name: toolToCall,
                  arguments: {},
                },
              ]
            : [{ type: 'text' as const, text: 'ok' }],
          api: 'fake-api',
          provider: 'fake',
          model: 'model',
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason,
          timestamp: Date.now(),
        } as const;
        toolToCall = undefined;
        queueMicrotask(() => {
          stream.push({ type: 'done', reason: stopReason, message } as never);
        });
        return stream;
      },
    });
    pi.on('before_agent_start', event => {
      turns.push({
        activeUserTools: pi
          .getActiveTools()
          .filter(name => name === 'a' || name === 'b')
          .sort(),
        prompt: event.prompt,
        systemPrompt: event.systemPrompt,
      });
    });
  };
  return { factory, turns };
}

function createRealResourceLoader(
  extensionFactory: ExtensionFactory,
): DefaultResourceLoader {
  const root = path.join(tmpdir(), 'runcell-extension-runtime-test');
  return new DefaultResourceLoader({
    cwd: path.join(root, 'workspace'),
    agentDir: path.join(root, 'agent'),
    settingsManager: SettingsManager.inMemory(),
    extensionFactories: [extensionFactory],
    noExtensions: true,
  });
}

function startSession(
  name: string,
  settings: Parameters<typeof createPiSession>[0]['settings'],
  options: {
    files?: ReadonlyMap<string, string>;
    /** Files that are listed but fail to read. */
    unreadable?: ReadonlySet<string>;
    isResume?: boolean;
    resumeSessionFileName?: string;
  } = {},
): Promise<HarnessV1Session> {
  const { files = new Map<string, string>(), isResume = false } = options;
  return createPiSession({
    sessionId: `extension-runtime-${name}`,
    sandboxSession: createSandboxSession(files, options.unreadable),
    sessionWorkDir: `/sandbox/extension-runtime-${name}`,
    skills: [],
    settings: { model: 'fake/model', ...settings },
    isResume,
    ...(options.resumeSessionFileName
      ? { resumeSessionFileName: options.resumeSessionFileName }
      : {}),
  });
}

async function prompt(
  session: HarnessV1Session,
  tools: readonly string[],
  text = 'go',
): Promise<void> {
  const parts: HarnessV1StreamPart[] = [];
  await settle(
    await session.doPromptTurn({
      prompt: text,
      tools: tools.map(name => ({ name })),
      emit: part => parts.push(part),
    }),
    parts,
  );
}

async function settle(
  control: HarnessV1PromptControl,
  parts: readonly HarnessV1StreamPart[],
): Promise<void> {
  await control.done;
  expect(parts.filter(part => part.type === 'error')).toEqual([]);
}

/** A sandbox whose workspace holds `files`, keyed by relative path. */
function createSandboxSession(
  files: ReadonlyMap<string, string>,
  unreadable: ReadonlySet<string> = new Set(),
): HarnessV1NetworkSandboxSession {
  const sandbox = {
    defaultWorkingDirectory: '/sandbox',
    destroy: async () => {},
    readBinaryFile: async ({ path: filePath }: { path: string }) => {
      const file = [...files.keys()].find(name =>
        filePath.endsWith(`/${name}`),
      );
      return file === undefined || unreadable.has(file)
        ? undefined
        : Buffer.from(files.get(file)!);
    },
    restricted: () => sandbox,
    run: async () => ({
      stdout: ['directories', 'files', ...files.keys(), ''].join('\0'),
      stderr: '',
      exitCode: 0,
    }),
    stop: async () => {},
    writeBinaryFile: async () => {},
    writeTextFile: async () => {},
  };
  return sandbox as unknown as HarnessV1NetworkSandboxSession;
}
