import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSandboxProvider } from '../../agent/src/sandbox';
import { createPiPathMapper } from './pi-paths';
import { createPiRemoteOps, type PiRemoteOps } from './pi-remote-ops';

/*
 * The early stop relies on how just-bash's grep orders files, skips hidden
 * ones and globs operands. These tests run the real virtual sandbox and
 * compare every result with the plain search.
 */

const WORK_DIR = '/workspace';
const FILE_COUNT = 240;

type SandboxCall = (
  method: 'run' | 'listDirectory' | 'stat' | 'readTextFile',
  argument: string,
) => void | Promise<void>;

/** Reports the calls the grep tool makes, before they reach the sandbox. */
function observe(
  sandbox: Experimental_SandboxSession,
  onCall: SandboxCall,
): Experimental_SandboxSession {
  return new Proxy(sandbox, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const method = value.bind(target) as (options: object) => unknown;
      if (
        property !== 'run' &&
        property !== 'listDirectory' &&
        property !== 'stat' &&
        property !== 'readTextFile'
      ) {
        return method;
      }
      return async (options: { command?: string; path?: string }) => {
        await onCall(property, options.command ?? options.path ?? '');
        return method(options);
      };
    },
  });
}

function remoteOps(
  sandbox: Experimental_SandboxSession,
  stopGrepEarly: boolean,
): PiRemoteOps {
  return createPiRemoteOps({
    sandbox,
    paths: createPiPathMapper({
      hostWorkDir: '/nonexistent-host',
      sandboxWorkDir: WORK_DIR,
    }),
    stopGrepEarly,
  });
}

async function createTree(
  extraFiles: Record<string, string | Uint8Array> = {},
): Promise<Experimental_SandboxSession> {
  const sandbox = await createSandboxProvider({
    type: 'virtual',
  }).createSession();
  const files: Record<string, string | Uint8Array> = { ...extraFiles };
  for (let index = 0; index < FILE_COUNT; index += 1) {
    const name = `src/d${Math.floor(index / 40)}/f${index}.${index % 5 ? 'ts' : 'md'}`;
    files[name] = Array.from(
      { length: 6 },
      (_, line) => `const value${line} = ${index};`,
    )
      .concat(index % 4 === 0 ? 'SOMETIMES here' : 'let other;')
      .concat(index === 200 ? 'RARE\n' : 'end   \n')
      .join('\n');
  }
  for (const [name, content] of Object.entries(files)) {
    await sandbox.writeBinaryFile({
      path: `${WORK_DIR}/${name}`,
      content:
        typeof content === 'string'
          ? new TextEncoder().encode(content)
          : content,
    });
  }
  return sandbox;
}

function outcome(promise: Promise<string>): Promise<string> {
  return promise.catch((error: Error) => `threw ${error.message}`);
}

const PATTERNS = [
  'const',
  'SOMETIMES',
  'RARE',
  'ABSENT',
  '^',
  'end',
  'CONST',
  'const|let',
  '\\bvalue[0-9]\\b',
  '(bad',
  '',
];

const OPTIONS: Parameters<PiRemoteOps['grepFiles']>[1][] = [
  {},
  { limit: 1 },
  { limit: 7 },
  { limit: 100_000 },
  { limit: 0 },
  { context: 2 },
  { ignoreCase: true },
  { literal: true },
  { glob: '*.ts' },
  { glob: '*.{ts,md}' },
  { glob: 'f1*' },
  { glob: '*.none' },
  { path: 'src' },
  { path: 'src/d1' },
  { path: 'src/d0/f0.md' },
  { path: 'missing' },
];

const TREES: Record<string, Record<string, string | Uint8Array>> = {
  'plain names': {},
  'hidden, empty, binary and unterminated files': {
    '.hidden/a.ts': 'const hidden\n',
    'src/.dot.ts': 'const dot\n',
    'src/a-empty.ts': '',
    'src/a-open.ts': 'const without newline',
    'src/a-binary.ts': new Uint8Array([99, 111, 110, 115, 116, 0, 255, 10]),
    'src/a-crlf.ts': 'const a\r\nconst b\r\n',
  },
  'names grep would glob': {
    '[id].tsx': 'const page\n',
    'app/[slug]/[...all].tsx': 'const all\n',
    'app/[slug]/page.tsx': 'const page\n',
    'a*b.ts': 'const star\n',
    'a?b.ts': 'const mark\n',
    'axb.ts': 'const decoy\n',
  },
  'names a shell could misread': {
    'new\nline.ts': 'const newline\n',
    "it's $HOME `x`.ts": 'const quotes\n',
    'back\\slash.ts': 'const backslash\n',
    ' padded .ts': 'const padded\n',
  },
  'a leading dash': { '-lead.ts': 'const dash\n', '-r': 'const flag\n' },
  'globs that cannot be escaped': {
    'a**b/[x].ts': 'const stars\n',
    '"[q]".ts': 'const quoted\n',
    '"[q]"': 'const quoted\n',
  },
};

