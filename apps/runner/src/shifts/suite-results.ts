import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ShiftBrief, type SuiteTestResult, SuiteTestResultSchema } from '@aom/shared';
import { z } from 'zod';

/** The suite job a tester's brief carries (the suite has already run, see `checks/suite-jobs.ts`). */
export type BriefSuiteJob = NonNullable<ShiftBrief['suiteJob']>;

export interface SuiteResultsCopy {
  /** The folder `AOM_SUITE_RESULTS` points at (`summary.json`, `tests.json`). */
  dir: string;
  /** Every test of the job (tests.json). */
  tests: SuiteTestResult[];
}

const countsLine = (c: BriefSuiteJob['counts']): string =>
  `${c.passed} passed, ${c.failed} failed, ${c.timedOut} timed out, ${c.skipped} skipped, ${c.notRun} not run (${c.total} tests)`;

/**
 * Copies the job's `summary.json` and `tests.json` from `<root>/suite-jobs/<jobId>` into the tester's own scratch folder
 * (`<tmp>/suite-results`). Null when the job folder is gone (pruned, another workstation) or when the file does not match
 * the hash the server holds: the tester then has nothing to read and the guards stay shut.
 */
export function copySuiteResults(root: string, job: BriefSuiteJob, tmp: string): SuiteResultsCopy | null {
  const from = join(root, 'suite-jobs', job.jobId);
  const testsFile = join(from, 'tests.json');
  const summaryFile = join(from, 'summary.json');
  if (!existsSync(testsFile) || !existsSync(summaryFile)) return null;
  let raw: Buffer;
  try {
    raw = readFileSync(testsFile);
  } catch {
    return null;
  }
  if (job.resultsSha256 && createHash('sha256').update(raw).digest('hex') !== job.resultsSha256) return null;
  const parsed = z.array(SuiteTestResultSchema).safeParse(safeJson(raw.toString('utf8')));
  if (!parsed.success) return null;
  const dir = join(tmp, 'suite-results');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyFileSync(testsFile, join(dir, 'tests.json'));
  copyFileSync(summaryFile, join(dir, 'summary.json'));
  return { dir, tests: parsed.data };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The line a tester cites a test with: `<file> > <title>`. */
export const suiteTestName = (t: Pick<SuiteTestResult, 'file' | 'title'>): string => `${t.file} > ${t.title}`;

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** `aom test pass` is refused unless the job passed. Null: allowed. */
export function suitePassProblem(job: BriefSuiteJob): string | null {
  if (job.verdict === 'passed') return null;
  return `The suite job did not pass (verdict: ${job.verdict}; ${countsLine(job.counts)}). Report with aom test fail: name every failed test in a "Bug:" section with a "Test: <file> > <title>" line, or in a "Not filed: <file> > <title>: <reason>" line.`;
}

/**
 * `aom test fail` is refused while a failed or timed-out test of the job is named neither in a `Test: <file> > <title>`
 * line nor in a `Not filed: <file> > <title>: <reason>` line of the note. Null: allowed.
 */
export function suiteFailProblem(
  job: BriefSuiteJob,
  tests: SuiteTestResult[] | null,
  note: string,
): string | null {
  if (job.verdict === 'passed') return 'The suite job passed: report with aom test pass.';
  if (!tests) return null;
  const named = new Set<string>();
  for (const line of note.split(/\r?\n/)) {
    const m = /^\s*(?:Test|Not filed):\s*(\S.*)$/i.exec(line);
    if (m) named.add(norm(m[1]!));
  }
  const text = [...named];
  const open = tests.filter(
    (t) =>
      (t.status === 'failed' || t.status === 'timed_out') &&
      !text.some((n) => n === norm(suiteTestName(t)) || n.startsWith(`${norm(suiteTestName(t))}:`)),
  );
  if (!open.length) return null;
  const list = open
    .slice(0, 10)
    .map((t) => `- ${suiteTestName(t)}`)
    .join('\n');
  return `${open.length} failed test(s) of the suite job are in no "Test: <file> > <title>" line of a "Bug:" section and in no "Not filed: <file> > <title>: <reason>" line:\n${list}${open.length > 10 ? `\n... and ${open.length - 10} more (see tests.json)` : ''}`;
}

/** The "Excluded" section of the regression report: what "What the regression runs" left out, and why. */
export function excludedBlock(lines: readonly string[] | undefined): string[] {
  return lines?.length ? ['Excluded:', ...lines] : [];
}

/** The block the runner appends to the tester's note: the job's commit, counts, batches and not-run reasons. */
export function suiteJobNoteBlock(job: BriefSuiteJob): string {
  const lines = [
    `Suite job ${job.jobId.slice(0, 8)} on ${job.commit ? job.commit.slice(0, 12) : 'an unknown commit'}: ${job.verdict}; ${countsLine(job.counts)}`,
    ...job.batches.map(
      (b) =>
        `- batch ${b.seq} (${b.targets.join(', ') || 'no project'}; ${b.runsIn}): ${b.status}${b.reason ? ` (${b.reason})` : ''}`,
    ),
    ...job.notRun.map((n) => `- not run: ${n.what}: ${n.reason} (${n.tests} tests)`),
    ...excludedBlock(job.excluded),
  ];
  return lines.join('\n').slice(0, 6000);
}

/** The instructions of a suite card's tester whose suite already ran as a job. */
export function suiteJobInstructions(
  job: BriefSuiteJob,
  resultsDir: string | null,
  opts: { rules?: boolean } = {},
): string {
  const rules = opts.rules !== false;
  const batches = job.batches.map((b) => `batch ${b.seq} ${b.status}`).join('; ') || 'no batches';
  const notRun = job.notRun.map((n) => `${n.what}: ${n.reason}`).join('; ') || 'none';
  const excluded = job.excluded?.length
    ? `Excluded (What the regression runs; name it in your report): ${job.excluded.join(' ')}`
    : null;
  return [
    '## The suite has already run',
    `The runner has already run the end-to-end suite on commit ${job.commit ?? 'unknown'} in a test copy outside your sandbox (job ${job.jobId.slice(0, 8)}): ${countsLine(job.counts)}; verdict ${job.verdict}. Per batch: ${batches}. Not run: ${notRun}.`,
    resultsDir
      ? `The results are in $AOM_SUITE_RESULTS (${resultsDir}): summary.json and tests.json (suite, project, file, title, status, duration, message, log tail).`
      : `The results folder is not on this workstation: tell the owner with aom test fail and say so${rules ? '; do not run the suite' : ''}.`,
    ...(excluded ? [excluded] : []),
    `${rules ? 'Do not run the suite again. ' : ''}Read the failures, group them into distinct product bugs and report once with aom test fail: one "Bug:" section per bug with its "Test: <file> > <title>" lines, and "Not filed: <file> > <title>: <reason>" lines for causes in the test itself. Use aom test pass only when the job passed.`,
  ].join('\n');
}

/**
 * APP-12: the rule of a suite card whose suite already ran as a runner job, worded for that case and the same for every
 * tester card shift (the instruction block); the job's results are in `suiteJobInstructions(..., { rules: false })` under
 * `# This shift`.
 */
export const SUITE_JOB_RULE =
  'When the end-to-end suite of this card already ran as a runner job (the note "The suite has already run" under "# This shift"): do not run the suite again, also not when its results folder is missing.';
