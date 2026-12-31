import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { InvalidOptionError } from './errors.js';
import { createSandbox } from './sandbox-handle.js';
import {
  createSandboxProvider,
  fileCallLimitsFor,
  ownWorkingDirectory,
  readProcParents,
  resolveSandboxConfig,
  type HostSandboxOption,
} from './sandbox.js';
import { shellQuote } from './shell.js';

afterEach(() => {
  vi.doUnmock('@ai-sdk/sandbox-vercel');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// With a name, the root is created below a fresh temp dir that must hold
// nothing else at the end: a host path split at a space or a quote, or
// rewritten in the middle, lands next to the root.
async function createHostRoot(name?: string): Promise<string> {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'runcell-host-'));
  if (name === undefined) {
    onTestFinished(() => rm(tempDir, { recursive: true, force: true }));
    return tempDir;
  }
  const rootDir = path.join(tempDir, name);
  await mkdir(rootDir, { recursive: true });
  onTestFinished(async () => {
    try {
      await expect(readdir(tempDir)).resolves.toEqual([name.split('/')[0]]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
  return rootDir;
}

async function createHostSession(
  rootDir: string,
  sessionId = 'test-session',
  options: Pick<HostSandboxOption, 'env' | 'inheritHostEnv'> = {},
) {
  const provider = createSandboxProvider({
    type: 'host',
    rootDir,
    isolation: 'external',
    ...options,
  });
  return provider.createSession({ sessionId });
}

// Commands print what the shell received into a host file: stdout is
// rewritten back to virtual paths, so it cannot show the translation.
function printing(args: string): string {
  return `printf '%s\\n' ${args} > "$OUT"`;
}

function printedFile(rootDir: string): string {
  return path.join(rootDir, 'printed.txt');
}

async function readPrinted(rootDir: string): Promise<string[]> {
  return (await readFile(printedFile(rootDir), 'utf-8'))
    .split('\n')
    .slice(0, -1);
}

async function printed(
  rootDir: string,
  args: string,
  env: Record<string, string> = {},
): Promise<string[]> {
  const session = await createHostSession(rootDir);
  const result = await session.run({
    command: printing(args),
    env: { ...env, OUT: printedFile(rootDir) },
  });
  expect(result).toMatchObject({ exitCode: 0, stderr: '' });
  return readPrinted(rootDir);
}

// On Linux a signal still reaches an exited process until its parent reaps
// it, so the state is read from /proc where that exists.
function processIsGone(pid: number, procDir = '/proc'): boolean {
  let stat: string;
  try {
    stat = readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8');
  } catch {
    return !signalIfAlive(pid, 0);
  }
  const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
  return state === 'Z' || state === 'X';
}

function signalIfAlive(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function readPid(stdout: ReadableStream<Uint8Array>): Promise<number> {
  const reader = stdout.getReader();
  const chunk = await reader.read();
  reader.releaseLock();
  return Number(new TextDecoder().decode(chunk.value));
}

describe('resolveSandboxConfig', () => {
  it('defaults to virtual sandbox mode', () => {
    expect(resolveSandboxConfig(undefined)).toEqual({ type: 'virtual' });
    expect(resolveSandboxConfig('virtual')).toEqual({ type: 'virtual' });
    expect(resolveSandboxConfig({ type: 'virtual' })).toEqual({
      type: 'virtual',
    });
  });

  it('accepts custom providers', () => {
    const provider = {
      specificationVersion: 'harness-sandbox-v1' as const,
      providerId: 'custom',
      createSession: () => Promise.reject(new Error('unused')),
    };

    expect(resolveSandboxConfig({ type: 'custom', provider })).toEqual({
      type: 'custom',
      provider,
    });
  });

  it('rejects invalid inheritHostEnv values', () => {
    expect(() =>
      resolveSandboxConfig({
        type: 'host',
        rootDir: '/tmp/x',
        isolation: 'external',
        inheritHostEnv: 'yes',
      }),
    ).toThrow('"inheritHostEnv" must be a boolean');
  });

  it('rejects host mode without explicit external isolation', () => {
    expect(() =>
      resolveSandboxConfig({
        type: 'host',
        rootDir: '/workspace',
        isolation: 'external-ish',
      }),
    ).toThrow(InvalidOptionError);
  });

  it('accepts vercel sandbox settings', () => {
    expect(
      resolveSandboxConfig({
        type: 'vercel',
        runtime: 'node24',
        ports: [3000],
        timeout: 60_000,
      }),
    ).toEqual({
      type: 'vercel',
      runtime: 'node24',
      ports: [3000],
      timeout: 60_000,
    });
  });

  it('keeps a __proto__ key from becoming inherited vercel settings', () => {
    const config = resolveSandboxConfig(
      JSON.parse(
        '{"type":"vercel","__proto__":{"token":"test","teamId":"inherited"}}',
      ),
    );

    expect(Object.getPrototypeOf(config)).toBe(Object.prototype);
    expect(config).not.toMatchObject({ token: 'test' });
  });

  it('rejects a vercel eagerStart that is not a boolean', () => {
    expect(() =>
      resolveSandboxConfig({ type: 'vercel', eagerStart: 'yes' }),
    ).toThrow(InvalidOptionError);
  });

  it('rejects pre-created vercel sandboxes', () => {
    expect(() => resolveSandboxConfig({ type: 'vercel', sandbox: {} })).toThrow(
      InvalidOptionError,
    );
  });

  it('limits concurrent file calls by sandbox type', () => {
    const provider = createSandboxProvider({ type: 'virtual' });
    const limitsFor = (option: unknown) =>
      fileCallLimitsFor(resolveSandboxConfig(option));
    expect(limitsFor('virtual')).toEqual({ reads: 1, writes: 1 });
    expect(
      limitsFor({ type: 'host', rootDir: '/work', isolation: 'external' }),
    ).toEqual({ reads: 1, writes: 1 });
    expect(limitsFor({ type: 'vercel' })).toEqual({
      reads: 16,
      writes: 4,
      batch: { files: 1000, bytes: 4 * 1024 * 1024 },
    });
    expect(limitsFor({ type: 'custom', provider })).toEqual({
      reads: 1,
      writes: 1,
    });
    expect(
      limitsFor({ type: 'custom', provider, maxConcurrentFileCalls: 8 }),
    ).toEqual({ reads: 8, writes: 8 });
    for (const maxConcurrentFileCalls of [0, -1, 1.5, Infinity, '4', null]) {
      expect(() =>
        resolveSandboxConfig({
          type: 'custom',
          provider,
          maxConcurrentFileCalls,
        }),
      ).toThrow(/maxConcurrentFileCalls/);
    }
  });

  it('takes an absolute directory for a custom provider', () => {
    const provider = createSandboxProvider({ type: 'virtual' });
    const resolve = (defaultWorkingDirectory: unknown) =>
      resolveSandboxConfig({
        type: 'custom',
        provider,
        defaultWorkingDirectory,
      });
    expect(resolve('/home/user')).toEqual({
      type: 'custom',
      provider,
      defaultWorkingDirectory: '/home/user',
    });
    expect(resolve(undefined)).toEqual({ type: 'custom', provider });
    for (const invalid of ['', 'home/user', 'C:\\work', null, 1]) {
      expect(() => resolve(invalid)).toThrow(/defaultWorkingDirectory/);
    }
  });

  it('rejects invalid custom providers', () => {
    expect(() =>
      resolveSandboxConfig({ type: 'custom', provider: {} }),
    ).toThrow(InvalidOptionError);
  });
});

describe('host sandbox provider', () => {
  it('maps the virtual session workspace to rootDir', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    await session.writeTextFile({
      path: '/workspace/pi-test-session/input.txt',
      content: 'hello',
    });

    await expect(
      readFile(path.join(rootDir, 'input.txt'), 'utf-8'),
    ).resolves.toBe('hello');
    await expect(
      session.readTextFile({ path: '/workspace/pi-test-session/input.txt' }),
    ).resolves.toBe('hello');
  });

  it('runs commands from the host root and translates visible cwd output', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    const result = await session.run({
      workingDirectory: '/workspace/pi-test-session',
      command: 'pwd && printf changed > /workspace/pi-test-session/out.txt',
    });

    expect(result).toMatchObject({
      exitCode: 0,
      stdout: '/workspace/pi-test-session\n',
      stderr: '',
    });
    await expect(
      readFile(path.join(rootDir, 'out.txt'), 'utf-8'),
    ).resolves.toBe('changed');
  });

  it('translates virtual-root paths passed through env', async () => {
    // Regression: @ai-sdk/harness creates its work directory with
    // `mkdir -p "$WORK_DIR"` and WORK_DIR=/workspace/pi-<id>. The shell
    // expands env literally, so untranslated values target the host's
    // /workspace instead of rootDir.
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir, 'test-session', {
      env: { FROM_SETTINGS: '/workspace/pi-test-session/settings-dir' },
    });

    // Assert on filesystem effects: stdout is rewritten back to virtual
    // paths for display, so it cannot show the translation.
    const result = await session.run({
      command:
        'mkdir -p "$WORK_DIR" "$FROM_SETTINGS" && ' +
        'first="${LIST%%:*}" && third="${LIST##*:}" && mkdir -p "$first" "$third/from-list" && ' +
        'printf "%s" "$PROSE"',
      env: {
        WORK_DIR: '/workspace/pi-test-session/via-env',
        LIST: '/workspace/pi-test-session/a:/usr/bin:/workspace',
        PROSE: 'see /workspace for details',
      },
    });

    expect(result).toMatchObject({ exitCode: 0, stderr: '' });
    // Non-path prose is left alone (not a virtual path, so untouched).
    expect(result.stdout).toBe('see /workspace for details');
    for (const created of ['via-env', 'settings-dir', 'a', 'from-list']) {
      await expect(stat(path.join(rootDir, created))).resolves.toBeTruthy();
    }
  });

  it('exposes only system vars and explicit opt-ins by default', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');
    vi.stubEnv('HARMLESS_VAR', 'still-hidden');

    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir, 'test-session', {
      env: { OPENAI_API_KEY: 'explicitly-exposed' },
    });

    const result = await session.run({
      command:
        'printf "%s|%s|%s" "$ANTHROPIC_API_KEY" "$HARMLESS_VAR" "$OPENAI_API_KEY" && test -n "$PATH" && test -n "$HOME"',
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('||explicitly-exposed');
  });

  it('gives per-command env precedence over opt-in env and baseline', async () => {
    vi.stubEnv('LC_ALL', 'en_US.UTF-8');

    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir, 'test-session', {
      env: { FROM_SETTINGS: 'settings', OVERRIDDEN: 'settings' },
    });

    const result = await session.run({
      command: 'printf "%s|%s|%s" "$FROM_SETTINGS" "$OVERRIDDEN" "$LC_ALL"',
      env: { OVERRIDDEN: 'per-command' },
    });

    expect(result.stdout).toBe('settings|per-command|en_US.UTF-8');
  });

  it('inherits the full environment when inheritHostEnv is true', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');

    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir, 'test-session', {
      inheritHostEnv: true,
    });

    const result = await session.run({
      command: 'printf "%s" "$ANTHROPIC_API_KEY"',
    });

    expect(result.stdout).toBe('sk-secret');
  });

  it('drops opt-in env entries whose value is undefined', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir, 'test-session', {
      env: { NOT_SET_ON_HOST: undefined, PRESENT: 'yes' },
    });

    const result = await session.run({
      command: 'printf "%s|%s" "${NOT_SET_ON_HOST-unset}" "$PRESENT"',
    });

    expect(result.stdout).toBe('unset|yes');
  });

  it('rejects commands when the abort signal is already aborted', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    await expect(
      session.run({
        command: `printf ran > ${path.join(rootDir, 'ran.txt')}`,
        abortSignal: AbortSignal.abort(),
      }),
    ).rejects.toThrow('aborted');
    await expect(readFile(path.join(rootDir, 'ran.txt'))).rejects.toThrow();
  });

  it('ends the whole process tree when a running command is aborted', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);
    const controller = new AbortController();
    const reason = new Error('stop now');
    const kill = vi.spyOn(process, 'kill');
    const signalListeners = process.listenerCount('SIGINT');

    // `sleep` inherits the output pipes; ending the shell alone would leave
    // wait() open until the child exits on its own.
    const proc = await session.spawn({
      command: 'sleep 30 & echo $!; wait',
      abortSignal: controller.signal,
    });
    const sleepPid = await readPid(proc.stdout);
    controller.abort(reason);

    await expect(proc.wait()).rejects.toBe(reason);
    await expect.poll(() => processIsGone(sleepPid)).toBe(true);
    // Only processes seen as descendants are signalled, never a group, and
    // the parent's own signal handling is left alone.
    expect(
      kill.mock.calls.filter(([, signal]) => signal !== 0).map(([pid]) => pid),
    ).toEqual([sleepPid]);
    expect(process.listenerCount('SIGINT')).toBe(signalListeners);
  });

  it('rejects wait() at once when children outlive the shell', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);
    const controller = new AbortController();

    // The shell exits immediately; the orphaned `sleep` still holds stdout.
    const proc = await session.spawn({
      command: 'sleep 30 & echo $!',
      abortSignal: controller.signal,
    });
    const sleepPid = await readPid(proc.stdout);
    await vi.waitFor(() => {
      expect(processIsGone(proc.pid ?? 0)).toBe(true);
    });
    controller.abort();

    await expect(proc.wait()).rejects.toThrow('aborted');
    process.kill(sleepPid, 'SIGKILL');
  });

  it('force-kills descendants that ignore SIGTERM after the shell is gone', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);
    const controller = new AbortController();

    // The worker holds no pipes, so the shell's exit closes the process
    // while the worker is still running.
    const proc = await session.spawn({
      command:
        "(trap '' TERM; : > ready; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $!; wait",
      abortSignal: controller.signal,
    });
    const workerPid = await readPid(proc.stdout);
    await vi.waitFor(() => stat(path.join(rootDir, 'ready')));
    controller.abort();

    await expect(proc.wait()).rejects.toThrow('aborted');
    await expect.poll(() => processIsGone(proc.pid ?? 0)).toBe(true);
    expect(processIsGone(workerPid)).toBe(false);
    await expect
      .poll(() => processIsGone(workerPid), { timeout: 5_000 })
      .toBe(true);
  }, 15_000);

  it('keeps escalating when the shell itself may not be signalled', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);
    const controller = new AbortController();
    // A shell running as another user (`sudo sleep 60`) answers every
    // signal with EPERM, which Node reports as an 'error' event on the child.
    vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
      this: ChildProcess,
    ) {
      this.emit('error', new Error('kill EPERM'));
      return false;
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const proc = await session.spawn({
      command:
        "(trap '' TERM; : > ready; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $!; wait",
      abortSignal: controller.signal,
    });
    const workerPid = await readPid(proc.stdout);
    onTestFinished(() => {
      signalIfAlive(workerPid, 'SIGKILL');
      signalIfAlive(proc.pid ?? 0, 'SIGKILL');
    });
    await vi.waitFor(() => stat(path.join(rootDir, 'ready')));
    const reason = new Error('stop');
    controller.abort(reason);

    await expect(proc.wait()).rejects.toBe(reason);
    await expect
      .poll(() => processIsGone(workerPid), { timeout: 5_000 })
      .toBe(true);
    expect(unhandled).toEqual([]);
  }, 15_000);

  it('still force-kills descendants when the parent exits right after cancelling', async () => {
    const rootDir = await createHostRoot();
    // A separate Node process that aborts and then has nothing else to do,
    // so only the escalation timer can keep it alive.
    const app = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        [
          `const { createSandboxProvider } = await import(${JSON.stringify(
            pathToFileURL(path.join(import.meta.dirname, 'sandbox.ts')).href,
          )});`,
          `const { stat } = await import('node:fs/promises');`,
          `const provider = createSandboxProvider({ type: 'host', rootDir: ${JSON.stringify(rootDir)}, isolation: 'external' });`,
          `const session = await provider.createSession({ sessionId: 'test-session' });`,
          `const controller = new AbortController();`,
          `const proc = await session.spawn({ command: "(trap '' TERM; : > ready; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $!; wait", abortSignal: controller.signal });`,
          `const reader = proc.stdout.getReader();`,
          `process.stdout.write(new TextDecoder().decode((await reader.read()).value));`,
          `for (;;) { try { await stat(${JSON.stringify(path.join(rootDir, 'ready'))}); break; } catch { await new Promise(r => setTimeout(r, 20)); } }`,
          `controller.abort();`,
          `await proc.wait().catch(() => undefined);`,
        ].join('\n'),
      ],
      { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const workerPid = Number(
      await new Promise<string>(resolve => {
        app.stdout.once('data', (chunk: Buffer) => {
          resolve(String(chunk));
        });
      }),
    );
    onTestFinished(() => {
      signalIfAlive(workerPid, 'SIGKILL');
    });

    await expect(
      new Promise(resolve => {
        app.once('close', code => {
          resolve(code);
        });
      }),
    ).resolves.toBe(0);
    await expect
      .poll(() => processIsGone(workerPid), { timeout: 5_000 })
      .toBe(true);
  }, 30_000);

  it('kill() ends the process tree and reports the signal exit', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    const proc = await session.spawn({ command: 'sleep 30 & echo $!; wait' });
    const sleepPid = await readPid(proc.stdout);
    await proc.kill();

    await expect(proc.wait()).resolves.toEqual({ exitCode: 143 });
    await expect.poll(() => processIsGone(sleepPid)).toBe(true);
  });

  it('rejects wait() when the shell cannot spawn', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    const proc = await session.spawn({
      command: 'echo hi',
      workingDirectory: '/workspace/does-not-exist',
    });

    await expect(proc.wait()).rejects.toThrow('ENOENT');
  });

  it('maps signal-terminated commands to 128 + signal number', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    const result = await session.run({ command: 'kill -TERM $$' });

    expect(result.exitCode).toBe(143);
  });

  it('rejects file access outside rootDir', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    await expect(
      session.writeTextFile({ path: '/tmp/outside.txt', content: 'nope' }),
    ).rejects.toThrow('escapes rootDir');
    await expect(session.stat({ path: '/tmp' })).rejects.toThrow(
      'escapes rootDir',
    );
    await expect(
      session.deleteFile({ path: '/tmp/outside.txt' }),
    ).rejects.toThrow('escapes rootDir');
  });

  it('stats, lists, and deletes files', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);
    await session.writeTextFile({
      path: '/workspace/dir/a.txt',
      content: 'abc',
    });

    await expect(
      session.stat({ path: '/workspace/dir/a.txt' }),
    ).resolves.toEqual({ type: 'file', size: 3 });
    await expect(
      session.stat({ path: '/workspace/dir' }),
    ).resolves.toMatchObject({ type: 'directory' });
    await expect(
      session.stat({ path: '/workspace/missing' }),
    ).resolves.toBeNull();

    await expect(
      session.listDirectory({ path: '/workspace/dir' }),
    ).resolves.toEqual([{ name: 'a.txt', type: 'file' }]);
    await expect(
      session.listDirectory({ path: '/workspace/missing' }),
    ).resolves.toBeNull();

    await expect(
      session.deleteFile({ path: '/workspace/dir' }),
    ).rejects.toThrow('directory');
    await expect(
      session.deleteFile({ path: '/workspace/dir/a.txt' }),
    ).resolves.toBe(true);
    await expect(
      session.deleteFile({ path: '/workspace/dir/a.txt' }),
    ).resolves.toBe(false);
    await expect(
      session.listDirectory({ path: '/workspace/dir' }),
    ).resolves.toEqual([]);
  });

  it('keeps stdin open only when requested', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    const proc = await session.spawn({ command: 'cat', stdin: true });
    const writer = proc.stdin.getWriter();
    await writer.write(new TextEncoder().encode('piped'));
    await writer.close();
    const output = await new Response(proc.stdout).text();
    await expect(proc.wait()).resolves.toEqual({ exitCode: 0 });
    expect(output).toBe('piped');

    const closed = await session.spawn({ command: 'cat' });
    expect('stdin' in closed).toBe(false);
    await expect(closed.wait()).resolves.toEqual({ exitCode: 0 });
  });

  it('shows the working directory under its virtual root in command output', async () => {
    const rootDir = await createHostRoot();
    await mkdir(path.join(rootDir, 'src'));
    const session = await createHostSession(rootDir);

    await expect(
      session.run({
        command: 'pwd; pwd >&2',
        workingDirectory: '/workspace/src',
      }),
    ).resolves.toEqual({
      exitCode: 0,
      stdout: '/workspace/src\n',
      stderr: '/workspace/src\n',
    });
    await expect(
      session.run({
        command: 'pwd; pwd >&2',
        workingDirectory: '/workspace/pi-test-session/src',
      }),
    ).resolves.toEqual({
      exitCode: 0,
      stdout: '/workspace/pi-test-session/src\n',
      stderr: '/workspace/pi-test-session/src\n',
    });
  });

  it.each([
    [
      'a0b7c8d9-1234-4e5f-8a9b-0c1d2e3f4a5b',
      'pi-a0b7c8d9-1234-4e5f-8a9b-0c1d2e3f4a5b',
    ],
    ['user:42', 'pi-user%3A42'],
    ['chat 1', 'pi-chat%201'],
    ['..', 'pi-%2E%2E'],
  ])(
    'maps the harness workspace of session %j to rootDir',
    async (sessionId, workspaceName) => {
      const rootDir = await createHostRoot();
      const session = await createHostSession(rootDir, sessionId);

      await session.writeTextFile({
        path: `/workspace/${workspaceName}/input.txt`,
        content: 'hello',
      });

      await expect(
        readFile(path.join(rootDir, 'input.txt'), 'utf-8'),
      ).resolves.toBe('hello');
      await expect(
        session.run({
          command: `cat '/workspace/${workspaceName}/input.txt' && pwd`,
          workingDirectory: `/workspace/${workspaceName}`,
        }),
      ).resolves.toEqual({
        exitCode: 0,
        stdout: `hello/workspace/${workspaceName}\n`,
        stderr: '',
      });
    },
  );

  it('accepts names that start with dots and rejects parent traversal', async () => {
    const rootDir = await createHostRoot();
    const session = await createHostSession(rootDir);

    await session.writeTextFile({
      path: '/workspace/..data/config.json',
      content: '{}',
    });
    await session.writeTextFile({ path: '/workspace/...notes', content: 'n' });

    await expect(
      readFile(path.join(rootDir, '..data', 'config.json'), 'utf-8'),
    ).resolves.toBe('{}');
    await expect(
      session.readTextFile({ path: '/workspace/...notes' }),
    ).resolves.toBe('n');
    for (const escaping of ['/workspace/..', '/workspace/../x', '../x']) {
      await expect(session.stat({ path: escaping })).rejects.toThrow(
        'escapes rootDir',
      );
    }
  });
});