describe.each(Object.entries(TREES))('grep early stop with %s', (_, extra) => {
  let sandbox: Experimental_SandboxSession;
  beforeAll(async () => {
    sandbox = await createTree(extra);
  });

  it('returns what the whole search returns', async () => {
    const whole = remoteOps(sandbox, false);
    const early = remoteOps(sandbox, true);
    for (const pattern of PATTERNS) {
      for (const options of OPTIONS) {
        expect(
          await outcome(early.grepFiles(pattern, options)),
          JSON.stringify({ pattern, options }),
        ).toBe(await outcome(whole.grepFiles(pattern, options)));
      }
    }
  }, 60_000);
});

describe('grep early stop', () => {
  async function commandsOf(
    sandbox: Experimental_SandboxSession,
    stopGrepEarly: boolean,
    ...search: Parameters<PiRemoteOps['grepFiles']>
  ): Promise<{ commands: string[]; output: string }> {
    const commands: string[] = [];
    const observed = observe(sandbox, (method, argument) => {
      if (method === 'run') commands.push(argument);
    });
    const output = await remoteOps(observed, stopGrepEarly).grepFiles(
      ...search,
    );
    return { commands, output };
  }

  it('searches only the first files when they fill the limit', async () => {
    const sandbox = await createTree({ '[id].tsx': 'const page\n' });
    const { commands, output } = await commandsOf(sandbox, true, 'const', {});
    expect(output.split('\n')).toHaveLength(100);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("'[[]id].tsx' 'src/d0/f0.md'");
    expect(commands[0]).not.toContain('src/d5');
  });

  it('runs only the usual command when a match is rare or missing', async () => {
    const sandbox = await createTree();
    for (const pattern of ['ABSENT', 'RARE', 'SOMETIMES']) {
      const whole = await commandsOf(sandbox, false, pattern, {});
      expect(whole.commands).toHaveLength(1);
      expect(await commandsOf(sandbox, true, pattern, {})).toEqual(whole);
    }
  });

  it('falls back to the usual command when a probe falls short', async () => {
    const sandbox = await createTree();
    // The word is common, but the pattern matches nothing.
    const whole = await commandsOf(sandbox, false, 'const$', {});
    const early = await commandsOf(sandbox, true, 'const$', {});
    expect(early.output).toBe('No matches found');
    expect(early.commands).toHaveLength(2);
    expect(early.commands[1]).toBe(whole.commands[0]);
  });

  it('leaves symlinks to the whole search', async () => {
    const sandbox = await createTree();
    await sandbox.run({
      command:
        'ln -s src/d1 a-dir; ln -s src/d0/f0.md b-file; ln -s nowhere c-gone; ln -s . d-loop',
      workingDirectory: WORK_DIR,
    });
    const whole = await commandsOf(sandbox, false, 'const', { limit: 300 });
    expect(whole.output).toContain('a-dir/');
    expect(await commandsOf(sandbox, true, 'const', { limit: 300 })).toEqual(
      whole,
    );
  });

  it('does not read large files twice', async () => {
    const large = `${'x'.repeat(99)}\n`.repeat(10_000);
    const sandbox = await createTree({ 'a.log': large });
    const whole = await commandsOf(sandbox, false, 'const', {});
    expect(await commandsOf(sandbox, true, 'const', {})).toEqual(whole);
  });

  it('uses the usual command when the sandbox cannot list or stat', async () => {
    const sandbox = await createTree();
    const whole = await commandsOf(sandbox, false, 'const', {});
    for (const broken of ['listDirectory', 'stat', 'readTextFile']) {
      const commands: string[] = [];
      const observed = observe(sandbox, (method, argument) => {
        if (method === 'run') commands.push(argument);
        if (method === broken) throw new Error(`${broken} is not supported`);
      });
      const output = await remoteOps(observed, true).grepFiles('const', {});
      expect({ commands, output }).toEqual(whole);
    }
  });

  it('answers several searches at once like one by one', async () => {
    const sandbox = await createTree();
    const whole = remoteOps(sandbox, false);
    const early = remoteOps(sandbox, true);
    const searches = PATTERNS.flatMap(pattern =>
      [{}, { limit: 7 }, { glob: '*.ts' }].map(
        options => [pattern, options] as const,
      ),
    );
    const expected: string[] = [];
    for (const search of searches) {
      expected.push(await outcome(whole.grepFiles(...search)));
    }
    const together = await Promise.all(
      searches.map(search => outcome(early.grepFiles(...search))),
    );
    expect(together).toEqual(expected);
  });

  it('still fills the limit when files vanish or change under the search', async () => {
    const sandbox = await createTree();
    let calls = 0;
    const observed = observe(sandbox, async () => {
      const file = `${WORK_DIR}/src/d0/f${calls % 40}.${calls % 5 ? 'ts' : 'md'}`;
      calls += 1;
      if (calls % 2) {
        await sandbox.deleteFile({ path: file });
      } else {
        await sandbox.writeTextFile({ path: file, content: 'const new\n' });
      }
    });
    for (let round = 0; round < 10; round += 1) {
      const output = await remoteOps(observed, true).grepFiles('const', {});
      const lines = output.split('\n');
      expect(lines).toHaveLength(100);
      for (const line of lines) {
        expect(line).toMatch(/^src\/d\d\/f\d+\.(ts|md):\d+:const /);
      }
    }
    expect(calls).toBeGreaterThan(50);
  });
});
