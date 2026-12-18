/**
 * The seeded-defect review set (benchmarks/review-defects). Everything about the set (schema, checksum, checkout
 * building, matching rules) is imported from the set's own package, never copied: it is the single source of truth.
 * The package is a private workspace folder that exports TypeScript source, so it is imported by path and bundled.
 */
export {
  type BenchmarkCase,
  type CleanCase,
  classifyFinding,
  computeChecksum,
  type FindingClass,
  git as setGit,
  isSeeded,
  loadManifest,
  type Manifest,
  materialiseCase,
  SEEDED_CATEGORIES,
  type SeededCase,
  scoreCase,
} from '../../../../../benchmarks/review-defects/src/index.ts';
