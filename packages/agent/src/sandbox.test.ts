import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { InvalidOptionError } from './errors.js';
import { createSandboxProvider, resolveSandboxConfig } from './sandbox.js';

afterEach(() => {
  vi.doUnmock('@ai-sdk/sandbox-vercel');
  vi.unstubAllEnvs();
});

async function createHostRoot(): Promise<string> {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'runcell-host-'));
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }));
  return rootDir;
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

  it('rejects pre-created vercel sandboxes', () => {
    expect(() => resolveSandboxConfig({ type: 'vercel', sandbox: {} })).toThrow(
      InvalidOptionError,
    );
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
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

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
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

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
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
      env: { FROM_SETTINGS: '/workspace/pi-test-session/settings-dir' },
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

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
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
      env: { OPENAI_API_KEY: 'explicitly-exposed' },
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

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
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
      env: { FROM_SETTINGS: 'settings', OVERRIDDEN: 'settings' },
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

    const result = await session.run({
      command: 'printf "%s|%s|%s" "$FROM_SETTINGS" "$OVERRIDDEN" "$LC_ALL"',
      env: { OVERRIDDEN: 'per-command' },
    });

    expect(result.stdout).toBe('settings|per-command|en_US.UTF-8');
  });

  it('inherits the full environment when inheritHostEnv is true', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');

    const rootDir = await createHostRoot();
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
      inheritHostEnv: true,
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

    const result = await session.run({
      command: 'printf "%s" "$ANTHROPIC_API_KEY"',
    });

    expect(result.stdout).toBe('sk-secret');
  });

  it('drops opt-in env entries whose value is undefined', async () => {
    const rootDir = await createHostRoot();
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
      env: { NOT_SET_ON_HOST: undefined, PRESENT: 'yes' },
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

    const result = await session.run({
      command: 'printf "%s|%s" "${NOT_SET_ON_HOST-unset}" "$PRESENT"',
    });

    expect(result.stdout).toBe('unset|yes');
  });

  it('rejects commands when the abort signal is already aborted', async () => {
    const rootDir = await createHostRoot();
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

    await expect(
      session.run({
        command: `printf ran > ${path.join(rootDir, 'ran.txt')}`,
        abortSignal: AbortSignal.abort(),
      }),
    ).rejects.toThrow('aborted');
    await expect(readFile(path.join(rootDir, 'ran.txt'))).rejects.toThrow();
  });

  it('rejects wait() when the shell cannot spawn', async () => {
    const rootDir = await createHostRoot();
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

    const proc = await session.spawn({
      command: 'echo hi',
      workingDirectory: '/workspace/does-not-exist',
    });

    await expect(proc.wait()).rejects.toThrow('ENOENT');
  });

  it('maps signal-terminated commands to 128 + signal number', async () => {
    const rootDir = await createHostRoot();
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

    const result = await session.run({ command: 'kill -TERM $$' });

    expect(result.exitCode).toBe(143);
  });

  it('rejects file access outside rootDir', async () => {
    const rootDir = await createHostRoot();
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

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
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    const session = await provider.createSession({ sessionId: 'test-session' });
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
    const provider = createSandboxProvider({
      type: 'host',
      rootDir,
      isolation: 'external',
    });
    const session = await provider.createSession({ sessionId: 'test-session' });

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
        teamId: 'team_1',
      });

      expect(loaded).not.toHaveBeenCalled();
      await expect(
        provider.createSession({ sessionId: 'test-session' }),
      ).resolves.toBe(mockSession);
      // `name` named the legacy bootstrap template; it must not become the
      // live sandbox name, which follows the legacy session naming instead.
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
});
