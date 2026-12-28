/**
 * Worker-thread half of the built-in `readPdfPages` tool. pdf-pages.ts spawns
 * one of these per process and posts render jobs to it, so parsing the PDF,
 * rasterizing pages, and encoding the images never block the main thread
 * (one 8-page call used to stall every run and stream for seconds).
 */
import { type MessagePort, parentPort, workerData } from 'node:worker_threads';
// The .ts extension lets Node load this source file directly under vitest.
import {
  errorMessage,
  type PdfPageRenderResult,
  type PdfRenderRequest,
  renderPdfPages,
} from './pdf-render.ts';

export interface PdfWorkerData {
  /**
   * Shared flag, set to 1 once the worker can take jobs. Shared memory rather
   * than a message: a crash can overtake a message still in the port, and the
   * main thread must never mistake a crash for a failed start.
   */
  started: Int32Array<SharedArrayBuffer>;
}

export interface PdfRenderJob extends PdfRenderRequest {
  type: 'render';
  id: number;
}

/** Drops a queued job, or stops a running one at its next page boundary. */
export interface PdfCancelJob {
  type: 'cancel';
  id: number;
}

export type PdfWorkerRequest = PdfRenderJob | PdfCancelJob;

export type PdfWorkerResponse =
  | ({ id: number; ok: true } & PdfPageRenderResult)
  | { id: number; ok: false; error: string };

const port = requireParentPort();

function requireParentPort(): MessagePort {
  if (parentPort === null) {
    throw new Error('pdf-pages.worker must run inside a worker thread.');
  }
  return parentPort;
}

/** Ids of jobs received and not yet settled, and the subset cancelled. */
const active = new Set<number>();
const cancelled = new Set<number>();

async function runJob(job: PdfRenderJob): Promise<void> {
  const isCancelled = () => cancelled.has(job.id);
  try {
    const result = await renderPdfPages(job, isCancelled);
    if (result === undefined || isCancelled()) {
      // Answer cancelled jobs too: the main thread replaces a worker that
      // does not let go of one.
      throw new Error('The render was cancelled.');
    }
    const response: PdfWorkerResponse = { id: job.id, ok: true, ...result };
    port.postMessage(
      response,
      result.rendered.map(entry => entry.png.buffer),
    );
  } catch (error) {
    const response: PdfWorkerResponse = {
      id: job.id,
      ok: false,
      error: errorMessage(error),
    };
    port.postMessage(response);
  } finally {
    active.delete(job.id);
    cancelled.delete(job.id);
  }
}

port.on('message', (request: PdfWorkerRequest) => {
  if (request.type === 'cancel') {
    if (active.has(request.id)) {
      cancelled.add(request.id);
    }
    return;
  }
  active.add(request.id);
  void runJob(request);
});

Atomics.store((workerData as PdfWorkerData).started, 0, 1);
