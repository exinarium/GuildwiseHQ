import { z } from 'zod';
import { LocalTestServicesSchema } from '../projects/test-services.ts';
import { type IntegrationSuite, UNIT_SUITES_MAX } from './integration.ts';
import {
  MergeCheckResultSchema,
  type MergeCheckSuiteResult,
  MergeCheckSuiteResultSchema,
  MergeCheckTestedSchema,
  MergeCheckTestSchema,
  mergeCheckVerdict,
} from './merge-check.ts';

/**
 * An agent runs named test files of its own card during a shift (`aom test run <file>...`): the runner merges the
 * committed card branch onto the newest working branch and the merge-check service runs the files with the owner-confirmed
 * `handoffCmd` of their suite, in the sealed test box, after every waiting merge job. The result is proof on the card.
 */

/** Named files per request. */
export const AGENT_TEST_FILES_MAX = 20;
/** Requests per card per day. */
export const AGENT_TEST_RUNS_PER_DAY = 30;
/** A request job's own time limit: a merge job behind it waits at most this long. */
export const AGENT_TEST_RUN_JOB_MINUTES = 20;
/** A runner that takes `testrun.request` (its merge-check service runs request jobs). */
export const AGENT_TEST_RUN_CAPABILITY = 'agent-test-run:1';
/** The longest test path accepted. */
export const AGENT_TEST_PATH_MAX = 300;
/** The most log text kept per suite in a result sent back by the runner. */
export const AGENT_TEST_LOG_MAX = 400_000;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);

/** CLI → runner → server. Strict: a card, a repository or a command is never taken from the agent. */
export const AgentTestRunRequestSchema = z
  .object({
    files: z.array(z.string().min(1).max(AGENT_TEST_PATH_MAX)).min(1).max(AGENT_TEST_FILES_MAX),
    headSha: Sha,
  })
  .strict();
export type AgentTestRunRequest = z.infer<typeof AgentTestRunRequestSchema>;

export const AgentTestRunStatusRequestSchema = z.object({ runId: z.uuid().optional() }).strict();
export type AgentTestRunStatusRequest = z.infer<typeof AgentTestRunStatusRequestSchema>;

export const AgentTestRunStatusSchema = z.enum([
  'queued',
  'running',
  'passed',
  'failed',
  'conflict',
  'no_verdict',
  'error',
  'cancelled',
]);
export type AgentTestRunStatus = z.infer<typeof AgentTestRunStatusSchema>;

export const AGENT_TEST_RUN_OPEN: readonly AgentTestRunStatus[] = ['queued', 'running'];

/** Server → runner (`testrun.request`). The tests are resolved suites plus files relative to the suite folder. */
export const AgentTestRunPayloadSchema = z.object({
  runId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string().max(40),
  repo: z.object({ id: z.uuid(), name: z.string().max(400), remoteUrlNormalized: z.string().max(1000) }),
  baseBranch: z.string().min(1).max(255),
  card: z.object({ ref: z.string().min(1).max(40), branch: z.string().min(1).max(255), commit: Sha }),
  tests: z.array(MergeCheckTestSchema).min(1).max(UNIT_SUITES_MAX),
  testServices: LocalTestServicesSchema.default([]),
  projectPath: z.string().max(300).optional(),
  jobMinutes: z.number().int().min(1).max(120),
});
export type AgentTestRunPayload = z.infer<typeof AgentTestRunPayloadSchema>;

/** Runner → server: the command result of `testrun.request`. */
export const AgentTestRunCommandResultSchema = z.object({
  result: MergeCheckResultSchema,
  /** The full logs, redacted again by the runner with its registered secrets. */
  logs: z
    .array(z.object({ suite: z.string().max(60), text: z.string().max(AGENT_TEST_LOG_MAX) }))
    .max(UNIT_SUITES_MAX),
  queuedMs: z.number().int().min(0).optional(),
});
export type AgentTestRunCommandResult = z.infer<typeof AgentTestRunCommandResultSchema>;

/** One run as the card shows it. */
export const AgentTestRunDtoSchema = z.object({
  runId: z.uuid(),
  status: AgentTestRunStatusSchema,
  reason: z.string().max(500).nullable(),
  files: z.array(z.string().max(AGENT_TEST_PATH_MAX)),
  /** Place in the queue while queued (0: next). */
  place: z.number().int().nullable(),
  headSha: z.string(),
  agentId: z.uuid().nullable(),
  agentName: z.string().nullable(),
  role: z.string().nullable(),
  suites: z.array(MergeCheckSuiteResultSchema),
  tested: MergeCheckTestedSchema.nullable(),
  conflict: z.object({ ref: z.string(), files: z.array(z.string()) }).nullable(),
  requestedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  /** suite name → card attachment id of its log. */
  logAttachmentIds: z.record(z.string(), z.string()),
});
export type AgentTestRunDto = z.infer<typeof AgentTestRunDtoSchema>;

