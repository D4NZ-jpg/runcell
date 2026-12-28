import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandboxProvider } from '../../agent/src/sandbox';
import type { PiFileMutations } from './pi-file-mutations';
import { createPiPathMapper } from './pi-paths';
import { createPiRemoteOps, type PiRemoteOps } from './pi-remote-ops';

for (const type of ['virtual', 'host'] as const) {
  describe(`createPiRemoteOps with the ${type} sandbox`, () => {
    let rootDir: string;
    let ops: PiRemoteOps;
    let sandbox: Experimental_SandboxSession;
    let fileMutations: PiFileMutations;

    beforeEach(async () => {
      rootDir = await mkdtemp(path.join(tmpdir(), 'pi-remote-ops-'));
      sandbox = await createSandboxProvider(
        type === 'host' ? { type, rootDir } : { type },
      ).createSession();
      const sandboxWorkDir = sandbox.defaultWorkingDirectory;
      fileMutations = new Map();
      ops = createPiRemoteOps({
        sandbox,
        paths: createPiPathMapper({ hostWorkDir: rootDir, sandboxWorkDir }),
        fileMutations,
        sandboxId: "sandbox",
        settleOnAbort: () => true,
        isStopped: () => false,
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
      await expect(ops.listDirectory('missing')).rejects.toThrow(
        'Path not found',
      );
      await expect(ops.listDirectory('a.ts')).rejects.toThrow(
        'Not a directory',
      );
    });

    it('keeps parallel edits that spell one path differently', async () => {
      const absolute = path.posix.join(
        sandbox.defaultWorkingDirectory,
        'src/a.ts',
      );
      const spellings = [
        'src/a.ts',
        './src/a.ts',
        'src/../src//a.ts',
        absolute,
        `${absolute}/`,
        path.join(rootDir, 'src/a.ts'),
      ];
      await ops.writeFile(
        'src/a.ts',
        spellings.map((_, index) => `<old${index}>`).join(''),
      );
      await Promise.all(
        spellings.map((spelling, index) =>
          ops.editFile(spelling, `<old${index}>`, `<new${index}>`),
        ),
      );
      expect((await ops.readBuffer('src/a.ts')).toString('utf8')).toBe(
        spellings.map((_, index) => `<new${index}>`).join(''),
      );
      expect(fileMutations.size).toBe(0);
    });

    it('preserves filename suffixes', async () => {
      for (const name of ['star*', 'equal=', 'at@', 'pipe|', 'dir@/file']) {
        await ops.writeFile(name, 'text');
      }
      expect(await ops.listDirectory()).toEqual([
        'at@',
        'dir@/',
        'equal=',
        'pipe|',
        'star*',
      ]);
    });

    it('preserves padded names and escapes embedded newlines', async () => {
      await ops.writeFile(' has space ', 'text');
      expect(await ops.listDirectory()).toEqual([' has space ']);
      await ops.writeFile('line\nbreak', 'text');
      expect(await ops.listDirectory()).toEqual([
        ' has space ',
        'line\\nbreak',
      ]);
    });

    it('does not treat successful filenames as failure sentinels', async () => {
      for (const name of [
        '__PI_LS_NOT_FOUND__',
        '__PI_LS_NOT_DIR__.txt',
        '__PI_FIND_NOT_FOUND__',
        '__PI_GREP_NOT_FOUND__',
      ]) {
        await ops.writeFile(name, 'hit');
      }
      expect(await ops.listDirectory()).toHaveLength(4);
      expect(await ops.findFiles('*')).toHaveLength(4);
      expect(await ops.grepFiles('hit', {})).toContain('__PI_GREP_NOT_FOUND__');
      await expect(ops.findFiles('*', 'missing')).rejects.toThrow(
        'Path not found',
      );
    });

    it('finds a filename equal to the find failure sentinel', async () => {
      await ops.writeFile('__PI_FIND_NOT_FOUND__', 'hit');
      expect(await ops.findFiles('*')).toEqual(['__PI_FIND_NOT_FOUND__']);
    });

    it('searches matching text and distinguishes no matches from errors', async () => {
      await ops.writeFile('a.ts', 'TODO\nnext\nTODO\n');
      expect(await ops.grepFiles('TODO', {})).toContain('a.ts:1:TODO');
      expect(await ops.grepFiles('absent', {})).toBe('No matches found');
      await expect(ops.grepFiles('TODO', { path: 'missing' })).rejects.toThrow(
        'Path not found',
      );
      await expect(ops.grepFiles('[', { limit: 1 })).rejects.toThrow();
      expect(await ops.grepFiles('TODO', { limit: 1 })).toMatch(
        /^(?:\.\/)?a\.ts:1:TODO$/,
      );
      expect(
        await ops.grepFiles('todo', { ignoreCase: true, context: 1 }),
      ).toContain('next');
    });

    it('uses extended regex by default and literal matching when requested', async () => {
      await ops.writeFile('sample.txt', 'foo\nbar\nfoo|bar\n-dash\n');
      const regex = await ops.grepFiles('^(foo|bar)$', { path: 'sample.txt' });
      expect(regex).toBe('sample.txt:1:foo\nsample.txt:2:bar');
      expect(
        await ops.grepFiles('foo|bar', { literal: true, path: 'sample.txt' }),
      ).toBe('sample.txt:3:foo|bar');
      expect(await ops.grepFiles('-dash', { path: 'sample.txt' })).toBe(
        'sample.txt:4:-dash',
      );
      await ops.writeFile('-sample.txt', '-dash');
      expect(await ops.grepFiles('-dash', { path: '-sample.txt' })).toContain(
        '-sample.txt:1:-dash',
      );
    });

    it('matches basename globs and rejects slash globs with path guidance', async () => {
      await ops.writeFile('src/a.ts', 'hit');
      await ops.writeFile('src/nested/b.ts', 'hit');
      await ops.writeFile('src/a.js', 'hit');
      await ops.writeFile('other/c.ts', 'hit');
      const matches = await ops.grepFiles('hit', { path: 'src', glob: '*.ts' });
      expect(matches).toContain('src/a.ts:1:hit');
      expect(matches).toContain('src/nested/b.ts:1:hit');
      expect(matches).not.toContain('other/');
      expect(matches).not.toContain('a.js');
      await expect(
        ops.grepFiles('hit', { glob: 'src/**/*.ts' }),
      ).rejects.toThrow(/path.*basename/i);
      expect(await ops.grepFiles('hit', { glob: '*.json' })).toBe(
        'No matches found',
      );
    });

    it('matches a hidden file selected explicitly with a basename glob', async () => {
      await ops.writeFile('.hidden.ts', 'hit');
      expect(
        await ops.grepFiles('hit', { path: '.hidden.ts', glob: '*.ts' }),
      ).toContain('.hidden.ts:1:hit');
    });

    it.runIf(type === 'host')(
      'includes hidden files and hidden subdirectories in recursive basename searches',
      async () => {
        await ops.writeFile('.hidden.ts', 'hit');
        await ops.writeFile('src/.private/inner.ts', 'hit');
        const matches = await ops.grepFiles('hit', { glob: '*.ts' });
        expect(matches).toContain('.hidden.ts:1:hit');
        expect(matches).toContain('src/.private/inner.ts:1:hit');
      },
    );

    it.runIf(type === 'host')(
      'searches a basename glob whose matching filenames exceed shell argument limits',
      async () => {
        for (let i = 0; i < 6000; i++) {
          await writeFile(
            path.join(rootDir, `${i}-${'x'.repeat(200)}.ts`),
            'hit',
          );
        }
        const output = await ops.grepFiles('hit', { glob: '*.ts', limit: 1 });
        expect(output).toContain(':1:hit');
        expect(output.split('\n')).toHaveLength(1);
      },
      30000,
    );

    it.runIf(type === 'host' && process.getuid?.() !== 0)(
      'returns readable search results when a subdirectory is unreadable',
      async () => {
        await ops.writeFile('readable.ts', 'hit');
        await ops.writeFile('private/secret.ts', 'hit');
        const privateDir = path.join(rootDir, 'private');
        await chmod(privateDir, 0);
        try {
          expect(await ops.findFiles('*.ts')).toEqual(['readable.ts']);
          expect(await ops.grepFiles('hit', {})).toContain('readable.ts:1:hit');
          expect(await ops.grepFiles('hit', { glob: '*.ts' })).toContain(
            'readable.ts:1:hit',
          );
        } finally {
          await chmod(privateDir, 0o700);
        }
      },
    );

    it('bounds stdout inside the sandbox before returning it to the host', async () => {
      await ops.writeFile('large.txt', 'hit\n'.repeat(20000));
      const run = vi.spyOn(sandbox, 'run');
      expect(await ops.grepFiles('hit', { limit: 1 })).toContain(
        'large.txt:1:hit',
      );
      expect(run).toHaveBeenCalledOnce();
      const result = await run.mock.results[0].value;
      expect(result.stdout.trim().split('\n')).toHaveLength(1);
      run.mockRestore();
    });

    it('returns readable matches with a broken symlink and binary file present', async () => {
      await ops.writeFile('a.ts', 'hit');
      await ops.exec(
        "ln -s missing broken; printf 'hit\\000bytes\\n' > binary.bin",
        '.',
        { onData: () => {} },
      );
      expect(await ops.grepFiles('hit', {})).toContain('a.ts:1:hit');
    });

    it('reads and writes names beginning with two dots without accepting parent traversal', async () => {
      await ops.writeFile('..data/file', 'hit');
      expect((await ops.readBuffer('..data/file')).toString()).toBe('hit');
      await expect(ops.writeFile('../escape', 'bad')).rejects.toThrow(
        /escapes/,
      );
    });

    it('executes bash and supports read and edit', async () => {
      const chunks: Buffer[] = [];
      expect(
        await ops.exec("printf 'hello' > created.txt; cat created.txt", '.', {
          onData: chunk => chunks.push(chunk),
        }),
      ).toEqual({ exitCode: 0 });
      expect(Buffer.concat(chunks).toString()).toBe('hello');
      await ops.editFile('created.txt', 'hello', 'updated');
      expect((await ops.readBuffer('created.txt')).toString()).toBe('updated');
    });

    it('does not execute bash with an already-aborted signal', async () => {
      await expect(
        ops.exec('touch started', '.', {
          onData: () => {},
          signal: AbortSignal.abort(new Error('cancelled')),
        }),
      ).rejects.toThrow('cancelled');
      await expect(ops.readBuffer('started')).rejects.toThrow('Path not found');
    });
  });
}
