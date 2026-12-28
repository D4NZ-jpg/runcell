import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      pi: 'src/pi.ts',
      concurrency: 'src/concurrency-kit.ts',
    },
    format: ['esm'],
    target: 'es2022',
    // Inline declarations from the private workspace package so the published
    // .d.ts never references the unpublished `@local/harness-pi-raw` specifier.
    dts: {
      resolve: ['@local/harness-pi-raw'],
    },
  },
  {
    // Loaded by pdf-pages.ts as a worker_threads Worker; not a public entry.
    // Built on its own so it is one self-contained file: a consumer that
    // bundles runcell can ship just this file next to the bundle.
    entry: { 'pdf-pages.worker': 'src/pdf-pages.worker.ts' },
    format: ['esm'],
    target: 'es2022',
    sourcemap: false,
    clean: false,
  },
]);
