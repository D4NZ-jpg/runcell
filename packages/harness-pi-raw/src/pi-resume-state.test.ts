import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  persistSessionFileToSandbox,
  pullSessionFileFromSandbox,
} from './pi-resume-state';

const execFileAsync = promisify(execFile);

/*
 * A sandbox whose paths are host paths: commands run in a real shell with
 * `cwd` as the working directory, so an unquoted path shows up as stray
 * entries on disk.
 */
function createHostShellSandbox(cwd: string): Experimental_SandboxSession {
  return {
    run: vi.fn(async ({ command }: { command: string }) => {
      const { stdout, stderr } = await execFileAsync(
        '/bin/sh',
        ['-c', command],
        { cwd },
      );
      return { stdout, stderr, exitCode: 0 };
    }),
    readBinaryFile: vi.fn(
      async ({ path: target }: { path: string }) =>
        new Uint8Array(await readFile(target)),
    ),
    writeBinaryFile: vi.fn(
      async ({
        path: target,
        content,
      }: {
        path: string;
        content: Uint8Array;
      }) => {
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, content);
      },
    ),
  } as unknown as Experimental_SandboxSession;
}

describe('persistSessionFileToSandbox', () => {
  const scratchDirs: string[] = [];
  afterEach(async () => {
    for (const dir of scratchDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('quotes the journal directory for the sandbox shell', async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), 'pi-resume-state-'));
    scratchDirs.push(scratch);
    await fs.promises.writeFile(path.join(scratch, 'session.jsonl'), '{}\n');
    const run = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const writeBinaryFile = vi.fn(async () => {});
    const sandbox = {
      run,
      writeBinaryFile,
    } as unknown as Experimental_SandboxSession;

    await persistSessionFileToSandbox({
      sandbox,
      sessionWorkDir: "/data/My Project's $HOME",
      hostSessionFile: path.join(scratch, 'session.jsonl'),
      sessionFileName: 'session.jsonl',
    });

    expect(run).toHaveBeenCalledWith({
      command: `mkdir -p '/data/My Project'\\''s $HOME/.pi-sessions'`,
    });
    expect(writeBinaryFile).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/data/My Project's $HOME/.pi-sessions/session.jsonl",
      }),
    );
  });

  // Runs the sandbox command in a real POSIX shell.
  it.skipIf(process.platform === 'win32')(
    'writes the journal under a workspace path containing spaces',
    async () => {
      const scratch = await mkdtemp(path.join(tmpdir(), 'pi-resume-state-'));
      scratchDirs.push(scratch);
      const hostSessionDir = path.join(scratch, 'host-sessions');
      await fs.promises.mkdir(hostSessionDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(hostSessionDir, 'session.jsonl'),
        '{"a":1}\n',
      );
      const sessionWorkDir = path.join(scratch, 'data', 'My Project');
      await fs.promises.mkdir(sessionWorkDir, { recursive: true });
      const sandbox = createHostShellSandbox(scratch);

      await persistSessionFileToSandbox({
        sandbox,
        sessionWorkDir,
        hostSessionFile: path.join(hostSessionDir, 'session.jsonl'),
        sessionFileName: 'session.jsonl',
      });

      expect(
        fs.readFileSync(
          path.join(sessionWorkDir, '.pi-sessions', 'session.jsonl'),
          'utf8',
        ),
      ).toBe('{"a":1}\n');
      // No stray directories from splitting the path on the space.
      expect(fs.readdirSync(scratch).sort()).toEqual(['data', 'host-sessions']);
      expect(fs.readdirSync(path.join(scratch, 'data'))).toEqual([
        'My Project',
      ]);

      const pulledHostDir = path.join(scratch, 'pulled-sessions');
      await expect(
        pullSessionFileFromSandbox({
          sandbox,
          sessionWorkDir,
          hostSessionDir: pulledHostDir,
          sessionFileName: 'session.jsonl',
        }),
      ).resolves.toBe(path.join(pulledHostDir, 'session.jsonl'));
      expect(
        fs.readFileSync(path.join(pulledHostDir, 'session.jsonl'), 'utf8'),
      ).toBe('{"a":1}\n');
    },
  );
});