/** The status of a finished run from the service's result. */
export function agentTestRunStatusOf(r: z.infer<typeof MergeCheckResultSchema>): AgentTestRunStatus {
  if (r.status === 'cancelled') return 'cancelled';
  return mergeCheckVerdict(r);
}

const TEST_EXT = /\.[cm]?[jt]sx?$/;

/**
 * A test file by its path: `*.test.*` / `*.spec.*` scripts, scripts under a `test/`, `tests/` or `__tests__/` folder,
 * `*Test.cs` / `*Tests.cs`, `test_*.py` / `*_test.py`, `*_test.go`. Folders and globs are not test files.
 */
export function isTestFilePath(p: string): boolean {
  if (!p || p.endsWith('/') || /[*?[\]{}]/.test(p)) return false;
  const parts = p.split('/');
  const base = parts[parts.length - 1] ?? '';
  if (TEST_EXT.test(base)) {
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) return true;
    return parts.slice(0, -1).some((d) => d === 'test' || d === 'tests' || d === '__tests__');
  }
  if (/[A-Za-z0-9_]Tests?\.cs$/.test(base)) return true;
  if (/^test_[^/]+\.py$/.test(base) || /[^/]_test\.py$/.test(base)) return true;
  return /[^/]_test\.go$/.test(base);
}

/** The path problem of a named test file (a reason), or null. Checked on the text only: the runner checks the tree. */
export function agentTestPathProblem(p: string): string | null {
  if (!p) return 'empty path';
  if (p.length > AGENT_TEST_PATH_MAX) return `longer than ${AGENT_TEST_PATH_MAX} characters`;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'control characters';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'not relative to the repository';
  if (p.startsWith('-')) return 'starts with "-"';
  if (p.includes('\\')) return 'use "/" in paths';
  const parts = p.split('/');
  if (parts.some((s) => s === '..')) return 'leaves the repository';
  if (parts.some((s) => s === '' || s === '.')) return 'not a normalised path';
  if (!isTestFilePath(p)) return 'not a test file';
  return null;
}

const dirOf = (cwd: string) => {
  const c = cwd.replace(/^\.\/?/, '').replace(/\/+$/, '');
  return c === '.' ? '' : c;
};

/**
 * The suite that runs a named file: the deepest confirmed unit suite of the repository with a `handoffCmd` that takes
 * `{files}` and whose folder holds the file. The path comes back relative to that folder.
 */
export function suiteForTestFile(
  suites: readonly IntegrationSuite[],
  repoId: string,
  path: string,
): { suite: IntegrationSuite; rel: string } | { problem: string } {
  let best: { suite: IntegrationSuite; rel: string; depth: number } | null = null;
  for (const s of suites) {
    if (s.repoId !== repoId || s.kind !== 'unit' || s.confirmed === false) continue;
    if (!s.handoffCmd?.includes('{files}')) continue;
    const dir = dirOf(s.cwd);
    if (dir && !path.startsWith(`${dir}/`)) continue;
    const depth = dir ? dir.split('/').length : 0;
    if (!best || depth > best.depth) best = { suite: s, rel: dir ? path.slice(dir.length + 1) : path, depth };
  }
  if (!best) {
    return {
      problem: `no confirmed suite can run ${path} (end-to-end specs and integration suites need the test environment: the tester runs those)`,
    };
  }
  return { suite: best.suite, rel: best.rel };
}

/** The files grouped into one test per suite; the problems of the files no suite can run. */
export function agentTestPlan(
  suites: readonly IntegrationSuite[],
  repoId: string,
  files: readonly string[],
): { tests: { suite: IntegrationSuite; files: string[] }[]; problems: string[] } {
  const tests = new Map<string, { suite: IntegrationSuite; files: string[] }>();
  const problems: string[] = [];
  for (const f of files) {
    const m = suiteForTestFile(suites, repoId, f);
    if ('problem' in m) {
      problems.push(m.problem);
      continue;
    }
    const t = tests.get(m.suite.name) ?? { suite: m.suite, files: [] };
    if (!t.files.includes(m.rel)) t.files.push(m.rel);
    tests.set(m.suite.name, t);
  }
  return { tests: [...tests.values()], problems };
}

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : '?');

