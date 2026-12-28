/**
 * PDF page rendering for the built-in `readPdfPages` tool. It normally runs
 * inside pdf-pages.worker.ts; pdf-pages.ts calls it on the main thread only
 * when that worker cannot start. The optional peers `pdfjs-dist` and
 * `@napi-rs/canvas` are imported on first use; when they fail to load the
 * render fails with a clear error.
 *
 * Keep this module free of relative value imports: under vitest the worker
 * loads it straight from the TypeScript source by Node's type stripping.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

/** Long-edge target in pixels; keeps each image far under the image limit. */
const RENDER_TARGET_PIXELS = 1600;
/** A parsed document is kept for repeat calls on the same bytes this long. */
const DOCUMENT_CACHE_MS = 30_000;

export interface PdfRenderRequest {
  /** pdfjs takes ownership of this buffer; pass a private copy. */
  bytes: Uint8Array;
  /** 1-based page numbers; `undefined` renders the first `defaultPageCount`. */
  pages: readonly number[] | undefined;
  defaultPageCount: number;
}

export interface PdfRenderedPage {
  page: number;
  /** Owns an exact-size buffer, so it can be transferred between threads. */
  png: Uint8Array<ArrayBuffer>;
}

export interface PdfPageRenderResult {
  pageCount: number;
  rendered: PdfRenderedPage[];
}

interface PdfDocument {
  numPages: number;
  getPage(page: number): Promise<{
    getViewport(options: { scale: number }): {
      width: number;
      height: number;
    };
    render(options: { canvasContext: unknown; viewport: unknown }): {
      promise: Promise<void>;
    };
  }>;
  canvasFactory: {
    create(
      width: number,
      height: number,
    ): {
      canvas: { toBuffer(format: 'image/png'): Buffer };
      context: unknown;
    };
  };
}

interface PdfJsModule {
  getDocument(options: {
    data: Uint8Array;
    isEvalSupported: boolean;
    standardFontDataUrl: string;
    cMapUrl: string;
    wasmUrl: string;
  }): {
    promise: Promise<PdfDocument>;
    destroy(): Promise<void>;
  };
}

/** pdfjs, and where it finds the files that some PDFs need. */
interface LoadedPdfJs {
  pdfjs: PdfJsModule;
  assets: { standardFontDataUrl: string; cMapUrl: string; wasmUrl: string };
}

let pdfjsPromise: Promise<LoadedPdfJs> | undefined;

function loadPdfJs(): Promise<LoadedPdfJs> {
  pdfjsPromise ??= (async () => {
    try {
      // pdfjs renders through @napi-rs/canvas internally in Node; importing
      // it here surfaces a missing native binding as the same clear error.
      await import('@napi-rs/canvas');
      const pdfjs =
        (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsModule;
      const require = createRequire(import.meta.url);
      const directory = path.dirname(
        require.resolve('pdfjs-dist/package.json'),
      );
      const root =
        path.sep === '\\' ? directory.replaceAll('\\', '/') : directory;
      return {
        pdfjs,
        assets: {
          standardFontDataUrl: `${root}/standard_fonts/`,
          cMapUrl: `${root}/cmaps/`,
          wasmUrl: `${root}/wasm/`,
        },
      };
    } catch (error) {
      throw new Error(
        'readPdfPages needs the optional peers "pdfjs-dist" and ' +
          `"@napi-rs/canvas": ${errorMessage(error)}`,
        { cause: error },
      );
    }
  })();
  return pdfjsPromise;
}

interface CachedDocument {
  key: string;
  document: PdfDocument;
  destroy(): Promise<void>;
  /** Armed between jobs only, so a document is never destroyed mid-render. */
  evict: NodeJS.Timeout | undefined;
}

let cachedDocument: CachedDocument | undefined;

/**
 * Parse the PDF, or reuse the last parsed document when the same bytes come
 * back (a model typically pages through one PDF in several calls). At most
 * one document is retained, and only briefly.
 */
async function openDocument(bytes: Uint8Array): Promise<PdfDocument> {
  const key = createHash('sha256').update(bytes).digest('hex');
  if (cachedDocument?.key === key) {
    clearTimeout(cachedDocument.evict);
    return cachedDocument.document;
  }
  await evictCachedDocument();
  const { pdfjs, assets } = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: bytes,
    isEvalSupported: false,
    ...assets,
  });
  let document: PdfDocument;
  try {
    document = await loadingTask.promise;
  } catch (error) {
    await loadingTask.destroy().catch(() => undefined);
    throw error;
  }
  cachedDocument = {
    key,
    document,
    destroy: () => loadingTask.destroy(),
    evict: undefined,
  };
  return document;
}

/** After a job: keep its document briefly in case the same PDF comes back. */
function scheduleDocumentEviction(): void {
  if (cachedDocument === undefined) {
    return;
  }
  clearTimeout(cachedDocument.evict);
  cachedDocument.evict = setTimeout(() => {
    void evictCachedDocument();
  }, DOCUMENT_CACHE_MS).unref();
}

async function evictCachedDocument(): Promise<void> {
  const cached = cachedDocument;
  if (cached === undefined) {
    return;
  }
  cachedDocument = undefined;
  clearTimeout(cached.evict);
  await cached.destroy().catch(() => undefined);
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Render the requested pages to PNG. Calls run one at a time in arrival
 * order, so the cached document is never evicted mid-render. Resolves to
 * `undefined` when `isCancelled` turns true before the last page is done.
 */
export function renderPdfPages(
  request: PdfRenderRequest,
  isCancelled: () => boolean,
): Promise<PdfPageRenderResult | undefined> {
  const result = queue.then(async () => {
    if (isCancelled()) {
      return undefined;
    }
    try {
      return await render(request, isCancelled);
    } finally {
      scheduleDocumentEviction();
    }
  });
  queue = result.catch(() => undefined);
  return result;
}

async function render(
  request: PdfRenderRequest,
  isCancelled: () => boolean,
): Promise<PdfPageRenderResult | undefined> {
  const document = await openDocument(request.bytes);
  const pageCount = document.numPages;
  const requested =
    request.pages ??
    Array.from(
      { length: Math.min(pageCount, request.defaultPageCount) },
      (_, index) => index + 1,
    );
  const invalid = requested.find(
    page => !Number.isSafeInteger(page) || page < 1 || page > pageCount,
  );
  if (invalid !== undefined) {
    throw new Error(
      `Page ${invalid} does not exist; the document has ${pageCount} page(s).`,
    );
  }

  const rendered: PdfRenderedPage[] = [];
  for (const pageNumber of requested) {
    if (isCancelled()) {
      return undefined;
    }
    const page = await document.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(
      3,
      RENDER_TARGET_PIXELS / Math.max(base.width, base.height),
    );
    const viewport = page.getViewport({ scale });
    const { canvas, context } = document.canvasFactory.create(
      viewport.width,
      viewport.height,
    );
    await page.render({ canvasContext: context, viewport }).promise;
    // Copy out of the canvas buffer so the image owns an exact-size
    // ArrayBuffer that can be transferred back to the main thread.
    rendered.push({
      page: pageNumber,
      png: new Uint8Array(canvas.toBuffer('image/png')),
    });
  }
  return { pageCount, rendered };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
