/**
 * Several built-in `edit` and `write` calls in one assistant message, through
 * the real Pi agent loop, which runs them in parallel. A Pi extension registers
 * a scripted in-process provider, as in `custom-sandbox.e2e.test.ts`.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createAgent } from './create-agent.js';
import { createSandbox } from './sandbox-handle.js';
import {
  createSandboxProvider,
  type SandboxOption,
  type SandboxProvider,
} from './sandbox.js';

type SandboxSession = Awaited<ReturnType<SandboxProvider['createSession']>>;
type TextWrite = Parameters<SandboxSession['writeTextFile']>[0];

interface ToolCall {
  name: 'edit' | 'write' | 'submitResult';
  arguments: Record<string, unknown>;
}

function edit(file_path: string, old_string: string, new_string: string) {
  return {
    name: 'edit',
    arguments: { file_path, old_string, new_string },
  } satisfies ToolCall;
}

function write(file_path: string, content: string) {
  return {
    name: 'write',
    arguments: { file_path, content },
  } satisfies ToolCall;
}

/** Register `fake/model`: one message with every tool call, then "done". */
function parallelCallsProvider(
  toolCalls: readonly ToolCall[],
): ExtensionFactory & { toolResults: string[] } {
  const toolResults: string[] = [];
  const factory: ExtensionFactory = pi => {
    pi.registerProvider('fake', {
      baseUrl: 'http://fake.invalid',
      apiKey: 'fake-key',
      api: 'fake-api',
      models: [
        {
          id: 'model',
          name: 'Fake',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 1_000,
        },
      ],
      streamSimple: (_model, context) => {
        const results = (
          context.messages as { role: string; content: { text?: string }[] }[]
        ).filter(message => message.role === 'toolResult');
        toolResults.push(
          ...results.map(result => result.content[0]?.text ?? ''),
        );
        const reason = results.length === 0 ? 'toolUse' : 'stop';
        const stream = createAssistantMessageEventStream();
        stream.push({
          type: 'done',
          reason,
          message: {
            role: 'assistant',
            content:
              results.length === 0
                ? toolCalls.map((call, index) => ({
                    type: 'toolCall',
                    id: `call-${index}`,
                    ...call,
                  }))
                : [{ type: 'text', text: 'done' }],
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
            stopReason: reason,
            timestamp: Date.now(),
          },
        } as never);
        return stream;
      },
    });
  };
  return Object.assign(factory, { toolResults });
}

/** Route `writeTextFile` through `onWrite`, also on the restricted view. */
function overrideWrites<T extends object>(
  session: T,
  onWrite: (input: TextWrite, write: () => PromiseLike<void>) => Promise<void>,
): T {
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      if (property === 'restricted') {
        return () => overrideWrites(method() as object, onWrite);
      }
      return property === 'writeTextFile'
        ? (input: TextWrite) =>
            onWrite(input, () => method(input) as PromiseLike<void>)
        : method;
    },
  });
}

/** A custom sandbox whose tool writes go through `onWrite`. */
function customSandbox(
  onWrite: (input: TextWrite, write: () => PromiseLike<void>) => Promise<void>,
): SandboxOption {
  const base = createSandboxProvider({ type: 'virtual' });
  return {
    type: 'custom',
    provider: {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'custom-e2e',
      createSession: async options =>
        overrideWrites(await base.createSession(options), onWrite),
    },
  };
}

const slowSandbox = () =>
  customSandbox(async (_input, write) => {
    await new Promise(resolve => setTimeout(resolve, 10));
    await write();
  });

function agentWith(provider: ExtensionFactory) {
  return createAgent({
    model: 'fake/model',
    credentials: { type: 'apiKeys', keys: { fake: 'x' } },
    pi: { extensions: [provider] },
  });
}

/** Run `toolCalls` in one message on a new sandbox seeded with `a.txt`. */
async function runToolCalls(
  option: SandboxOption,
  seed: string,
  toolCalls: readonly ToolCall[],
) {
  const provider = parallelCallsProvider(toolCalls);
  const sandbox = await createSandbox(option);
  const changes: string[] = [];
  const toolResultEvents: unknown[] = [];
  try {
    await sandbox.writeFile('a.txt', seed);
    const result = await agentWith(provider).run({
      prompt: 'go',
      sandbox,
      timeoutMs: 20_000,
      events: {
        onFileChange: change => changes.push(`${change.change} ${change.path}`),
        onToolResult: ({ output }) => toolResultEvents.push(output),
      },
    });
    return {
      text: await sandbox.readTextFile('a.txt'),
      files: Object.fromEntries(
        result.files.map(file => [
          file.path,
          Buffer.from(file.bytes).toString('utf8'),
        ]),
      ),
      toolResults: provider.toolResults,
      toolResultEvents,
      changes,
    };
  } finally {
    await sandbox.destroy();
  }
}

