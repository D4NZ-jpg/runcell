import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { WorkerOptions } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { isToolContent } from '@local/harness-pi-raw';
import { tinyPdf } from './pdf-pages.fixture.js';
import {
  createReadPdfPagesTool,
  isPdfFile,
  loadPdfPageRenderer,
  pdfRenderWorkerThreadIdForTests,
  type PdfPageRenderer,
} from './pdf-pages.js';

// Rendering spawns a worker and loads pdfjs; generous for loaded CI boxes.
const RENDER_TIMEOUT_MS = 60_000;

async function requireRenderer(): Promise<PdfPageRenderer> {
  const renderer = await loadPdfPageRenderer();
  if (renderer === undefined) {
    throw new Error('optional PDF peers are missing in the dev environment');
  }
  return renderer;
}

async function imageSize(
  rendered: readonly { png: Uint8Array }[],
): Promise<{ width: number; height: number }> {
  const [first] = rendered;
  if (first === undefined) {
    throw new Error('no page was rendered');
  }
  const { loadImage } = await import('@napi-rs/canvas');
  const decoded = await loadImage(Buffer.from(first.png));
  return { width: decoded.width, height: decoded.height };
}

describe('isPdfFile', () => {
  it('detects PDFs by media type or extension', () => {
    expect(isPdfFile({ path: 'a.bin', mediaType: 'application/pdf' })).toBe(
      true,
    );
    expect(isPdfFile({ path: 'attachments/Factura.PDF' })).toBe(true);
    expect(isPdfFile({ path: 'a.png', mediaType: 'image/png' })).toBe(false);
  });
});

