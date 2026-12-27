import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadPdfPageRenderer,
  resetPdfPageRendererForTests,
} from './pdf-pages.js';

const { getDocument, platform } = vi.hoisted(() => ({
  getDocument: vi.fn(),
  platform: { windows: false },
}));

vi.mock('@napi-rs/canvas', () => ({}));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ getDocument }));
vi.mock('node:module', () => ({
  createRequire: () => ({
    resolve: () =>
      platform.windows
        ? 'C:\\app\\node_modules\\pdfjs-dist\\package.json'
        : '/app/node_modules/pdfjs-dist/package.json',
  }),
}));
vi.mock('node:path', async importOriginal => {
  const path = await importOriginal<typeof import('node:path')>();
  return {
    default: {
      dirname: (file: string) =>
        (platform.windows ? path.win32 : path.posix).dirname(file),
    },
  };
});

beforeEach(() => {
  resetPdfPageRendererForTests();
  getDocument.mockReset();
  getDocument.mockReturnValue({
    promise: Promise.resolve({ numPages: 0 }),
    destroy: () => Promise.resolve(),
  });
});

describe('loadPdfPageRenderer assets', () => {
  it.each([false, true])(
    'passes slash-terminated asset paths with Windows paths: %s',
    async windows => {
      platform.windows = windows;
      const renderer = await loadPdfPageRenderer();
      if (renderer === undefined) {
        throw new Error('the PDF renderer did not load');
      }
      await renderer.render(new Uint8Array(), undefined);
      const root = windows
        ? 'C:/app/node_modules/pdfjs-dist'
        : '/app/node_modules/pdfjs-dist';
      expect(getDocument).toHaveBeenCalledWith({
        data: new Uint8Array(),
        isEvalSupported: false,
        standardFontDataUrl: `${root}/standard_fonts/`,
        cMapUrl: `${root}/cmaps/`,
        wasmUrl: `${root}/wasm/`,
      });
    },
  );
});
