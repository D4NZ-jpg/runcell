import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { toolContent } from '@local/harness-pi-raw';
import { z } from 'zod';
import type {
  PdfRenderJob,
  PdfWorkerData,
  PdfWorkerRequest,
  PdfWorkerResponse,
} from './pdf-pages.worker.js';
import {
  errorMessage,
  type PdfPageRenderResult,
  renderPdfPages,
} from './pdf-render.js';
import { currentRunContext } from './run-context.js';
import type { ToolDefinition } from './types.js';

/** Built-in tool name; reserved so user tools cannot collide with it. */
export const READ_PDF_PAGES_TOOL_NAME = 'readPdfPages';

const MAX_PAGES_PER_CALL = 8;
const DEFAULT_PAGES_PER_CALL = 4;
/**
 * How long a cancelled render may run on before its worker is replaced. A
 * worker stops only between pages, and a normal page takes well under this.
 */
const CANCEL_GRACE_MS = 5_000;

export interface PdfPageRenderer {
  /** Aborting `signal` drops the job; pages not yet rendered are skipped. */
  render(
    bytes: Uint8Array,
    pages: readonly number[] | undefined,
    signal?: AbortSignal,
  ): Promise<PdfPageRenderResult>;
}

interface PendingRenderJob {
  id: number;
  bytes: Uint8Array;
  pages: readonly number[] | undefined;
  signal: AbortSignal | undefined;
  /** The worker the job was last posted to; none on the main thread. */
  worker: RenderWorker | undefined;
  /** Already rejected; the worker has not confirmed that it stopped yet. */
  cancelled: boolean;
  resolve(result: PdfPageRenderResult): void;
  reject(error: Error): void;
}

interface RenderWorker {
  thread: Worker;
  /** See {@link PdfWorkerData.started}. */
  started: PdfWorkerData['started'];
  /**
   * Jobs the worker has not answered, in arrival order. It runs them in that
   * order one at a time, so the first is the one it is working on.
   */
  jobs: Map<number, PendingRenderJob>;
  /** Armed while the running job is cancelled. */
  cancelGrace: NodeJS.Timeout | undefined;
}

// One render worker per process, spawned on the first render and kept for
// later calls. It is unref'd while idle so it never keeps the process alive.
let renderWorker: RenderWorker | undefined;
let nextRenderJobId = 1;
let warnedWorkerUnavailable = false;

function spawnRenderWorker(): RenderWorker {
  // Resolved here, not at module load: import.meta.url is undefined in a
  // CommonJS bundle. vitest runs the TypeScript source, and Node strips the
  // worker's types itself.
  const file = import.meta.url.endsWith('.ts')
    ? './pdf-pages.worker.ts'
    : './pdf-pages.worker.js';
  const started = new Int32Array(new SharedArrayBuffer(4));
  const workerData: PdfWorkerData = { started };
  const thread = new Worker(new URL(file, import.meta.url), { workerData });
  thread.unref();
  const worker: RenderWorker = {
    thread,
    started,
    jobs: new Map(),
    cancelGrace: undefined,
  };
  thread.on('message', (response: PdfWorkerResponse) => {
    const job = takeRenderJob(worker, response.id);
    if (response.ok) {
      job?.resolve({
        pageCount: response.pageCount,
        rendered: response.rendered,
      });
    } else {
      job?.reject(new Error(response.error));
    }
  });
  thread.on('error', (error: unknown) => {
    retireRenderWorker(
      worker,
      new Error(`The PDF render worker crashed: ${errorMessage(error)}`, {
        cause: error,
      }),
    );
  });
  thread.on('exit', code => {
    retireRenderWorker(
      worker,
      new Error(`The PDF render worker exited with code ${code}.`),
    );
  });
  return worker;
}

function takeRenderJob(
  worker: RenderWorker,
  id: number,
): PendingRenderJob | undefined {
  const job = worker.jobs.get(id);
  if (job !== undefined) {
    worker.jobs.delete(id);
    clearTimeout(worker.cancelGrace);
    worker.cancelGrace = undefined;
    onRenderJobsChanged(worker);
  }
  return job;
}

