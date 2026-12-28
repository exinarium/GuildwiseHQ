import { z } from 'zod';
import {
  type CiSourceEvidence,
  CiSourceEvidenceSchema,
  FULL_COMMIT_SHA,
} from '../testing/test-file-results.ts';

/**
 * Compares a regression's failing tests with CI on the exact same commit. Pure and deterministic: the same failures,
 * the same evidence and the same commit always give the same answer. When in doubt a failure is filed: only a CI log
 * that shows the same test file passing, with nothing skipped, makes a failure "sandbox only".
 */

export const CI_CASES = ['ci_failed', 'ci_not_run', 'no_ci_result'] as const;
export type CiCase = (typeof CI_CASES)[number];
export const CI_CASE_TEXT: Record<CiCase, string> = {
  ci_failed: 'CI also failed',
  ci_not_run: 'CI does not run this test',
  no_ci_result: 'no CI result for this commit',
};

export const RegressionFailureSchema = z.object({
  /** The bug's failureKey. */
  key: z.string().max(300),
  kind: z.enum(['unit', 'e2e', 'other']),
  suite: z.string().max(120),
  /** Repository-relative test file; null when the failure names none. */
  file: z.string().max(300).nullable(),
  title: z.string().max(300).optional(),
  message: z.string().max(2000),
});
export type RegressionFailure = z.infer<typeof RegressionFailureSchema>;

export const CiEvidenceSchema = z.object({
  repoId: z.string(),
  commit: z.string(),
  sources: z.array(CiSourceEvidenceSchema).max(2),
});
export type CiEvidence = z.infer<typeof CiEvidenceSchema>;

export type CiComparison =
  | { kind: 'sandbox_only'; failure: RegressionFailure; job: string; url: string }
  | { kind: 'file'; failure: RegressionFailure; ciCase: CiCase; detail: string; url?: string };

const fileCmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const SOURCE_ORDER = { guildwise: 0, hosted: 1 } as const;

/** Why no source gave a result, in words. */
function noResultDetail(sources: readonly CiSourceEvidence[]): string {
  const parts = [...sources]
    .sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source])
    .map((s) => s.detail?.trim())
    .filter((d): d is string => !!d);
  return parts.length ? parts.join('; ') : 'CI has no result for this commit';
}

/** Classifies every failure; the output is sorted by failure key. */
export function classifyFailures(
  failures: readonly RegressionFailure[],
  evidence: CiEvidence | null,
  commit: string | null,
): CiComparison[] {
  const sorted = [...failures].sort((a, b) => fileCmp(a.key, b.key));
  const file = (failure: RegressionFailure, ciCase: CiCase, detail: string, url?: string): CiComparison => ({
    kind: 'file',
    failure,
    ciCase,
    detail,
    ...(url ? { url } : {}),
  });
  // Exact full sha on both sides: never a prefix, never a nearby commit.
  const want = commit?.toLowerCase() ?? '';
  const have = evidence?.commit.toLowerCase() ?? '';
  const sameFull = FULL_COMMIT_SHA.test(want) && FULL_COMMIT_SHA.test(have) && want === have;
  const withResult = sameFull ? evidence!.sources.filter((s) => s.state === 'result') : [];
  const jobs = withResult
    .flatMap((s) => s.jobs.map((j) => ({ ...j, source: s.source })))
    .sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || fileCmp(a.name, b.name));
  return sorted.map((f): CiComparison => {
    if (!sameFull) return file(f, 'no_ci_result', 'there is no CI evidence for this exact commit');
    if (withResult.length === 0) return file(f, 'no_ci_result', noResultDetail(evidence!.sources));
    if (f.kind !== 'unit' || !f.file)
      return file(
        f,
        'ci_not_run',
        f.kind === 'e2e'
          ? "CI's logs show no per-file results for end-to-end tests"
          : 'the failure names no test file',
      );
    const entries = jobs.flatMap((j) =>
      j.files.filter((x) => x.path === f.file).map((x) => ({ job: j, entry: x })),
    );
    const failed = entries.find((e) => e.entry.status === 'failed' || e.entry.failed > 0);
    if (failed) return file(f, 'ci_failed', `CI job ${failed.job.name} failed it`, failed.job.url);
    if (entries.length > 0) {
      const skippedN = entries.reduce((n, e) => n + e.entry.skipped, 0);
      const allPassed = entries.every((e) => e.entry.status === 'passed' && e.entry.tests > 0);
      if (allPassed && skippedN === 0) {
        const first = entries.find((e) => e.job.status === 'passed') ?? entries[0]!;
        return { kind: 'sandbox_only', failure: f, job: first.job.name, url: first.job.url };
      }
      return file(f, 'ci_not_run', `CI skipped ${skippedN} tests in this file`, entries[0]!.job.url);
    }
    // Job-level results never suppress a card: a passed job may not have run this file.
    const incomplete = jobs.find((j) => !j.filesComplete);
    return file(
      f,
      'ci_not_run',
      incomplete
        ? `CI job ${incomplete.name} did not report per-file results`
        : "CI's logs on this commit do not show this test file",
    );
  });
}

