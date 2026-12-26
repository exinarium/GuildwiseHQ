/**
 * The seeded-defect review set (benchmarks/review-defects). Everything about the set (schema, checksum, checkout
 * building, matching rules) is imported from the set's own package, never copied: it is the single source of truth.
 * The package is a private workspace folder that exports TypeScript source, so it is imported by path. The runner reaches
 * it only from a source checkout, through source-entry.ts (loaded on demand by load.ts); the release build stubs that
 * entry out, so the shipped runner neither contains nor resolves anything under benchmarks/.
 *
 * Import the needed modules one by one, never the package index: the index also re-exports the set's validator, which
 * loads the TypeScript compiler. Bundled into the runner, that CommonJS code breaks the ESM runner at start-up.
 */
export { computeChecksum } from '../../../../../benchmarks/review-defects/src/checksum.ts';
export { type CaseIntent, intentOf } from '../../../../../benchmarks/review-defects/src/intent.ts';
export {
  addedInOf,
  type BenchmarkCase,
  CATEGORY_KIND,
  type CleanCase,
  isSeeded,
  loadManifest,
  type Manifest,
  SEEDED_CATEGORIES,
  SET_1_0_CATEGORIES,
  SET_VERSION_1_0,
  SET_VERSION_1_1,
  type SeededCase,
} from '../../../../../benchmarks/review-defects/src/manifest.ts';
export {
  classifyFinding,
  type FindingClass,
  kindOf,
  scoreCase,
} from '../../../../../benchmarks/review-defects/src/match.ts';
export {
  git as setGit,
  materialiseCase,
} from '../../../../../benchmarks/review-defects/src/materialise.ts';
