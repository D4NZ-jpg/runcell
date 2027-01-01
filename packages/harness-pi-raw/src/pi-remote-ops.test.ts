/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { describe, expect, it, vi } from 'vitest';
import { createPiPathMapper } from './pi-paths';
import { createPiRemoteOps } from './pi-remote-ops';

type RunCalls = Array<{
  command: string;
  workingDirectory?: string;
}>;
type ReadCalls = string[];
type StatCalls = string[];
type WriteCalls = Array<{ path: string; content: string }>;

function makeMockSandbox(behaviors: {
  run?: (command: string) => {
    stdout?: string;
    stderr?: string;
    exitCode?: number;
  };
  readBinary?: (path: string) => Uint8Array | null;
  entries?: Array<{ name: string; type: 'file' | 'directory' }>;
  /** By default only the workspace directory exists. */
  stat?: 'file' | 'directory' | null;
}): {
  sandbox: Experimental_SandboxSession;
  runCalls: RunCalls;
  readCalls: ReadCalls;
  statCalls: StatCalls;
  writeCalls: WriteCalls;
} {
  const runCalls: RunCalls = [];
  const readCalls: ReadCalls = [];
  const statCalls: StatCalls = [];
  const writeCalls: WriteCalls = [];

  const sandbox: Experimental_SandboxSession = {
    description: 'mock',
    run: vi.fn(
      async ({
        command,
        workingDirectory,
      }: {
        command: string;
        workingDirectory?: string;
      }) => {
        runCalls.push({ command, workingDirectory });
        const result = behaviors.run?.(command) ?? {};
        return {
          exitCode: result.exitCode ?? 0,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? '',
        };
      },
    ),
    readBinaryFile: vi.fn(async ({ path }: { path: string }) => {
      readCalls.push(path);
      return behaviors.readBinary?.(path) ?? null;
    }),
    stat: vi.fn(async ({ path }: { path: string }) => {
      statCalls.push(path);
      const existing = path === sandboxWorkDir ? 'directory' : null;
      const type = behaviors.stat === undefined ? existing : behaviors.stat;
      return type && { type, size: 0 };
    }),
    listDirectory: vi.fn(async () => behaviors.entries ?? []),
    readFile: vi.fn(),
    readTextFile: vi.fn(),
    writeFile: vi.fn(),
    writeBinaryFile: vi.fn(),
    writeTextFile: vi.fn(
      async ({ path, content }: { path: string; content: string }) => {
        writeCalls.push({ path, content });
      },
    ),
    spawn: vi.fn(),
  } as unknown as Experimental_SandboxSession;

  return { sandbox, runCalls, readCalls, statCalls, writeCalls };
}

const hostWorkDir = '/tmp/pi-test-host';
const sandboxWorkDir = '/sandbox/workspace';

function mutationOptions() {
  return {
    fileMutations: new Map(),
    sandboxId: 'sandbox',
    settleOnAbort: () => true,
    isStopped: () => false,
  };
}

function makeOps(behaviors: Parameters<typeof makeMockSandbox>[0]) {
  const env = makeMockSandbox(behaviors);
  const paths = createPiPathMapper({ hostWorkDir, sandboxWorkDir });
  const ops = createPiRemoteOps({
    sandbox: env.sandbox,
    paths,
    ...mutationOptions(),
  });
  return { ...env, paths, ops };
}

describe('createPiRemoteOps.readBuffer', () => {
  it('reads via readBinaryFile and returns a Buffer', async () => {
    const env = makeOps({
      readBinary: p =>
        p === `${sandboxWorkDir}/hello.txt`
          ? new TextEncoder().encode('hi')
          : null,
    });
    const buf = await env.ops.readBuffer('hello.txt');
    expect(buf.toString('utf8')).toBe('hi');
  });

  it('throws when file does not exist', async () => {
    const env = makeOps({ readBinary: () => null });
    await expect(env.ops.readBuffer('nope.txt')).rejects.toThrow(
      /Path not found/,
    );
  });
});

