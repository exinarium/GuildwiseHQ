import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** The renderer (React) of the desktop app, loaded from disk by the main process. */
export default defineConfig({
  root: join(import.meta.dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  build: {
    outDir: join(import.meta.dirname, 'dist/renderer'),
    emptyOutDir: true,
    // the window's CSP blocks data: URLs, so every font and image is emitted as a file (never inlined)
    assetsInlineLimit: 0,
  },
});
