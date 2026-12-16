import { defineConfig } from 'tsup';

/** Main and preload bundles (CommonJS: Electron loads the sandboxed preload as a script). */
export default defineConfig({
  entry: { 'main/index': 'src/main/index.ts', 'preload/index': 'src/preload/index.ts' },
  format: ['cjs'],
  outDir: 'dist',
  target: 'node22',
  platform: 'node',
  outExtension: () => ({ js: '.cjs' }),
  external: ['electron'],
  noExternal: ['@aom/shared', 'zod'],
  clean: false,
});