describe('createPiRemoteOps.writeFile', () => {
  it('mkdir -p the parent and writes via writeTextFile', async () => {
    const env = makeOps({});
    await env.ops.writeFile('src/new.ts', 'export {};');
    expect(env.runCalls[0]?.command).toContain('mkdir -p');
    expect(env.runCalls[0]?.command).toContain(`'${sandboxWorkDir}/src'`);
    expect(env.writeCalls).toEqual([
      { path: `${sandboxWorkDir}/src/new.ts`, content: 'export {};' },
    ]);
  });

  it('probes existence with stat instead of reading the previous content', async () => {
    const env = makeOps({ stat: 'file' });
    await env.ops.writeFile('big.bin', 'x');
    expect(env.statCalls).toEqual([`${sandboxWorkDir}/big.bin`]);
    expect(env.readCalls).toEqual([]);
  });

  it('rejects a directory before it runs or writes anything', async () => {
    const env = makeOps({ stat: 'directory' });
    await expect(env.ops.writeFile('src', 'x')).rejects.toThrow(
      /Path is a directory/,
    );
    expect(env.runCalls).toEqual([]);
    expect(env.writeCalls).toEqual([]);
  });

  describe.each([
    ['is missing', undefined],
    [
      // The wrapper `@ai-sdk/harness` puts around a session without `stat`.
      'is a wrapper around a missing method',
      () => Promise.reject(new TypeError('stat is not a function')),
    ],
  ])('when stat %s', (_name, stat) => {
    it.each([
      ['create', null],
      ['modify', new Uint8Array()],
    ])('reads the file to detect %s', async (event, previous) => {
      const onFileChange = vi.fn();
      const { sandbox, readCalls } = makeMockSandbox({
        readBinary: () => previous,
      });
      const ops = createPiRemoteOps({
        sandbox: { ...sandbox, stat } as Experimental_SandboxSession,
        paths: createPiPathMapper({ hostWorkDir, sandboxWorkDir }),
        ...mutationOptions(),
        onFileChange,
      });
      await ops.writeFile('a.txt', 'x');
      expect(readCalls).toEqual([`${sandboxWorkDir}/a.txt`]);
      expect(onFileChange).toHaveBeenCalledWith(event, 'a.txt');
    });
  });

  it('fires onFileChange with create when the file does not exist', async () => {
    const onFileChange = vi.fn();
    const sandboxEnv = makeMockSandbox({ stat: null });
    const ops = createPiRemoteOps({
      sandbox: sandboxEnv.sandbox,
      paths: createPiPathMapper({ hostWorkDir, sandboxWorkDir }),
      ...mutationOptions(),
      onFileChange,
    });
    await ops.writeFile('a.txt', 'x');
    expect(onFileChange).toHaveBeenCalledWith('create', 'a.txt');
  });

  it('fires onFileChange with modify when the file exists', async () => {
    const onFileChange = vi.fn();
    const sandboxEnv = makeMockSandbox({ stat: 'file' });
    const ops = createPiRemoteOps({
      sandbox: sandboxEnv.sandbox,
      paths: createPiPathMapper({ hostWorkDir, sandboxWorkDir }),
      ...mutationOptions(),
      onFileChange,
    });
    await ops.writeFile('a.txt', 'x');
    expect(onFileChange).toHaveBeenCalledWith('modify', 'a.txt');
  });
});

describe('createPiRemoteOps.editFile', () => {
  it('replaces the only occurrence and writes back', async () => {
    const current = 'old text here, and more text';
    const sandboxEnv = makeMockSandbox({
      readBinary: () => new TextEncoder().encode(current),
    });
    const ops = createPiRemoteOps({
      sandbox: sandboxEnv.sandbox,
      paths: createPiPathMapper({ hostWorkDir, sandboxWorkDir }),
      ...mutationOptions(),
    });
    await ops.editFile('a.txt', 'old text', 'new text');
    expect(sandboxEnv.writeCalls).toEqual([
      {
        path: `${sandboxWorkDir}/a.txt`,
        content: 'new text here, and more text',
      },
    ]);
  });

  it.each([
    ['separate', 'old text here, and old text again', 'old text'],
    ['overlapping', 'aaa', 'aa'],
  ])(
    'rejects %s matches and leaves the file unchanged',
    async (_name, current, oldText) => {
      const sandboxEnv = makeMockSandbox({
        readBinary: () => new TextEncoder().encode(current),
      });
      const ops = createPiRemoteOps({
        sandbox: sandboxEnv.sandbox,
        paths: createPiPathMapper({ hostWorkDir, sandboxWorkDir }),
        ...mutationOptions(),
      });
      await expect(ops.editFile('a.txt', oldText, 'new')).rejects.toThrow(
        'Text to replace appears more than once in a.txt',
      );
      expect(sandboxEnv.writeCalls).toEqual([]);
    },
  );

  it('fills an empty file when the text to replace is empty', async () => {
    const sandboxEnv = makeMockSandbox({
      readBinary: () => new Uint8Array(),
    });
    const ops = createPiRemoteOps({
      sandbox: sandboxEnv.sandbox,
      paths: createPiPathMapper({ hostWorkDir, sandboxWorkDir }),
      ...mutationOptions(),
    });
    await ops.editFile('a.txt', '', 'content');
    expect(sandboxEnv.writeCalls).toEqual([
      { path: `${sandboxWorkDir}/a.txt`, content: 'content' },
    ]);
  });

  it('throws if oldText not found', async () => {
    const sandboxEnv = makeMockSandbox({
      readBinary: () => new TextEncoder().encode('hello'),
    });
    const ops = createPiRemoteOps({
      sandbox: sandboxEnv.sandbox,
      paths: createPiPathMapper({ hostWorkDir, sandboxWorkDir }),
      ...mutationOptions(),
    });
    await expect(ops.editFile('a.txt', 'missing', 'x')).rejects.toThrow(
      /not found/,
    );
  });
});