/** Update what depends on a worker's jobs after one was cancelled or removed. */
function onRenderJobsChanged(worker: RenderWorker): void {
  const jobs = [...worker.jobs.values()];
  if (jobs.every(job => job.cancelled)) {
    worker.thread.unref();
  }
  if (jobs[0]?.cancelled === true) {
    worker.cancelGrace ??= setTimeout(() => {
      replaceStuckRenderWorker(worker);
    }, CANCEL_GRACE_MS).unref();
  }
}

/**
 * The running job was cancelled but its page does not end. Stop the worker,
 * and give the jobs queued behind it, which never started, to a fresh one.
 */
function replaceStuckRenderWorker(worker: RenderWorker): void {
  if (renderWorker === worker) {
    renderWorker = undefined;
  }
  const queued = [...worker.jobs.values()].filter(job => !job.cancelled);
  worker.jobs.clear();
  void worker.thread.terminate();
  for (const job of queued) {
    submitRenderJob(job);
  }
}

/**
 * The worker died: the next call spawns a fresh one. Its jobs move to the
 * main thread only if it never started. After a crash they fail instead,
 * because the PDF that killed the worker could kill the whole process.
 */
function retireRenderWorker(worker: RenderWorker, error: Error): void {
  if (renderWorker === worker) {
    renderWorker = undefined;
  }
  const hasStarted = Atomics.load(worker.started, 0) === 1;
  for (const id of [...worker.jobs.keys()]) {
    const job = takeRenderJob(worker, id);
    if (job === undefined || job.cancelled) {
      continue;
    }
    if (hasStarted) {
      job.reject(error);
    } else {
      renderOnMainThread(job, error.cause ?? error);
    }
  }
}

function renderOnMainThread(job: PendingRenderJob, startError: unknown): void {
  if (!warnedWorkerUnavailable) {
    warnedWorkerUnavailable = true;
    process.emitWarning(
      'runcell could not start its PDF render worker, so readPdfPages ' +
        'renders on the main thread and blocks it meanwhile. If you bundle ' +
        'runcell, ship runcell/dist/pdf-pages.worker.js next to the bundle. ' +
        `Cause: ${errorMessage(startError)}`,
      { code: 'RUNCELL_PDF_WORKER_UNAVAILABLE' },
    );
  }
  renderPdfPages(
    {
      bytes: new Uint8Array(job.bytes),
      pages: job.pages,
      defaultPageCount: DEFAULT_PAGES_PER_CALL,
    },
    () => job.signal?.aborted === true,
  ).then(
    // `undefined` means aborted, which has already rejected the job.
    result => {
      if (result !== undefined) {
        job.resolve(result);
      }
    },
    (error: unknown) => {
      job.reject(toError(error));
    },
  );
}

