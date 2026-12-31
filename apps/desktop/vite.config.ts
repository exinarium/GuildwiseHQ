import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** Geist, the web app's font: the same package and version, resolved from the web app so both always match. */
const geist = dirname(
  createRequire(join(import.meta.dirname, '../web/package.json')).resolve(
    '@fontsource-variable/geist/package.json',
  ),
);

/** The renderer (React) of the desktop app, loaded from disk by the main process. */
export default defineConfig({
  root: join(import.meta.dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  resolve: { alias: { '@fontsource-variable/geist': geist } },
  build: {
    outDir: join(import.meta.dirname, 'dist/renderer'),
    emptyOutDir: true,
    // the window's CSP blocks data: URLs, so every font and image is emitted as a file (never inlined)
    assetsInlineLimit: 0,
  },
});