describe('loadPdfPageRenderer', () => {
  it(
    'renders pages to PNG at the 1600 px long edge',
    async () => {
      const renderer = await requireRenderer();

      const { pageCount, rendered } = await renderer.render(
        tinyPdf(),
        undefined,
      );
      expect(pageCount).toBe(1);
      expect(rendered).toHaveLength(1);
      expect(rendered[0]?.page).toBe(1);
      // PNG signature.
      expect(rendered[0]?.png[0]).toBe(0x89);
      expect(rendered[0]?.png[1]).toBe(0x50);
      // The 200x100 pt fixture page scaled by the capped factor of 3.
      await expect(imageSize(rendered)).resolves.toEqual({
        width: 600,
        height: 300,
      });
    },
    RENDER_TIMEOUT_MS,
  );

  it.each([
    [2400, 1800, 1600, 1200],
    [1800, 2400, 1200, 1600],
    [800, 600, 1600, 1200],
    [200, 100, 600, 300],
  ])(
    'renders a %i by %i point page at %i by %i pixels',
    async (width, height, expectedWidth, expectedHeight) => {
      const renderer = await requireRenderer();
      const pdf = Buffer.from(
        Buffer.from(tinyPdf())
          .toString('latin1')
          .replace('MediaBox[0 0 200 100]', `MediaBox[0 0 ${width} ${height}]`),
        'latin1',
      );
      const { rendered } = await renderer.render(pdf, [1]);
      const image = rendered[0];
      if (image === undefined) {
        throw new Error('the requested PDF page was not rendered');
      }
      const png = Buffer.from(image.png);
      expect(png.readUInt32BE(16)).toBe(expectedWidth);
      expect(png.readUInt32BE(20)).toBe(expectedHeight);
    },
    RENDER_TIMEOUT_MS,
  );

  it(
    'rejects out-of-range pages',
    async () => {
      const renderer = await requireRenderer();
      await expect(renderer.render(tinyPdf(), [2])).rejects.toThrow(
        'does not exist',
      );
    },
    RENDER_TIMEOUT_MS,
  );

  it('caps the pages per call', async () => {
    const renderer = await requireRenderer();
    await expect(
      renderer.render(tinyPdf(), [1, 1, 1, 1, 1, 1, 1, 1, 1]),
    ).rejects.toThrow('at most 8');
  });

  it(
    'reuses one render worker across calls and leaves the input intact',
    async () => {
      const renderer = await requireRenderer();
      const bytes = tinyPdf();
      const original = Uint8Array.from(bytes);

      await renderer.render(bytes, [1]);
      const threadId = pdfRenderWorkerThreadIdForTests();
      expect(threadId).toBeDefined();
      await renderer.render(bytes, [1]);
      expect(pdfRenderWorkerThreadIdForTests()).toBe(threadId);
      expect(bytes).toEqual(original);
    },
    RENDER_TIMEOUT_MS,
  );

  it(
    'drops a running or queued job when its signal aborts and keeps serving',
    async () => {
      const renderer = await requireRenderer();
      await renderer.render(tinyPdf(), [1]);
      const threadId = pdfRenderWorkerThreadIdForTests();
      const runningAbort = new AbortController();
      const queuedAbort = new AbortController();

      const running = renderer.render(
        tinyPdf(),
        [1, 1, 1, 1, 1, 1, 1, 1],
        runningAbort.signal,
      );
      const queued = renderer.render(tinyPdf(), [1], queuedAbort.signal);
      const last = renderer.render(tinyPdf(), [1]);
      const settled = Promise.allSettled([running, queued]);
      queuedAbort.abort(new Error('queued run cancelled'));
      await sleep(5);
      runningAbort.abort(new Error('running run cancelled'));

      expect(await settled).toMatchObject([
        { status: 'rejected', reason: { message: 'running run cancelled' } },
        { status: 'rejected', reason: { message: 'queued run cancelled' } },
      ]);
      expect((await last).rendered).toHaveLength(1);
      expect(pdfRenderWorkerThreadIdForTests()).toBe(threadId);
    },
    RENDER_TIMEOUT_MS,
  );

  it(
    'does not keep the process alive once a render is done',
    async () => {
      // A child process renders once through the source (tsx resolves the
      // .js imports) and must exit on its own: the worker is unref'd.
      const dir = await mkdtemp(path.join(tmpdir(), 'runcell-pdf-exit-'));
      try {
        const script = path.join(dir, 'render-once.mjs');
        const from = (file: string) =>
          pathToFileURL(path.join(import.meta.dirname, file)).href;
        await writeFile(
          script,
          [
            `import { loadPdfPageRenderer } from '${from('pdf-pages.ts')}';`,
            `import { tinyPdf } from '${from('pdf-pages.fixture.ts')}';`,
            'const renderer = await loadPdfPageRenderer();',
            'const { rendered } = await renderer.render(tinyPdf(), [1]);',
            'console.log(`rendered ${rendered.length}`);',
          ].join('\n'),
        );
        const { stdout } = await promisify(execFile)(
          process.execPath,
          ['--import', 'tsx', script],
          { cwd: path.resolve(import.meta.dirname, '..'), timeout: 55_000 },
        );
        expect(stdout.trim()).toBe('rendered 1');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    RENDER_TIMEOUT_MS,
  );

  it('resolves to undefined when an optional peer is not installed', async () => {
    vi.resetModules();
    vi.doMock('node:module', async importOriginal => {
      const actual = await importOriginal<typeof import('node:module')>();
      return Object.assign({}, actual, {
        createRequire: () => ({
          resolve: (id: string) => {
            throw new Error(`Cannot find module '${id}'`);
          },
        }),
      });
    });
    try {
      const fresh = await import('./pdf-pages.js');
      await expect(fresh.loadPdfPageRenderer()).resolves.toBeUndefined();
    } finally {
      vi.doUnmock('node:module');
      vi.resetModules();
    }
  });
});

/** Takes jobs, then dies on the first one, like a PDF that kills pdfjs. */
const CRASHING_WORKER = new URL(
  'data:text/javascript,' +
    encodeURIComponent(
      `import { parentPort, workerData } from 'node:worker_threads';
       parentPort.on('message', () => { throw new Error('boom'); });
       Atomics.store(workerData.started, 0, 1);`,
    ),
);
/** Never finishes its first job and never yields, like an endless page. */
const STUCK_WORKER = new URL(
  'data:text/javascript,' +
    encodeURIComponent(
      `import { parentPort, workerData } from 'node:worker_threads';
       parentPort.on('message', () => { for (;;); });
       Atomics.store(workerData.started, 0, 1);`,
    ),
);
/** Answers each job after 6 s, longer than a cancelled job may take. */
const SLOW_WORKER = new URL(
  'data:text/javascript,' +
    encodeURIComponent(
      `import { parentPort, workerData } from 'node:worker_threads';
       parentPort.on('message', ({ type, id }) => {
         if (type !== 'render') return;
         setTimeout(() => {
           parentPort.postMessage({ id, ok: true, pageCount: 99, rendered: [] });
         }, 6_000);
       });
       Atomics.store(workerData.started, 0, 1);`,
    ),
);
const MISSING_WORKER = new URL('./no-such.worker.js', import.meta.url);

/**
 * Load a fresh pdf-pages module whose first render worker is replaced:
 * `firstWorker` is the script it runs, or an error its constructor throws.
 * Later workers are real. Collects the process warnings raised meanwhile.
 */
async function withFirstWorker(
  firstWorker: URL | Error,
  test: (renderer: PdfPageRenderer, warnings: Error[]) => Promise<void>,
): Promise<void> {
  let spawned = 0;
  vi.resetModules();
  vi.doMock('node:worker_threads', async importOriginal => {
    const actual = await importOriginal<typeof import('node:worker_threads')>();
    class FirstWorkerReplaced extends actual.Worker {
      constructor(url: URL, options?: WorkerOptions) {
        const isFirst = spawned++ === 0;
        if (isFirst && firstWorker instanceof Error) {
          throw firstWorker;
        }
        super(
          isFirst && firstWorker instanceof URL ? firstWorker : url,
          options,
        );
      }
    }
    return Object.assign({}, actual, { Worker: FirstWorkerReplaced });
  });
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => {
    if (
      'code' in warning &&
      warning.code === 'RUNCELL_PDF_WORKER_UNAVAILABLE'
    ) {
      warnings.push(warning);
    }
  };
  process.on('warning', onWarning);
  try {
    const fresh = await import('./pdf-pages.js');
    const renderer = await fresh.loadPdfPageRenderer();
    if (renderer === undefined) {
      throw new Error('optional PDF peers are missing in the dev environment');
    }
    await test(renderer, warnings);
    fresh.resetPdfPageRendererForTests();
  } finally {
    process.off('warning', onWarning);
    vi.doUnmock('node:worker_threads');
    vi.resetModules();
  }
}

describe('render worker that cannot start', () => {
  it.each([
    ['its file is missing', MISSING_WORKER],
    ['threads are not permitted', new Error('ERR_ACCESS_DENIED')],
  ])(
    'renders on the main thread with a warning when %s',
    async (_name, firstWorker) => {
      await withFirstWorker(firstWorker, async (renderer, warnings) => {
        const bytes = tinyPdf();
        const original = Uint8Array.from(bytes);

        const { pageCount, rendered } = await renderer.render(bytes, [1]);
        expect(pageCount).toBe(1);
        expect(rendered[0]?.png[0]).toBe(0x89);
        expect(bytes).toEqual(original);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]?.message).toContain('pdf-pages.worker.js');
      });
    },
    RENDER_TIMEOUT_MS,
  );

  it(
    'warns once for several jobs and still honors aborts and page errors',
    async () => {
      await withFirstWorker(MISSING_WORKER, async (renderer, warnings) => {
        const controller = new AbortController();
        const jobs = Promise.allSettled([
          renderer.render(tinyPdf(), [1]),
          renderer.render(tinyPdf(), [1], controller.signal),
          renderer.render(tinyPdf(), [2]),
          renderer.render(tinyPdf(), [1]),
        ]);
        controller.abort(new Error('run cancelled'));

        expect(await jobs).toMatchObject([
          { status: 'fulfilled' },
          { status: 'rejected', reason: { message: 'run cancelled' } },
          {
            status: 'rejected',
            reason: {
              message: expect.stringContaining('does not exist') as string,
            },
          },
          { status: 'fulfilled' },
        ]);
        expect(warnings).toHaveLength(1);
      });
    },
    RENDER_TIMEOUT_MS,
  );
});

