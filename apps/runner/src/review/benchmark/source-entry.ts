/**
 * The only module the runner reaches the review benchmark through: benchmark-only code, loaded on demand from a source
 * checkout (load.ts). The release build replaces this module with a stub (tsup.config.ts, reviewBenchmarkSourceOnly).
 */
export { askYes, reviewBenchmarkCompare, reviewBenchmarkRun } from './cli.ts';
export { realBenchmarkRuntime } from './runtime.ts';