export interface SandboxOnlyItem {
  test: string;
  suite: string;
  message: string;
  job: string;
  url: string;
}

const firstLine = (t: string) =>
  t
    .split(/\r?\n/)
    .find((l) => l.trim())
    ?.trim()
    .slice(0, 200) ?? '';

export function sandboxOnlyItems(compared: readonly CiComparison[]): SandboxOnlyItem[] {
  return compared.flatMap((c) =>
    c.kind === 'sandbox_only'
      ? [
          {
            test: c.failure.file ?? c.failure.title ?? c.failure.key,
            suite: c.failure.suite,
            message: c.failure.message.slice(0, 500),
            job: c.job,
            url: c.url,
          },
        ]
      : [],
  );
}

/** Markdown lines of the "Only on the computer" section, one per failure. */
export function renderSandboxOnlySection(items: readonly SandboxOnlyItem[]): string[] {
  return items.map(
    (i) =>
      `- ${i.test}${i.suite ? ` (${i.suite})` : ''}: ${firstLine(i.message) || 'failed'} (CI passed: ${i.job}${i.url ? `, ${i.url}` : ''})`,
  );
}

export interface CiCounts {
  filed: number;
  sandboxOnly: number;
  alreadyOpen: number;
  overLimit: number;
  mismatch?: number;
}

/** `Filed: N · Only on the computer: M · Not filed for other reasons: K (already open: a, past the limit: b)`. */
export function renderCiCounts(c: CiCounts): string {
  const other = c.alreadyOpen + c.overLimit + (c.mismatch ?? 0);
  return `Filed: ${c.filed} · Only on the computer: ${c.sandboxOnly} · Not filed for other reasons: ${other} (already open: ${c.alreadyOpen}, past the limit: ${c.overLimit})`;
}

/** The line a filed bug card carries: which CI case applied. */
export function ciCaseLine(commit: string | null, c: Extract<CiComparison, { kind: 'file' }>): string {
  return `CI on ${commit ? commit.slice(0, 12) : 'unknown commit'}: ${CI_CASE_TEXT[c.ciCase]}. ${c.detail}${c.url ? ` (${c.url})` : ''}`;
}

const UNIT_KEY = /^unit:([^:]+):(.+)$/;

/** A parsed bug section as a comparable failure. `Test: unit:<suite>:<path>` is a unit failure on that file. */
export function failureFromSection(
  bug: { title: string; test?: string; body: string; failureKey: string },
  opts: { e2eRoot: string },
): RegressionFailure {
  const message = bug.body.slice(0, 2000);
  const base = { key: bug.failureKey, title: bug.title.slice(0, 300), message };
  const test = bug.test?.trim();
  if (!test) return { ...base, kind: 'other', suite: '', file: null };
  const unit = UNIT_KEY.exec(test);
  if (unit) {
    const [, suite, path] = unit;
    if (path === 'error') return { ...base, kind: 'other', suite: suite!, file: null };
    return { ...base, kind: 'unit', suite: suite!, file: path!.replace(/^(?:\.\/)+/, '') };
  }
  const spec = test.split(' > ')[0]!.trim();
  const e2e = opts.e2eRoot.replace(/\/+$/, '');
  return {
    ...base,
    kind: 'e2e',
    suite: '',
    file: spec ? (e2e && !spec.startsWith(`${e2e}/`) ? `${e2e}/${spec}` : spec) : null,
  };
}

/** The `ciComparison` shape stored on the report. */
export const CiComparisonReportSchema = z.object({
  commit: z.string(),
  counts: z.object({
    filed: z.number().int(),
    sandboxOnly: z.number().int(),
    alreadyOpen: z.number().int(),
    overLimit: z.number().int(),
  }),
  sandboxOnly: z
    .array(
      z.object({
        test: z.string(),
        suite: z.string(),
        message: z.string(),
        job: z.string(),
        url: z.string(),
      }),
    )
    .max(200),
  sources: z.array(
    z.object({ source: z.enum(['guildwise', 'hosted']), state: z.string(), detail: z.string().optional() }),
  ),
});
export type CiComparisonReport = z.infer<typeof CiComparisonReportSchema>;
