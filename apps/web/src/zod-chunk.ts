import { fileURLToPath } from 'node:url';

const slashes = (path: string) => path.replaceAll('\\', '/');
const zodConfig = slashes(fileURLToPath(new URL('./zod-config.ts', import.meta.url)));
const zodPackage = /\/node_modules\/zod\//;

/**
 * zod and the jitless config (zod-config.ts) are bundled into one chunk, so the config runs as soon as zod is loaded. Import
 * order in main.tsx alone is not enough: zod and the shared schemas land in a chunk that both entries import, and that chunk
 * runs before the body of main.tsx, so a schema would probe for eval before jitless is set.
 */
export const inZodChunk = (id: string): boolean => {
  const path = slashes(id.split('?')[0] ?? '');
  return path === zodConfig || zodPackage.test(path);
};

/** The build's code-splitting group for zod (build.rolldownOptions.output.codeSplitting.groups). */
export const zodChunkGroup = { name: 'zod', test: inZodChunk, priority: 100 };
