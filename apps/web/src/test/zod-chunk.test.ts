// @vitest-environment node
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { build, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';
import { inZodChunk, zodChunkGroup } from '../zod-chunk.ts';

const webRoot = join(__dirname, '..', '..');
const zodConfig = join(webRoot, 'src', 'zod-config.ts');
const zodEntry = createRequire(join(webRoot, 'package.json')).resolve('zod');
const sharedZodEntry = createRequire(join(webRoot, '..', '..', 'packages', 'shared', 'package.json')).resolve(
  'zod',
);

describe('the zod chunk', () => {
  it('holds the jitless config and every zod module, from the web app and from the shared package', () => {
    expect(inZodChunk(zodConfig)).toBe(true);
    expect(inZodChunk(zodEntry)).toBe(true);
    expect(inZodChunk(sharedZodEntry)).toBe(true);
    expect(inZodChunk(join(zodEntry, '..', 'v4', 'core', 'util.js'))).toBe(true);
    expect(inZodChunk(`${zodConfig}?used`)).toBe(true);
  });

  it('holds nothing else', () => {
    expect(inZodChunk(join(webRoot, 'src', 'main.tsx'))).toBe(false);
    expect(inZodChunk(join(webRoot, 'src', 'lib', 'zod-config.ts'))).toBe(false);
    expect(inZodChunk(join(webRoot, '..', 'desktop', 'src', 'renderer', 'zod-config.ts'))).toBe(false);
    expect(inZodChunk('/repo/node_modules/zod-validation-error/index.js')).toBe(false);
    expect(inZodChunk('/repo/node_modules/react/index.js')).toBe(false);
  });

  it('is a code-splitting group of the production build', async () => {
    const { default: config } = await import('../../vite.config.ts');
    const resolved =
      typeof config === 'function' ? await config({ command: 'build', mode: 'production' }) : config;
    const output = resolved.build?.rolldownOptions?.output;
    const groups =
      !Array.isArray(output) && typeof output?.codeSplitting === 'object' ? output.codeSplitting.groups : [];
    expect(groups).toContain(zodChunkGroup);
  });

  // The CSP (no 'unsafe-eval') refuses zod's Function("") probe. zod sets that probe off only when jitless is set before the
  // first schema, so the chunk that holds zod must set jitless itself and import no other chunk that could build a schema first.
  it('in the production build, the chunk with zod sets jitless and imports no other chunk', async () => {
    const result = await build({
      root: webRoot,
      configFile: join(webRoot, 'vite.config.ts'),
      mode: 'production',
      logLevel: 'silent',
      build: { write: false, minify: false, reportCompressedSize: false },
    });
    const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
    const chunks = outputs
      .flatMap((o) => o.output)
      .filter((c): c is Rolldown.OutputChunk => c.type === 'chunk');
    const withZod = chunks.filter((c) =>
      c.moduleIds.some((id) => /\/node_modules\/zod\/v4\/core\/util\.js$/.test(id)),
    );
    expect(withZod.map((c) => c.name)).toEqual(['zod']);
    const [zod] = withZod;
    expect(zod?.moduleIds.map((id) => id.split('?')[0])).toContain(zodConfig);
    expect(zod?.imports).toEqual([]);
    expect(zod?.code).toMatch(/jitless:\s*true/);
  }, 180_000);
});