export function testRunDuration(ms: number | null | undefined): string {
  if (ms == null) return '-';
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m ? `${m}m ${s % 60}s` : `${s}s`;
}

const STATUS_WORD: Record<AgentTestRunStatus, string> = {
  queued: 'QUEUED',
  running: 'RUNNING',
  passed: 'PASSED',
  failed: 'FAILED',
  conflict: 'MERGE CONFLICT',
  no_verdict: 'NO VERDICT',
  error: 'NOT RUN',
  cancelled: 'CANCELLED',
};

function suiteLine(s: MergeCheckSuiteResult): string[] {
  const outcome = s.outcome.replace(/_/g, ' ').toUpperCase();
  const lines = [
    `  ${s.name}: ${outcome}, ${s.failed} failed, ${s.passed} passed, ${testRunDuration(s.durationMs)}${s.reason ? ` (${s.reason})` : ''}`,
  ];
  if (s.files?.length) lines.push(`    files: ${s.files.join(', ')}`);
  for (const f of s.failing.slice(0, 10)) {
    const msg = f.message ? `: ${f.message.split('\n')[0]?.slice(0, 160)}` : '';
    lines.push(`    - ${f.file}${f.name ? ` > ${f.name}` : ''}${msg}`);
  }
  if (s.failing.length > 10) lines.push(`    ... and ${s.failing.length - 10} more`);
  return lines;
}

/** The result as text: the CLI prints it and the card thread shows it as proof. */
export function agentTestRunText(
  r: Pick<
    AgentTestRunDto,
    'runId' | 'status' | 'reason' | 'files' | 'place' | 'suites' | 'tested' | 'conflict' | 'durationMs'
  > & { baseBranch?: string | null; cardBranch?: string | null; queuedMs?: number | null },
): string {
  const lines = [`Test run T-${r.runId.slice(-8)}: ${STATUS_WORD[r.status]}`];
  if (r.status === 'queued')
    lines.push(`  waiting in the test queue${r.place != null ? ` (place ${r.place + 1})` : ''}`);
  if (r.status === 'queued' || r.status === 'running') lines.push(`  files: ${r.files.join(', ')}`);
  if (r.reason) lines.push(`  ${r.reason}`);
  if (r.conflict)
    lines.push(`  the card does not merge cleanly (${r.conflict.ref}): ${r.conflict.files.join(', ')}`);
  for (const s of r.suites) lines.push(...suiteLine(s));
  if (r.tested) {
    const card = r.tested.merges[0];
    lines.push(
      `Tested: ${r.baseBranch ?? 'working branch'} ${short(r.tested.base)}${card ? ` + card ${r.cardBranch ?? card.ref} ${short(card.commit)}` : ''} (merge ${short(r.tested.commit)}), in the sealed test box`,
    );
  }
  if (r.durationMs != null || r.queuedMs != null) {
    const q = r.queuedMs != null ? `Queued ${testRunDuration(r.queuedMs)}, ` : '';
    lines.push(`${q}ran ${testRunDuration(r.durationMs)}. Log: on the card (Testing > Test runs).`);
  }
  return lines.join('\n');
}

