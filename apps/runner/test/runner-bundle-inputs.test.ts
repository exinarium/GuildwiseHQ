import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Options } from 'tsup';
import { afterAll, describe, expect, it } from 'vitest';
import { BENCHMARK_SOURCE_ONLY, loadReviewBenchmark } from '../src/review/benchmark/load.ts';
import config, { reviewBenchmarkSourceOnly } from '../tsup.config.ts';

/*
 * The Guildwise Cloud workspace installs only apps/* and packages/* of this repository. The runner release is built
 * there, so the bundle may read nothing else: a module under benchmarks/ (or any other folder) cannot resolve its own
 * packages and breaks the release build. This bundles the real release config in memory and checks every input.
 */
const RUNNER = resolve(import.meta.dirname, '..');
const ALLOWED = ['src/', '../../apps/', '../../packages/', 'review-benchmark-source-only:'];

type EsbuildPlugin = NonNullable<Options['esbuildPlugins']>[number];
interface Metafile {
  inputs: Record<string, unknown>;
}
interface Esbuild {
  build(options: Record<string, unknown>): Promise<{
    metafile: Metafile;
    outputFiles: { path: string; text: string }[];
  }>;
}

// The esbuild tsup itself uses, so the check runs the same bundler as the release.
const req = createRequire(import.meta.url);
const esbuild = createRequire(req.resolve('tsup'))('esbuild') as Esbuild;

/** Every bare import stays external, except @aom/shared, which the release bundles (its own graph is checked too). */
const externalPackagesExcept = (bundled: string): EsbuildPlugin => ({
  name: 'external-packages-except',
  setup(build) {
    build.onResolve({ filter: /^[^./]/ }, (args) =>
      args.path === bundled || args.path.startsWith(`${bundled}/`)
        ? undefined
        : { path: args.path, external: true },
    );
  },
});

const configs = (Array.isArray(config) ? config : [config]) as Options[];

function bundle(entryPoints: Options['entry'], plugins: EsbuildPlugin[], define?: Record<string, string>) {
  return esbuild.build({
    absWorkingDir: RUNNER,
    entryPoints,
    bundle: true,
    write: false,
    metafile: true,
    outdir: 'out',
    outExtension: { '.js': '.mjs' },
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'silent',
    define,
    plugins: [...plugins, externalPackagesExcept('@aom/shared')],
  });
}

const outside = (inputs: Record<string, unknown>) =>
  Object.keys(inputs).filter((f) => !ALLOWED.some((prefix) => f.startsWith(prefix)));

const tmpRoot = mkdtempSync(join(tmpdir(), 'runner-bundle-inputs-'));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

describe('runner release bundle inputs', () => {
  it('the release config has the runner and aom builds, each with the benchmark stub', () => {
    expect(configs.length).toBeGreaterThanOrEqual(2);
    for (const c of configs) expect(c.esbuildPlugins).toContain(reviewBenchmarkSourceOnly);
  });

  it.each(configs.map((c, i) => [JSON.stringify(c.entry), i] as const))(
    'build %s reads only apps/ and packages/',
    async (_name, i) => {
      const c = configs[i] as Options;
      const { metafile } = await bundle(c.entry, c.esbuildPlugins ?? [], c.define);
      const bad = outside(metafile.inputs);
      expect(
        bad,
        `the Guildwise Cloud workspace installs only apps/* and packages/*; the runner release cannot read ${bad.join(', ')}`,
      ).toEqual([]);
      expect(Object.keys(metafile.inputs).some((f) => f.startsWith('review-benchmark-source-only:'))).toBe(
        i === 0,
      );
    },
  );

  it('without the stub the runner reaches benchmarks/ (the check can see the problem)', async () => {
    const { metafile } = await bundle(['src/cli.ts'], []);
    expect(Object.keys(metafile.inputs).some((f) => f.startsWith('../../benchmarks/'))).toBe(true);
  });

  it('the bundled loader refuses with the source-only message', async () => {
    const { outputFiles } = await bundle(['src/review/benchmark/load.ts'], [reviewBenchmarkSourceOnly]);
    expect(outputFiles).toHaveLength(1);
    const file = join(tmpRoot, 'load.mjs');
    writeFileSync(file, (outputFiles[0] as { text: string }).text);
    const m = (await import(pathToFileURL(file).href)) as typeof import('../src/review/benchmark/load.ts');
    await expect(m.loadReviewBenchmark()).rejects.toThrow(BENCHMARK_SOURCE_ONLY);
  });

  it('from source the loader gives the benchmark commands', async () => {
    const b = await loadReviewBenchmark();
    for (const fn of [b.reviewBenchmarkRun, b.reviewBenchmarkCompare, b.askYes, b.realBenchmarkRuntime])
      expect(typeof fn).toBe('function');
  });
});
