import type * as Benchmark from './source-entry.ts';

export const BENCHMARK_SOURCE_ONLY =
  'review-benchmark is only available from a source checkout of GuildwiseHQ, not from a runner release. ' +
  'From the repository: pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark ... (benchmarks/review-defects/README.md)';

/** The benchmark commands, or a clear error in the release build, where source-entry.ts is a stub ({ sourceOnly: true }). */
export async function loadReviewBenchmark(): Promise<typeof Benchmark> {
  const m: typeof Benchmark | { sourceOnly: true } = await import('./source-entry.ts');
  if ('sourceOnly' in m) throw new Error(BENCHMARK_SOURCE_ONLY);
  return m;
}
