import { defineConfig } from 'vitest/config';

/** Unit tests run from the package root (vite.config.ts points at the renderer folder). */
export default defineConfig({
  root: import.meta.dirname,
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
