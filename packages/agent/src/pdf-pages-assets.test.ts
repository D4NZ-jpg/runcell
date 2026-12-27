import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadPdfPageRenderer,
  resetPdfPageRendererForTests,
} from './pdf-pages.js';

const { getDocument, platform } = vi.hoisted(() => ({
  getDocument: vi.fn(),
  platform: { windows: false, packagePath: '' },
}));

vi.mock('@napi-rs/canvas', () => ({}));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ getDocument }));
vi.mock('node:module', () => ({
  createRequire: () => ({
    resolve: () => platform.packagePath,
  }),
}));
vi.mock('node:path', async importOriginal => {
  const path = await importOriginal<typeof import('node:path')>();
  return {
    default: {
      get sep() {
        return platform.windows ? path.win32.sep : path.posix.sep;
      },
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
  it.each([
    {
      windows: false,
      packagePath: '/app/node_modules/pdfjs-dist/package.json',
      root: '/app/node_modules/pdfjs-dist',
    },
    {
      windows: true,
      packagePath: 'C:\\app\\node_modules\\pdfjs-dist\\package.json',
      root: 'C:/app/node_modules/pdfjs-dist',
    },
    {
      windows: false,
      packagePath:
        '/srv/customer\\archive/app/node_modules/pdfjs-dist/package.json',
      root: '/srv/customer\\archive/app/node_modules/pdfjs-dist',
    },
  ])(
    'passes slash-terminated asset paths for $packagePath',
    async ({ windows, packagePath, root }) => {
      platform.windows = windows;
      platform.packagePath = packagePath;
      const renderer = await loadPdfPageRenderer();
      if (renderer === undefined) {
        throw new Error('the PDF renderer did not load');
      }
      await renderer.render(new Uint8Array(), undefined);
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