function renderPages(
  bytes: Uint8Array,
  pages: readonly number[] | undefined,
  signal?: AbortSignal,
): Promise<PdfPageRenderResult> {
  return new Promise<PdfPageRenderResult>((resolve, reject) => {
    if (pages !== undefined && pages.length > MAX_PAGES_PER_CALL) {
      throw new Error(`Request at most ${MAX_PAGES_PER_CALL} pages per call.`);
    }
    signal?.throwIfAborted();

    const onAbort = () => {
      job.cancelled = true;
      if (job.worker?.jobs.has(job.id) === true) {
        const cancel: PdfWorkerRequest = { type: 'cancel', id: job.id };
        job.worker.thread.postMessage(cancel);
        onRenderJobsChanged(job.worker);
      }
      reject(toError(signal?.reason));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const job: PendingRenderJob = {
      id: nextRenderJobId++,
      bytes,
      pages,
      signal,
      worker: undefined,
      cancelled: false,
      resolve: result => {
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      },
      reject: error => {
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    };
    submitRenderJob(job);
  });
}

/** Post a job to the render worker, spawning the worker if there is none. */
function submitRenderJob(job: PendingRenderJob): void {
  let worker: RenderWorker;
  try {
    worker = renderWorker ??= spawnRenderWorker();
  } catch (error) {
    job.worker = undefined;
    renderOnMainThread(job, error);
    return;
  }
  job.worker = worker;
  worker.jobs.set(job.id, job);
  worker.thread.ref();

  // The worker takes ownership of the bytes; keep the seeded file intact.
  // (Buffer#slice shares memory, so copy through the Uint8Array constructor.)
  const copy = new Uint8Array(job.bytes);
  const request: PdfRenderJob = {
    type: 'render',
    id: job.id,
    bytes: copy,
    pages: job.pages,
    defaultPageCount: DEFAULT_PAGES_PER_CALL,
  };
  worker.thread.postMessage(request, [copy.buffer]);
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

let rendererPromise: Promise<PdfPageRenderer | undefined> | undefined;

/**
 * Load the optional PDF page renderer. Requires the optional peers
 * `pdfjs-dist` and `@napi-rs/canvas`; resolves to `undefined` when either is
 * not installed. The result is cached for the process. The peers themselves
 * are loaded on the first render, normally inside the render worker.
 */
export function loadPdfPageRenderer(): Promise<PdfPageRenderer | undefined> {
  rendererPromise ??= Promise.resolve(
    optionalPdfPeersInstalled() ? { render: renderPages } : undefined,
  );
  return rendererPromise;
}

function optionalPdfPeersInstalled(): boolean {
  try {
    const require = createRequire(import.meta.url);
    require.resolve('pdfjs-dist/package.json');
    require.resolve('@napi-rs/canvas/package.json');
    return true;
  } catch {
    return false;
  }
}

/** Test hook: reset the cached renderer probe and stop the render worker. */
export function resetPdfPageRendererForTests(): void {
  rendererPromise = undefined;
  const worker = renderWorker;
  renderWorker = undefined;
  void worker?.thread.terminate();
}

/** Test hook: the render worker's thread id (undefined until first render). */
export function pdfRenderWorkerThreadIdForTests(): number | undefined {
  return renderWorker?.thread.threadId;
}

/**
 * Build the built-in `readPdfPages` tool over the run's seeded PDF files.
 * Registered by the runtime only when at least one PDF is seeded and the
 * optional renderer is available.
 */
export function createReadPdfPagesTool(
  pdfFiles: ReadonlyMap<string, Uint8Array>,
  renderer: PdfPageRenderer,
): ToolDefinition {
  const available = [...pdfFiles.keys()].join(', ');
  return {
    description:
      'Render pages of a seeded PDF file as images you can view. ' +
      `Available PDF files: ${available}. Give 1-based page numbers ` +
      `(at most ${MAX_PAGES_PER_CALL} per call); without "pages" the first ` +
      `${DEFAULT_PAGES_PER_CALL} pages are rendered.`,
    schema: z.object({
      path: z.string(),
      pages: z.array(z.number()).optional(),
    }),
    async execute(rawInput) {
      // The harness validated the call against the zod schema above.
      const input = rawInput as { path: string; pages?: number[] };
      const bytes = pdfFiles.get(input.path);
      if (bytes === undefined) {
        throw new Error(
          `No seeded PDF at "${input.path}". Available: ${available}.`,
        );
      }
      const { pageCount, rendered } = await renderer.render(
        bytes,
        input.pages,
        // Cancelling the run drops the render instead of finishing it.
        currentRunContext()?.signal,
      );
      return toolContent([
        {
          type: 'text',
          text:
            `${input.path}: rendered page(s) ` +
            `${rendered.map(entry => entry.page).join(', ')} of ${pageCount}.`,
        },
        ...rendered.map(entry => ({
          type: 'image' as const,
          data: entry.png,
          mediaType: 'image/png',
        })),
      ]);
    },
  };
}

/** Whether a normalized file looks like a PDF. */
export function isPdfFile(file: { path: string; mediaType?: string }): boolean {
  return (
    file.mediaType?.toLowerCase() === 'application/pdf' ||
    file.path.toLowerCase().endsWith('.pdf')
  );
}
