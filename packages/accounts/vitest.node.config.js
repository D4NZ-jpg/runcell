import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@runcell/accounts/react': fileURLToPath(
        new URL('./src/react.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    // The first test of a file also starts PGlite, which is slow on a busy machine.
    testTimeout: 20_000,
  },
});