describe('createPiRemoteOps.listDirectory', () => {
  it('uses typed directory entries and preserves directory markers', async () => {
    const env = makeOps({
      entries: [
        { name: 'src', type: 'directory' },
        { name: 'README.md', type: 'file' },
        { name: 'node_modules', type: 'directory' },
      ],
    });
    expect(await env.ops.listDirectory('.')).toEqual([
      'node_modules/',
      'README.md',
      'src/',
    ]);
    expect(env.sandbox.listDirectory).toHaveBeenCalledWith({
      path: sandboxWorkDir,
    });
  });

  it('throws when the directory is missing', async () => {
    const env = makeOps({ stat: null });
    await expect(env.ops.listDirectory('nope')).rejects.toThrow(
      /Path not found/,
    );
  });

  it('surfaces directory listing failures', async () => {
    const env = makeOps({});
    vi.mocked(env.sandbox.listDirectory).mockRejectedValue(
      new Error('permission denied'),
    );
    await expect(env.ops.listDirectory()).rejects.toThrow('permission denied');
  });
});

describe('createPiRemoteOps.grepFiles', () => {
  it('builds the grep command with the requested flags', async () => {
    const env = makeOps({
      run: () => ({ stdout: 'foo.ts:1:hit\n' }),
    });
    const out = await env.ops.grepFiles('TODO', {
      ignoreCase: true,
      literal: true,
      context: 2,
      glob: '*.ts',
      limit: 50,
    });
    expect(out).toContain('foo.ts:1:hit');
    const cmd = env.runCalls.at(-1)?.command ?? '';
    expect(cmd).toContain('grep');
    expect(cmd).toContain('-r');
    expect(cmd).toContain("'-i'");
    expect(cmd).toContain('-F');
    expect(cmd).toContain('-C');
    expect(cmd).toContain('-e');
    expect(cmd).toContain('--include=*.ts');
    expect(cmd).not.toContain('find ');
    expect(cmd).toContain('head -n 50');
    expect(cmd).toContain("'-m' '50'");
  });

  it('reports grep failures when there are no matches', async () => {
    const env = makeOps({
      run: () => ({ exitCode: 2, stderr: 'grep: invalid pattern\n' }),
    });
    await expect(env.ops.grepFiles('[', { limit: 1 })).rejects.toThrow(
      'grep: invalid pattern',
    );
  });

  it.each([0, 1, 2])(
    'preserves matches with diagnostics and status %s',
    async exitCode => {
      const env = makeOps({
        run: () => ({
          exitCode,
          stdout: 'a.ts:1:hit\n',
          stderr: 'grep: warning: stray backslash\n',
        }),
      });
      expect(await env.ops.grepFiles('hit', {})).toBe('a.ts:1:hit');
    },
  );

  it.each([0, 1])(
    'treats a warning with no matches and status %s as a clean miss',
    async exitCode => {
      const env = makeOps({
        run: () => ({ exitCode, stderr: 'grep: warning: stray backslash\n' }),
      });
      expect(await env.ops.grepFiles('hit', {})).toBe('No matches found');
    },
  );

  it('preserves the grep status through the output limit', async () => {
    const env = makeOps({
      run: () => ({
        exitCode: 0,
        stderr: 'grep: invalid pattern\n\n__PI_GREP_EXIT__2\n',
      }),
    });
    await expect(env.ops.grepFiles('[', { limit: 1 })).rejects.toThrow(
      'invalid pattern',
    );
  });

  it('rejects slash globs before running a command', async () => {
    const env = makeOps({});
    await expect(
      env.ops.grepFiles('hit', { glob: 'src/**/*.ts' }),
    ).rejects.toThrow(/path.*basename/i);
    expect(env.runCalls).toEqual([]);
  });

  it('returns "No matches found" on empty output', async () => {
    const env = makeOps({ run: () => ({ stdout: '', exitCode: 1 }) });
    const out = await env.ops.grepFiles('x', {});
    expect(out).toBe('No matches found');
  });

  it('caps each match line at 500 chars and says so', async () => {
    const longLine = `bundle.js:1:${'x'.repeat(2_000)}`;
    const env = makeOps({
      run: () => ({ stdout: `${longLine}\nsrc/a.ts:3:short hit\n` }),
    });
    const out = await env.ops.grepFiles('x', {});
    expect(out).toBe(
      `${longLine.slice(0, 500)}... [truncated]\nsrc/a.ts:3:short hit\n\n[Some lines truncated to 500 chars. Use read tool to see full lines]`,
    );
  });

  it('leaves short match lines untouched', async () => {
    const env = makeOps({ run: () => ({ stdout: 'src/a.ts:3:short hit\n' }) });
    const out = await env.ops.grepFiles('x', {});
    expect(out).toBe('src/a.ts:3:short hit');
  });
});

