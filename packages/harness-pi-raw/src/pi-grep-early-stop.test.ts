import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSandboxProvider } from '../../agent/src/sandbox';
import { createPiPathMapper } from './pi-paths';
import { createPiRemoteOps, type PiRemoteOps } from './pi-remote-ops';
import { shellQuote } from './pi-utils';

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
    fileMutations: new Map(),
    sandboxId: 'sandbox',
    settleOnAbort: () => true,
    isStopped: () => false,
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

const SHELL_NAMES = {
  ' padded .ts': 'const padded\n',
  'back\\slash.ts': 'const backslash\n',
  'café 日本.ts': 'const letters\n',
  'dq"x.ts': 'const double\n',
  "it's $HOME `x`.ts": 'const quotes\n',
};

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
  'names a shell could misread': SHELL_NAMES,
  // Apart from the other names, because these end every early stop.
  'names with a newline': {
    'new\nline.ts': 'const newline\n',
    'new\n  indented.ts': 'const indented\n',
    'new\n\ttabbed.ts': 'const tabbed\n',
  },
  'capitals and small letters': {
    'B.ts': 'const capital\n',
    'a.ts': 'const small\n',
  },
  'a leading dash': { '-lead.ts': 'const dash\n', '-r': 'const flag\n' },
  'globs that cannot be escaped': {
    'a**b/[x].ts': 'const stars\n',
    '"[q]".ts': 'const quoted\n',
    '"[q]"': 'const quoted\n',
  },
};

/** What a run may leave behind before it searches. */
const EARLIER_COMMANDS: Record<string, string> = {
  'output sent to devices and other directories': `
    for i in $(seq 150); do echo "const RARE SOMETIMES end"; done > /dev/null
    echo 'const appended' >> /dev/null
    echo 'const out' > /dev/stdout
    echo 'const err' > /dev/stderr
    echo 'const tmp' > /tmp/a.ts
    echo 'const rc' > .bashrc
    cd /tmp`,
  'files moved, removed, linked and encoded differently': `
    cd src/d0
    cp f1.ts ../a-copy.ts
    rm f2.ts
    mv f3.ts ../../a-moved.ts
    ln f4.ts a-hard.ts
    ln -s src/d1 ../../z-link
    printf 'const caf\\351\\n' > a-latin1.ts
    printf 'const caf\\303\\251\\n' > a-utf8.ts
    printf 'const \\351 \\342\\200\\224\\n' > f39-mixed.ts`,
};

describe.each([
  ...Object.entries(TREES).map(([name, files]) => ({ name, files, earlier: '' })),
  ...Object.entries(EARLIER_COMMANDS).map(([name, earlier]) => ({
    name,
    files: {},
    earlier,
  })),
])('grep early stop with $name', ({ files, earlier }) => {
  let sandbox: Experimental_SandboxSession;
  beforeAll(async () => {
    sandbox = await createTree(files);
    const { exitCode } = await sandbox.run({
      command: earlier,
      workingDirectory: WORK_DIR,
    });
    expect(exitCode).toBe(0);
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

  it('stops early on names a shell could misread', async () => {
    const sandbox = await createTree(SHELL_NAMES);
    const { commands, output } = await commandsOf(sandbox, true, 'const', {
      limit: 7,
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).not.toContain('grep_status');
    expect(commands[0]).toContain(
      Object.keys(SHELL_NAMES).map(shellQuote).join(' '),
    );
    for (const name of Object.keys(SHELL_NAMES)) {
      expect(output).toContain(`${name.trimStart()}:1:const `);
    }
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

  /** 100 files that sort first; only the first one has many matches. */
  const UNEVEN = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [
      `a${String(index).padStart(3, '0')}.ts`,
      'uneven\n'.repeat(index === 0 ? 12 : 1),
    ]),
  );

  it.each([
    ['fill the limit of the first probe', 100, 100],
    ['fall between two probes', 15, 50],
  ])(
    'ignores lines stored in /dev/null that would %s',
    async (_, storedLines, limit) => {
      // In just-bash, /dev/null is a file that keeps what is written to it.
      const sandbox = await createTree(UNEVEN);
      await sandbox.run({
        command: `for i in $(seq ${storedLines}); do echo "uneven stored"; done > /dev/null`,
        workingDirectory: WORK_DIR,
      });
      const whole = await commandsOf(sandbox, false, 'uneven', { limit });
      const early = await commandsOf(sandbox, true, 'uneven', { limit });
      expect(whole.output).not.toContain('/dev/null');
      expect(early.output).toBe(whole.output);
    },
  );

  it('relies on a grep that names even a single file', async () => {
    const sandbox = await createTree();
    const { stdout } = await sandbox.run({
      command: "grep -r -n -m 1 -E -e 'const' 'src/d0/f0.md' | head -n 1",
      workingDirectory: WORK_DIR,
    });
    expect(stdout).toBe('src/d0/f0.md:1:const value0 = 0;\n');
  });

  it('returns the help of grep once for the pattern --help', async () => {
    const sandbox = await createTree({ 'a.md': 'help\n'.repeat(12) });
    for (const limit of [20, 40]) {
      const whole = await commandsOf(sandbox, false, '--help', { limit });
      expect(await commandsOf(sandbox, true, '--help', { limit })).toEqual(
        whole,
      );
    }
  });

  // just-bash decodes an output once more when all its characters are below 256,
  // so a line prints differently depending on the lines it is printed with.
  it.each([
    [
      'one probe',
      'uneven é',
      20,
      { 'a001.ts': 'uneven\n'.repeat(10), 'a002.ts': 'uneven —\n' },
    ],
    [
      'two probes',
      'uneven Ã©',
      50,
      { 'a006.ts': `uneven —\n${'uneven\n'.repeat(40)}` },
    ],
  ])(
    'decodes the lines of %s like the whole search',
    async (_, firstLine, limit, files) => {
      const sandbox = await createTree({
        ...UNEVEN,
        'a000.ts': `uneven Ã©\n${'uneven\n'.repeat(11)}`,
        ...files,
      });
      const whole = await commandsOf(sandbox, false, 'uneven', { limit });
      const early = await commandsOf(sandbox, true, 'uneven', { limit });
      expect(whole.output.split('\n')[0]).toBe(`a000.ts:1:${firstLine}`);
      expect(early.output).toBe(whole.output);
      expect(early.commands).not.toContain(whole.commands[0]);
    },
  );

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
