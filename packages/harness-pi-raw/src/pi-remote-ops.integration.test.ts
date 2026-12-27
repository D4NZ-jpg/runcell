import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandboxProvider } from '../../agent/src/sandbox';
import { createPiPathMapper } from './pi-paths';
import { createPiRemoteOps, type PiRemoteOps } from './pi-remote-ops';

for (const type of ['virtual', 'host'] as const) {
  describe(`createPiRemoteOps with the ${type} sandbox`, () => {
    let rootDir: string;
    let ops: PiRemoteOps;

    beforeEach(async () => {
      rootDir = await mkdtemp(path.join(tmpdir(), 'pi-remote-ops-'));
      const sandbox = await createSandboxProvider(
        type === 'host' ? { type, rootDir } : { type },
      ).createSession();
      const sandboxWorkDir = sandbox.defaultWorkingDirectory;
      ops = createPiRemoteOps({
        sandbox,
        paths: createPiPathMapper({ hostWorkDir: rootDir, sandboxWorkDir }),
      });
    });

    afterEach(async () => {
      await rm(rootDir, { recursive: true, force: true });
    });

    it('lists files, hidden entries and directory markers', async () => {
      await ops.writeFile('a.ts', 'TODO');
      await ops.writeFile('.hidden', 'hidden');
      await ops.writeFile('src/b.ts', 'TODO');
      expect(await ops.listDirectory()).toEqual(['.hidden', 'a.ts', 'src/']);
      expect(await ops.listDirectory('.', 1)).toEqual(['.hidden']);
      await expect(ops.listDirectory('missing')).rejects.toThrow('Path not found');
      await expect(ops.listDirectory('a.ts')).rejects.toThrow('Not a directory');
    });

    it('preserves filename suffixes', async () => {
      for (const name of ['star*', 'equal=', 'at@', 'pipe|', 'dir@/file']) {
        await ops.writeFile(name, 'text');
      }
      expect(await ops.listDirectory()).toEqual([
        'at@', 'dir@/', 'equal=', 'pipe|', 'star*',
      ]);
    });

    it('preserves padded names and escapes embedded newlines', async () => {
      await ops.writeFile(' has space ', 'text');
      expect(await ops.listDirectory()).toEqual([' has space ']);
      await ops.writeFile('line\nbreak', 'text');
      expect(await ops.listDirectory()).toEqual([' has space ', 'line\\nbreak']);
    });

    it('does not treat successful filenames as failure sentinels', async () => {
      for (const name of ['__PI_LS_NOT_FOUND__', '__PI_LS_NOT_DIR__.txt', '__PI_FIND_NOT_FOUND__', '__PI_GREP_NOT_FOUND__']) {
        await ops.writeFile(name, 'hit');
      }
      expect(await ops.listDirectory()).toHaveLength(4);
      expect(await ops.findFiles('*')).toHaveLength(4);
      await expect(ops.findFiles('*', 'missing')).rejects.toThrow('Path not found');
    });

    it('does not execute bash with an already-aborted signal', async () => {
      await expect(ops.exec('touch started', '.', {
        onData: () => {},
        signal: AbortSignal.abort(new Error('cancelled')),
      })).rejects.toThrow('cancelled');
      await expect(ops.readBuffer('started')).rejects.toThrow('Path not found');
    });
  });
}