/** Test-file paths named in a text (an item, its evidence). */
export function extractTestPaths(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s`'"(),;<>]+/)) {
    const t = raw.replace(/[.:]+$/, '').replace(/^\.\//, '');
    if (t && agentTestPathProblem(t) === null && !out.includes(t)) out.push(t);
  }
  return out;
}

/** The test files an unmet checklist item names: its `tests` and the test paths in its text and reason. */
export function itemTestPaths(item: {
  text: string;
  reason: string;
  tests?: string[] | undefined;
}): string[] {
  const out = [...(item.tests ?? [])];
  for (const p of extractTestPaths(`${item.text} ${item.reason}`)) if (!out.includes(p)) out.push(p);
  return out;
}

/** The newest run of the card at its current head that included a file. */
export interface GapRun {
  files: readonly string[];
  status: AgentTestRunStatus;
  /** The service could not run it (its result was not_run / unavailable): the file counts as not runnable. */
  unavailable?: boolean;
  /** The run's id, shown as proof (T-xxxxxxxx) where a gap names the file. */
  runId?: string;
}

/** Why the test service cannot run a file, or null when it can. */
export type GapTestCheck = (path: string) => string | null;

export const GAP_LAST_RUN_UNAVAILABLE = 'the test service was not available for its last run';

/** Where one named test of a gap stands: the single rule behind the finalize refusal and the owner's Desk text. */
export type GapTestState =
  | { kind: 'cannot_run'; reason: string }
  | { kind: 'not_run' }
  | { kind: 'passed' | 'failed'; run: GapRun };

export function gapTestState(path: string, cannotRun: GapTestCheck, runs: readonly GapRun[]): GapTestState {
  const reason = cannotRun(path);
  if (reason !== null) return { kind: 'cannot_run', reason };
  const run = runs.find((r) => r.files.includes(path));
  if (run?.unavailable) return { kind: 'cannot_run', reason: GAP_LAST_RUN_UNAVAILABLE };
  if (!run || ['queued', 'running', 'cancelled', 'error'].includes(run.status)) return { kind: 'not_run' };
  return { kind: run.status === 'passed' ? 'passed' : 'failed', run };
}

/** Stands for a runnable test nobody ran yet: the owner's Desk text never names it. */
export const GAP_RUNNABLE_NOT_RUN = 'a test file the test service can run (not run at this commit)';

function gapTestNote(path: string, state: GapTestState): string {
  if (state.kind === 'cannot_run') return `${path} (the test service cannot run this: ${state.reason})`;
  if (state.kind === 'not_run') return GAP_RUNNABLE_NOT_RUN;
  const id = state.run.runId ? `T-${state.run.runId.slice(-8)}` : 'test run';
  return `${path} (${id}: ${STATUS_WORD[state.run.status]} in the test service)`;
}

/**
 * The owner's view of unmet items ("would finish without"): every test path in an item's text and reason is marked.
 * A test the service cannot run keeps its name with "(the test service cannot run this: <reason>)"; a runnable test that
 * ran shows its run as proof; a runnable test nobody ran is not named. The item's `tests` that its text does not mention
 * are listed after the reason the same way. Only the text changes: the items themselves stay as they are.
 */
export function annotateGapTests<T extends { text: string; reason: string; tests?: string[] | undefined }>(
  items: readonly T[],
  cannotRun: GapTestCheck,
  runs: readonly GapRun[],
): T[] {
  const mark = (text: string): { text: string; seen: string[] } => {
    const seen: string[] = [];
    const out = text.replace(/[^\s`'"(),;<>]+/g, (tok) => {
      const lead = tok.startsWith('./') ? 2 : 0;
      const core = tok.slice(lead).replace(/[.:]+$/, '');
      if (!core || agentTestPathProblem(core) !== null) return tok;
      seen.push(core);
      return `${gapTestNote(core, gapTestState(core, cannotRun, runs))}${tok.slice(lead + core.length)}`;
    });
    return { text: out, seen };
  };
  return items.map((item) => {
    const t = mark(item.text);
    const r = mark(item.reason);
    const rest = (item.tests ?? []).filter((f) => !t.seen.includes(f) && !r.seen.includes(f));
    if (t.seen.length === 0 && r.seen.length === 0 && rest.length === 0) return item;
    const notes = rest.map((f) => gapTestNote(f, gapTestState(f, cannotRun, runs)));
    const listed = [...new Set(notes)];
    return {
      ...item,
      text: t.text,
      reason: listed.length > 0 ? `${r.text} (tests: ${listed.join('; ')})` : r.text,
    };
  });
}

/**
 * "Would finish without" never names a test the test service can run: for each unmet item that names a runnable test,
 * what to do first. `runnable(path)`: the service is on and a confirmed suite maps the path. `runs`: the card's runs at
 * its current head, newest first. Empty: nothing stands in the way.
 */
export function gapTestProblems(
  items: readonly { text: string; reason: string; tests?: string[] | undefined }[],
  runnable: (path: string) => boolean,
  runs: readonly GapRun[],
): string[] {
  const problems: string[] = [];
  for (const item of items) {
    const label = item.text.length > 80 ? `${item.text.slice(0, 77)}...` : item.text;
    for (const f of itemTestPaths(item)) {
      const state = gapTestState(f, (p) => (runnable(p) ? null : 'not runnable'), runs);
      if (state.kind === 'cannot_run') continue;
      if (state.kind === 'not_run')
        problems.push(
          `"${label}" names ${f}, which the test service can run: run \`aom test run ${f}\` first`,
        );
      else if (state.kind === 'passed')
        problems.push(`"${label}": ${f} passed in the test service: mark the item met`);
      else
        problems.push(
          `"${label}": ${f} fails in the test service: send the card back to build with the run as proof, do not finish without it`,
        );
    }
  }
  return problems;
}
