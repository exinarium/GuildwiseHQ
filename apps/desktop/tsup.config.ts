import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';
import { buildDefines } from './src/core/build-config.ts';
import { windowColourDefines } from './src/core/window-colours.ts';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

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
  // The version and the update key are compiled in; a test build may name its own key (never a secret: a public key).
  define: {
    __GUILDWISE_DESKTOP_VERSION__: JSON.stringify(pkg.version),
    __GUILDWISE_DESKTOP_RELEASE_PUBKEY__: JSON.stringify(process.env.GUILDWISE_DESKTOP_RELEASE_PUBKEY ?? ''),
    // the server the app pairs with and checks for updates: an app opened from the menu has no environment
    ...buildDefines(process.env),
    // the window's background before first paint: the page colour of the shared tokens, light and dark
    ...windowColourDefines(readFileSync(new URL('../web/src/tokens.css', import.meta.url), 'utf8')),
  },
});