describe('createPiRemoteOps.findFiles', () => {
  it('preserves readable results from a partially failed find', async () => {
    const env = makeOps({
      run: () => ({
        exitCode: 1,
        stdout: `${sandboxWorkDir}/a.ts\n`,
        stderr: 'find: private: Permission denied\n',
      }),
    });
    expect(await env.ops.findFiles('*.ts')).toEqual(['a.ts']);
  });

  it('reports find failures without readable results', async () => {
    const env = makeOps({
      run: () => ({
        exitCode: 1,
        stderr: 'find: private: Permission denied\n',
      }),
    });
    await expect(env.ops.findFiles('*.ts')).rejects.toThrow(
      'Permission denied',
    );
  });
});

describe('createPiRemoteOps.exec', () => {
  it('does not invoke sandbox.run when the signal is already aborted', async () => {
    const env = makeOps({});
    await expect(
      env.ops.exec('touch started', '.', {
        onData: () => {},
        signal: AbortSignal.abort(new Error('cancelled')),
        timeout: 30,
      }),
    ).rejects.toThrow('cancelled');
    expect(env.runCalls).toEqual([]);
  });

  it('forwards output and returns the exit code', async () => {
    const env = makeOps({ run: () => ({ stdout: 'hello\n', exitCode: 0 }) });
    const chunks: Buffer[] = [];
    const result = await env.ops.exec('echo hello', '.', {
      onData: data => chunks.push(data),
    });
    expect(result).toEqual({ exitCode: 0 });
    expect(Buffer.concat(chunks).toString('utf8')).toBe('hello\n');
  });

  it.each(['stdout', 'stderr'] as const)(
    'accepts a custom sandbox that returns no %s',
    async missing => {
      const env = makeOps({});
      const other = missing === 'stdout' ? 'stderr' : 'stdout';
      env.sandbox.run = () =>
        Promise.resolve({ exitCode: 0, [other]: 'text\n' } as never);
      const received: string[] = [];
      const result = await env.ops.exec('echo text', '.', {
        onData: (data, stream) => received.push(`${stream}: ${data}`),
      });
      expect(result).toEqual({ exitCode: 0 });
      expect(received).toEqual([`${other}: text\n`]);
      await expect(env.ops.writeFile('a.txt', 'x')).resolves.toBeUndefined();
      await expect(env.ops.findFiles('*.none')).resolves.toEqual([]);
      await expect(env.ops.grepFiles('x', {})).resolves.toBe(
        missing === 'stdout' ? 'No matches found' : 'text',
      );
    },
  );

  it('schedules the abort timeout in seconds, not milliseconds', async () => {
    const env = makeOps({ run: () => ({ stdout: '', exitCode: 0 }) });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      await env.ops.exec('echo hi', '.', {
        onData: () => {},
        // The model passes the timeout in seconds; a 30-second timeout must be
        // scheduled 30_000 ms out, not 30 ms (which would abort instantly).
        timeout: 30,
      });
      const delays = setTimeoutSpy.mock.calls.map(call => call[1]);
      expect(delays).toContain(30_000);
      expect(delays).not.toContain(30);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});

describe('loading Pi', () => {
  it('waits for the first grep output', async () => {
    vi.resetModules();
    const loaded = vi.fn();
    vi.doMock('@earendil-works/pi-coding-agent', async importOriginal => {
      loaded();
      return importOriginal();
    });
    try {
      const remoteOps = await import('./pi-remote-ops');
      const { sandbox } = makeMockSandbox({
        run: () => ({ stdout: `a.js:1:${'x'.repeat(600)}\n` }),
      });
      const ops = remoteOps.createPiRemoteOps({
        sandbox,
        paths: createPiPathMapper({ hostWorkDir, sandboxWorkDir }),
        ...mutationOptions(),
      });
      await ops.writeFile('a.txt', 'x');
      expect(loaded).not.toHaveBeenCalled();

      const output = await ops.grepFiles('x', {});
      expect(output).toContain('[truncated]');
      expect(loaded).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('@earendil-works/pi-coding-agent');
      vi.resetModules();
    }
  }, 60_000);
});