describe('parallel edits of one file (end to end)', { timeout: 60_000 }, () => {
  describe.each(['virtual', 'host', 'custom'] as const)(
    'on the %s sandbox',
    type => {
      async function run(seed: string, toolCalls: readonly ToolCall[]) {
        if (type === 'virtual') return runToolCalls('virtual', seed, toolCalls);
        if (type === 'custom') {
          return runToolCalls(slowSandbox(), seed, toolCalls);
        }
        const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-edits-'));
        try {
          const result = await runToolCalls(
            { type: 'host', isolation: 'external', rootDir },
            seed,
            toolCalls,
          );
          await expect(
            readFile(path.join(rootDir, 'a.txt'), 'utf8'),
          ).resolves.toBe(result.text);
          return result;
        } finally {
          await rm(rootDir, { recursive: true, force: true });
        }
      }

      it('keeps every edit and reports them in call order', async () => {
        const indexes = Array.from({ length: 16 }, (_, index) => index);
        const result = await run(
          indexes.map(index => `<${index}:old>`).join('\n'),
          indexes.map(index =>
            edit('a.txt', `<${index}:old>`, `<${index}:new>`),
          ),
        );

        const expected = indexes.map(index => `<${index}:new>`).join('\n');
        expect(result.text).toBe(expected);
        expect(result.files).toEqual({ 'a.txt': expected });
        const reported = indexes.map(() => 'Edited a.txt');
        expect(result.toolResults).toEqual(reported);
        expect(result.toolResultEvents).toEqual(reported);
        expect(result.changes).toEqual(indexes.map(() => 'modify a.txt'));
      });

      it('applies writes and edits in call order', async () => {
        const result = await run('seed', [
          write('a.txt', 'first'),
          write('a.txt', 'one two'),
          edit('a.txt', 'one', '1'),
          edit('a.txt', 'two', '2'),
        ]);

        expect(result.text).toBe('1 2');
        expect(result.toolResults).toEqual([
          'Wrote a.txt',
          'Wrote a.txt',
          'Edited a.txt',
          'Edited a.txt',
        ]);
      });

      it('reports an edit whose text an earlier edit removed, and goes on', async () => {
        const result = await run('one two', [
          edit('a.txt', 'one', '1'),
          edit('a.txt', 'one', 'lost'),
          edit('a.txt', 'two', '2'),
        ]);

        expect(result.text).toBe('1 2');
        expect(result.toolResults).toEqual([
          'Edited a.txt',
          'Text to replace was not found in a.txt',
          'Edited a.txt',
        ]);
        expect(result.changes).toEqual(['modify a.txt', 'modify a.txt']);
      });
    },
  );

  it('keeps the edits of two runs that share one sandbox', async () => {
    const sandbox = await createSandbox(slowSandbox());
    const indexes = Array.from({ length: 8 }, (_, index) => index);
    try {
      await sandbox.writeFile(
        'a.txt',
        ['x', 'y'].flatMap(run => indexes.map(i => `<${run}${i}:old>`)).join(),
      );
      await Promise.all(
        ['x', 'y'].map(run =>
          agentWith(
            parallelCallsProvider(
              indexes.map(i =>
                edit('a.txt', `<${run}${i}:old>`, `<${run}${i}:new>`),
              ),
            ),
          ).run({ prompt: 'go', sandbox, timeoutMs: 20_000 }),
        ),
      );

      await expect(sandbox.readTextFile('a.txt')).resolves.toBe(
        ['x', 'y'].flatMap(run => indexes.map(i => `<${run}${i}:new>`)).join(),
      );
    } finally {
      await sandbox.destroy();
    }
  });

  it('finishes queued edits when submitResult ends the turn', async () => {
    const sandbox = await createSandbox(slowSandbox());
    try {
      await sandbox.writeFile('a.txt', 'one two three');
      const result = await agentWith(
        parallelCallsProvider([
          edit('a.txt', 'one', '1'),
          edit('a.txt', 'two', '2'),
          edit('a.txt', 'three', '3'),
          { name: 'submitResult', arguments: { ok: true } },
        ]),
      ).run({
        prompt: 'go',
        sandbox,
        schema: z.object({ ok: z.boolean() }),
        timeoutMs: 20_000,
      });

      expect(result.data).toEqual({ ok: true });
      await expect(sandbox.readTextFile('a.txt')).resolves.toBe('1 2 3');
    } finally {
      await sandbox.destroy();
    }
  });

  it('does not start a queued edit after the run is aborted', async () => {
    const abort = new AbortController();
    const writes: string[] = [];
    const sandbox = await createSandbox(
      customSandbox(async (input, write) => {
        writes.push(input.content);
        if (writes.length === 2) {
          abort.abort(new Error('caller left'));
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        await write();
      }),
    );
    try {
      await sandbox.writeFile('a.txt', 'one two three');
      await expect(
        agentWith(
          parallelCallsProvider([
            edit('a.txt', 'one', '1'),
            edit('a.txt', 'two', '2'),
            edit('a.txt', 'three', '3'),
          ]),
        ).run({ prompt: 'go', sandbox, signal: abort.signal }),
      ).rejects.toThrow('caller left');

      // The seed is the first write and the edit in progress the second.
      expect(writes).toEqual(['one two three', '1 two three']);
      await expect(sandbox.readTextFile('a.txt')).resolves.toBe('1 two three');
    } finally {
      await sandbox.destroy();
    }
  });
});