describe('render worker that crashes mid-render', () => {
  it(
    'fails running and queued jobs, and the next call gets a fresh worker',
    async () => {
      await withFirstWorker(CRASHING_WORKER, async (renderer, warnings) => {
        const queued = renderer.render(tinyPdf(), [1]);
        const queuedFailure = expect(queued).rejects.toThrow('crashed: boom');
        // Retry from the rejection itself, before the dead worker's exit event.
        const retried = await renderer
          .render(tinyPdf(), [1])
          .catch((error: unknown) => {
            expect(String(error)).toContain('crashed: boom');
            return renderer.render(tinyPdf(), [1]);
          });
        await queuedFailure;

        expect(retried.rendered).toHaveLength(1);
        expect(warnings).toEqual([]);
      });
    },
    RENDER_TIMEOUT_MS,
  );

  it(
    'never retries the PDF on the main thread when the main thread was busy',
    async () => {
      await withFirstWorker(CRASHING_WORKER, async (renderer, warnings) => {
        const job = renderer.render(tinyPdf(), [1]);
        const failure = expect(job).rejects.toThrow('crashed: boom');
        // Block this thread while the worker starts, takes the job, and dies,
        // so every event about it is delivered at once.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
        await failure;
        expect(warnings).toEqual([]);
      });
    },
    RENDER_TIMEOUT_MS,
  );
});