describe.each([
  { root: 'job-/workspace' },
  { root: 'root dir' },
  { root: '$5 "w" `t`' },
  { root: "it's" },
])('host sandbox command paths in root $root', ({ root }) => {
  it('translates bare and single-quoted paths and keeps host paths', async () => {
    const rootDir = await createHostRoot(root);
    const hostRoot = await realpath(rootDir);

    await expect(
      printed(
        rootDir,
        `/workspace '/workspace' /workspace/a.txt '/workspace/a b' '/workspace/pi-test-session/c' ${shellQuote(`${hostRoot}/d.txt`)} "$HOST_PATH"`,
        { HOST_PATH: `${hostRoot}/e.txt` },
      ),
    ).resolves.toEqual([
      hostRoot,
      hostRoot,
      `${hostRoot}/a.txt`,
      `${hostRoot}/a b`,
      `${hostRoot}/c`,
      `${hostRoot}/d.txt`,
      `${hostRoot}/e.txt`,
    ]);
  });

  it.runIf(root.includes('/workspace'))(
    'keeps bare absolute host paths under a root that contains /workspace',
    async () => {
      const rootDir = await createHostRoot(root);
      const hostRoot = await realpath(rootDir);

      await expect(
        printed(
          rootDir,
          `${hostRoot} ${hostRoot}/a.txt ${hostRoot}/sub/b '${hostRoot}/x y' "${hostRoot}/c" ${hostRoot}/d/workspace/e ${hostRoot}:/app ${hostRoot}-old/x ${hostRoot}@tmp`,
        ),
      ).resolves.toEqual([
        hostRoot,
        `${hostRoot}/a.txt`,
        `${hostRoot}/sub/b`,
        `${hostRoot}/x y`,
        `${hostRoot}/c`,
        `${hostRoot}/d/workspace/e`,
        `${hostRoot}:/app`,
        `${hostRoot}-old/x`,
        `${hostRoot}@tmp`,
      ]);
    },
  );

  it('rejects a path that leaves the root before running anything', async () => {
    const rootDir = await createHostRoot(root);
    const session = await createHostSession(rootDir);

    for (const command of [
      'cat /workspace/../outside.txt',
      "cat '/workspace/pi-test-session/../../outside.txt'",
    ]) {
      await expect(session.run({ command })).rejects.toThrow('escapes rootDir');
    }
  });

  it('creates, removes and snapshots through the sandbox handle', async () => {
    const rootDir = await createHostRoot(root);
    // Setup runs `mkdir -p '/workspace/pi-<id>'` and remove() runs
    // `rm -rf -- '/workspace/pi-<id>/<file>'`: neither may touch the parent.
    const sentinel = path.join(path.dirname(rootDir), 'sentinel.txt');
    await writeFile(sentinel, 'keep');
    const sandbox = await createSandbox({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    onTestFinished(() => sandbox.destroy());

    await expect(readdir(rootDir)).resolves.toEqual([]);
    await sandbox.writeFile('marker.txt', 'handle');
    await sandbox.writeFile('dir/keep.txt', 'keep');
    await sandbox.writeFile('dir/gone.txt', 'gone');
    await expect(
      sandbox.exec('cat marker.txt && cat /workspace/marker.txt'),
    ).resolves.toMatchObject({ exitCode: 0, stdout: 'handlehandle' });
    await sandbox.remove('dir/gone.txt');
    await expect(readdir(path.join(rootDir, 'dir'))).resolves.toEqual([
      'keep.txt',
    ]);
    await expect(sandbox.snapshot()).resolves.toMatchObject({
      files: [
        { path: 'dir/keep.txt', data: Buffer.from('keep').toString('base64') },
        {
          path: 'marker.txt',
          data: Buffer.from('handle').toString('base64'),
        },
      ],
    });
    await expect(readFile(sentinel, 'utf-8')).resolves.toBe('keep');
    await rm(sentinel);
  });
});

// The translation of 1.16.0, which the single pass must match wherever
// rootDir holds no /workspace.
function translateAs1160(command: string, rootDir: string): string {
  const toHostPath = (virtualPath: string) => {
    const normalized = path.posix.normalize(virtualPath);
    if (normalized === '/workspace') {
      return rootDir;
    }
    const relative = normalized.slice('/workspace/'.length);
    const [first, ...rest] = relative.split('/');
    return path.resolve(
      rootDir,
      first?.endsWith('-test-session') ? rest.join('/') : relative,
    );
  };
  return command
    .replace(/'\/workspace([^']*)?'/g, match =>
      shellQuote(toHostPath(match.slice(1, -1))),
    )
    .replace(/\/workspace(?:\/[^\s'";|&<>)]*)?/g, match =>
      shellQuote(toHostPath(match)),
    );
}

describe('host sandbox command paths in a root at or below /workspace', () => {
  it.each([
    {
      rootDir: '/workspace',
      command:
        "rm -rf -- '/workspace/pi-test-session/a b' && cat /workspace/c /workspace",
      expected: "rm -rf -- '/workspace/a b' && cat '/workspace/c' '/workspace'",
    },
    {
      rootDir: '/workspace/app',
      command:
        "cd '/workspace/pi-test-session' && cat /workspace/app/main.py '/workspace/d'",
      expected:
        "cd '/workspace/app' && cat '/workspace/app/app/main.py' '/workspace/app/d'",
    },
  ])('reads paths as virtual under $rootDir', async example => {
    const session = await createHostSession(await createHostRoot('plain'));
    // The test machine has no writable /workspace, so only the text is checked.
    const host = session as unknown as {
      settings: { rootDir: string };
      toHostCommand(command: string): string;
    };
    host.settings.rootDir = example.rootDir;
    expect(host.toHostCommand(example.command)).toBe(example.expected);
  });
});

describe('host sandbox command paths in a root without /workspace', () => {
  it.each([
    `/workspace/a.txt`,
    `'/workspace/a.txt'`,
    `"/workspace/a.txt"`,
    `/workspace`,
    `'/workspace'`,
    `"/workspace"`,
    `/workspace/`,
    `'/workspace/'`,
    `/workspace/my\\ file.txt`,
    `/workspace/*.md`,
    `'/workspace/'*.md`,
    `/workspace/.[!.]*`,
    `/workspace/$NAME`,
    `"/workspace/$NAME"`,
    `/workspace$SUB`,
    `/workspace/a:/workspace/b`,
    `--out=/workspace/a`,
    `-I/workspace/inc`,
    `@/workspace/body`,
    `/workspace/pi-test-session/a.txt`,
    `'/workspace/pi-test-session'`,
    `/workspace/pi-test-sessionx/a`,
    `'/workspace/pi-test-session/../n.txt'`,
    `/workspace2/x`,
    `/workspace.bak`,
    `packages/workspace/x`,
    `$DIR/workspace`,
    `file:///workspace/x`,
    `"$(printf '%s' /workspace/a.txt)"`,
    `"see /workspace/a.txt"`,
    `x'/workspace/a'`,
    `"$DIR"'/workspace/b'`,
    `wc -c "/workspace/a.md"`,
    `sh -c 'cat /workspace/a'`,
    `"$HOST_PATH" $HOST_PATH`,
  ])('translates %s as 1.16.0 did', async form => {
    const rootDir = await createHostRoot('plain');
    const hostRoot = await realpath(rootDir);
    await writeFile(path.join(rootDir, 'a.md'), '');
    await writeFile(path.join(rootDir, '.env'), '');
    const env = {
      NAME: 'a.txt',
      SUB: '/sub',
      DIR: '/tmp',
      HOST_PATH: `${hostRoot}/h.txt`,
    };

    const reference = spawnSync(
      '/bin/sh',
      ['-c', translateAs1160(printing(form), hostRoot)],
      {
        cwd: hostRoot,
        env: { ...process.env, ...env, OUT: printedFile(rootDir) },
      },
    );
    expect(reference).toMatchObject({ status: 0, stderr: Buffer.from('') });
    const expected = await readPrinted(rootDir);
    expect(expected.length).toBeGreaterThan(0);

    await expect(printed(rootDir, form, env)).resolves.toEqual(expected);
  });
});

describe('ownWorkingDirectory', () => {
  it.each([
    {},
    { image: 'vercel/sandbox/universal' },
    { image: 'vercel/sandbox/node:24' },
    { image: 'vercel/sandbox/python:3.14' },
    { image: 'vercel/sandbox/arch:latest' },
  ])('chooses /vercel with %j', settings => {
    expect(ownWorkingDirectory({ type: 'vercel', ...settings })).toBe(
      '/vercel',
    );
  });

  it.each([
    { runtime: 'node24' },
    { image: 'vercel/sandbox/node:al-24' },
    { image: 'vercel/sandbox/node@sha256:0123' },
    { image: 'vercel/sandbox/future:1' },
    { image: 'team/app' },
    { source: { type: 'snapshot', snapshotId: 'x' } },
    { template: {} },
    { mounts: {} },
  ])('asks the sandbox with %j', settings => {
    expect(ownWorkingDirectory({ type: 'vercel', ...settings })).toBe(
      undefined,
    );
  });
});

describe('vercel sandbox provider', () => {
  it.each([{ runtime: 'node24' }, { image: 'vercel/sandbox/node:24' }])(
    'loads the optional provider lazily with %j',
    async environment => {
      const mockSession = { id: 'vercel-session' };
      const createVercelNetworkSandboxSession = vi
        .fn()
        .mockResolvedValue(mockSession);
      const resumeVercelNetworkSandboxSession = vi
        .fn()
        .mockResolvedValue(mockSession);
      const loaded = vi.fn();
      vi.doMock('@ai-sdk/sandbox-vercel', () => {
        loaded();
        return {
          createVercelNetworkSandboxSession,
          resumeVercelNetworkSandboxSession,
        };
      });

      const provider = createSandboxProvider({
        type: 'vercel',
        ...environment,
        ports: [3000],
        timeout: 60_000,
        name: 'legacy-template-name',
        eagerStart: true,
        teamId: 'team_1',
      });

      expect(loaded).not.toHaveBeenCalled();
      await expect(
        provider.createSession({ sessionId: 'test-session' }),
      ).resolves.toBe(mockSession);
      // `name` named the legacy bootstrap template; it must not become the
      // live sandbox name, which follows the legacy session naming instead.
      // `eagerStart` is a setting of runcell.
      expect(createVercelNetworkSandboxSession).toHaveBeenCalledWith({
        ...environment,
        ports: [3000],
        timeout: 60_000,
        teamId: 'team_1',
        sandboxId: 'ai-sdk-harness-session-test-session',
      });

      await expect(
        provider.resumeSession?.({ sessionId: 'test-session' }),
      ).resolves.toBe(mockSession);
      // Resume forwards only the lookup settings.
      expect(resumeVercelNetworkSandboxSession).toHaveBeenCalledWith({
        teamId: 'team_1',
        sandboxId: 'ai-sdk-harness-session-test-session',
      });
    },
  );

  it('resumes with own lookup settings only', async () => {
    const resumeVercelNetworkSandboxSession = vi.fn().mockResolvedValue({});
    vi.doMock('@ai-sdk/sandbox-vercel', () => ({
      createVercelNetworkSandboxSession: vi.fn(),
      resumeVercelNetworkSandboxSession,
    }));

    const provider = createSandboxProvider({
      type: 'vercel',
      __proto__: { token: 'test', teamId: 'inherited' },
    });
    await provider.resumeSession?.({ sessionId: 'test-session' });

    expect(resumeVercelNetworkSandboxSession).toHaveBeenCalledWith({
      sandboxId: 'ai-sdk-harness-session-test-session',
    });
  });

  it('warns once when it creates missing sandboxes again', async () => {
    const notFound = Object.assign(new Error('not found'), {
      response: { status: 404 },
    });
    vi.doMock('@ai-sdk/sandbox-vercel', () => ({
      createVercelNetworkSandboxSession: vi.fn().mockResolvedValue({}),
      resumeVercelNetworkSandboxSession: vi.fn().mockRejectedValue(notFound),
    }));
    const emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    // The warning is once per process, so this test needs its own module.
    vi.resetModules();
    const fresh = await import('./sandbox.js');
    const provider = fresh.createSandboxProvider({ type: 'vercel' });
    await provider.resumeSession?.({ sessionId: 'user-1' });
    await provider.resumeSession?.({ sessionId: 'user-2' });

    expect(emitWarning).toHaveBeenCalledOnce();
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('created an empty one'),
      { code: 'RUNCELL_SANDBOX_RECREATED' },
    );
    // The id can name a user or a conversation, so it stays out of the logs.
    expect(emitWarning.mock.calls[0]?.[0]).not.toContain('user-1');
  });
});

describe('readProcParents', () => {
  it('reads parent pids from /proc stat lines with awkward command names', async () => {
    const procDir = await mkdtemp(path.join(tmpdir(), 'runcell-proc-'));
    onTestFinished(() => rm(procDir, { recursive: true, force: true }));
    const entries: Record<string, string | undefined> = {
      '1': '1 (init) S 0 1 1 0 -1 4194560',
      '40': '40 (my shell) worker) S 1 40 40 0 -1 4194560',
      '41': '41 (sleep) S 40 40 40 0 -1 4194560',
      '42': undefined,
      self: '1 (init) S 0 1 1 0 -1 4194560',
    };
    for (const [entry, line] of Object.entries(entries)) {
      await mkdir(path.join(procDir, entry));
      if (line !== undefined) {
        await writeFile(path.join(procDir, entry, 'stat'), `${line}\n`);
      }
    }

    await expect(readProcParents(procDir)).resolves.toEqual(
      new Map([
        [40, 1],
        [41, 40],
      ]),
    );
  });
});

describe('processIsGone', () => {
  it('treats an exited process that nobody has reaped as gone', async () => {
    const procDir = await mkdtemp(path.join(tmpdir(), 'runcell-proc-'));
    onTestFinished(() => rm(procDir, { recursive: true, force: true }));
    const statFile = path.join(procDir, String(process.pid), 'stat');
    await mkdir(path.dirname(statFile));

    await writeFile(statFile, `${process.pid} (node) S 1 1 1 0 -1 4194560\n`);
    expect(processIsGone(process.pid, procDir)).toBe(false);
    await writeFile(statFile, `${process.pid} (node) Z 1 1 1 0 -1 4194560\n`);
    expect(processIsGone(process.pid, procDir)).toBe(true);
    expect(processIsGone(process.pid, path.join(procDir, 'none'))).toBe(false);
  });
});