describe('render worker that does not stop after a cancel', () => {
  it(
    'is replaced, and jobs queued by other runs render in the new worker',
    async () => {
      await withFirstWorker(STUCK_WORKER, async (renderer, warnings) => {
        const controller = new AbortController();
        const queuedAbort = new AbortController();
        const stuck = renderer.render(tinyPdf(), [1], controller.signal);
        const queued = Promise.allSettled([
          renderer.render(tinyPdf(), [1]),
          renderer.render(tinyPdf(), [1], queuedAbort.signal),
          renderer.render(tinyPdf(), [2]),
        ]);
        controller.abort(new Error('run cancelled'));
        queuedAbort.abort(new Error('queued run cancelled'));
        await expect(stuck).rejects.toThrow('run cancelled');

        expect(await queued).toMatchObject([
          { status: 'fulfilled', value: { pageCount: 1 } },
          { status: 'rejected', reason: { message: 'queued run cancelled' } },
          {
            status: 'rejected',
            reason: {
              message: expect.stringContaining('does not exist') as string,
            },
          },
        ]);
        expect((await renderer.render(tinyPdf(), [1])).rendered).toHaveLength(
          1,
        );
        expect(warnings).toEqual([]);
      });
    },
    RENDER_TIMEOUT_MS,
  );

  it(
    'is kept when only a queued job was cancelled behind a slow render',
    async () => {
      await withFirstWorker(SLOW_WORKER, async renderer => {
        const controller = new AbortController();
        const slow = renderer.render(tinyPdf(), [1]);
        const queued = renderer.render(tinyPdf(), [1], controller.signal);
        controller.abort(new Error('queued run cancelled'));
        await expect(queued).rejects.toThrow('queued run cancelled');
        // Only the slow worker itself answers with this page count.
        expect((await slow).pageCount).toBe(99);
      });
    },
    RENDER_TIMEOUT_MS,
  );
});

describe('createReadPdfPagesTool', () => {
  it(
    'returns tool content with a summary and PNG image parts',
    async () => {
      const renderer = await requireRenderer();
      const tool = createReadPdfPagesTool(
        new Map([['attachments/factura.pdf', tinyPdf()]]),
        renderer,
      );
      expect(tool.description).toContain('attachments/factura.pdf');

      const result = await tool.execute({
        path: 'attachments/factura.pdf',
        pages: [1],
      });
      expect(isToolContent(result)).toBe(true);
      const content = (
        result as { content: readonly { type: string; text?: string }[] }
      ).content;
      expect(content[0]).toMatchObject({ type: 'text' });
      expect(content[0]?.text).toContain('page(s) 1 of 1');
      expect(content[1]).toMatchObject({
        type: 'image',
        mediaType: 'image/png',
      });
    },
    RENDER_TIMEOUT_MS,
  );

  it('reports unknown paths with the available files', async () => {
    const renderer = await requireRenderer();
    const tool = createReadPdfPagesTool(
      new Map([['attachments/factura.pdf', tinyPdf()]]),
      renderer,
    );
    await expect(
      tool.execute({ path: 'nope.pdf' }) as Promise<unknown>,
    ).rejects.toThrow('attachments/factura.pdf');
  });
});
