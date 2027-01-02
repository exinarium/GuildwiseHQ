import { z } from 'zod';
import {
  CHECK_TIMEOUT_MAX_MIN,
  HANDOFF_BUDGET_CAP_DEFAULT_MIN,
  type IntegrationSuite,
  UNIT_HANDOFF_TIMEOUT_MIN,
} from '../runs/integration.ts';
import { CheckLoadSchema } from '../runs/machine-load.ts';
import { globToRegExp } from '../workflows/high-risk.ts';

/**
 * Lean Team v3, workflow lean team: pure rules shared by the server, the runner and the web app. Build evidence, the owner
 * approval policy, the size caps of the stored diff and the mapping of changed paths to E2E areas.
 */

// ------------------------------------------------------------------------------------------ build evidence

/** What the builder ran before the handoff. The head SHA is not here: the runner attaches the one it measured. */
export const BuildEvidenceCommandSchema = z.object({
  kind: z.enum(['build', 'test', 'lint', 'other']),
  command: z.string().trim().min(1).max(500),
  /** A failing build or test is not handed off: a failed command makes the handoff refuse. */
  status: z.enum(['passed', 'failed']).default('passed'),
  /** What it printed in one line ("143 tests passed"). */
  result: z.string().trim().max(2000).default(''),
});
export type BuildEvidenceCommand = z.infer<typeof BuildEvidenceCommandSchema>;

export const BuildEvidenceInputSchema = z.object({
  commands: z.array(BuildEvidenceCommandSchema).max(20).default([]),
  /** A change with nothing to build or test (documentation, configuration) says so and why. */
  waived: z.string().trim().min(1).max(500).optional(),
});
export type BuildEvidenceInput = z.infer<typeof BuildEvidenceInputSchema>;

// ---------------------------------------------------------------------------------------------- checks

/** The total time the runner spends on the checks (lint, format, typecheck) of one handoff. */
export const CHECKS_BUDGET_MS = 6 * 60_000;
/** The total time the runner spends on the unit test runs of one builder handoff (their own budget). */
export const UNIT_BUDGET_MS = 10 * 60_000;
/**
 * The fallback total of a handoff's runner work (dependency refresh, checks and unit runs): used only when no confirmed
 * suite has a limit to add up. Otherwise the total is `handoffBudget`.
 */
export const HANDOFF_WORK_BUDGET_MS = 8 * 60_000;
/**
 * The most one `aom handoff` call waits for the checks. With the server's verdict wait (at most 2 minutes) the call ends
 * within 10 minutes, a minute inside a card shift's default command wait (11 minutes; the agent is told to allow 15). Longer
 * runs go on in the background: the agent runs the same command again and it waits for the same run.
 */
export const HANDOFF_CALL_WAIT_MS = 8 * 60_000;
/** The dependency refresh before a handoff's checks (a worktree that was never prepared) may take this long. */
export const HANDOFF_PREP_BUDGET_MS = 60_000;
export interface HandoffBudget {
  totalMin: number;
  sumMin: number;
  capMin: number;
  capped: boolean;
  /** No suite has a limit to add up: the total is `HANDOFF_WORK_BUDGET_MS`. */
  fallback: boolean;
}

/**
 * The whole deadline of one handoff: the sum of the own limits of the suites that run at it (each check's `timeoutMin`,
 * each unit suite with a handoff command: `handoffTimeoutMin` or its default), at most the project's cap. No such suite:
 * the fallback `HANDOFF_WORK_BUDGET_MS`.
 */
export function handoffBudget(
  s: {
    checks: readonly Pick<IntegrationSuite, 'timeoutMin'>[];
    units: readonly Pick<IntegrationSuite, 'handoffCmd' | 'handoffTimeoutMin'>[];
  },
  capMin: number = HANDOFF_BUDGET_CAP_DEFAULT_MIN,
): HandoffBudget {
  const sumMin =
    s.checks.reduce((n, c) => n + c.timeoutMin, 0) +
    s.units
      .filter((u) => u.handoffCmd?.length)
      .reduce((n, u) => n + (u.handoffTimeoutMin ?? UNIT_HANDOFF_TIMEOUT_MIN), 0);
  if (sumMin === 0) {
    return { totalMin: HANDOFF_WORK_BUDGET_MS / 60_000, sumMin, capMin, capped: false, fallback: true };
  }
  return { totalMin: Math.min(sumMin, capMin), sumMin, capMin, capped: sumMin > capMin, fallback: false };
}

/** How the total came about, in words (the runner log, the progress line and the Environments page use it). */
export function handoffBudgetLine(b: HandoffBudget): string {
  const how = b.fallback
    ? 'no suite limits: fallback'
    : b.capped
      ? `sum ${b.sumMin} min, capped at ${b.capMin}`
      : `sum of the suites' limits; cap ${b.capMin}`;
  return `Total handoff budget: ${b.totalMin} min (${how})`;
}

/** The most check results one handoff carries: the checks and the unit test runs. */
export const CHECK_EVIDENCE_MAX = 20;
/**
 * The judging policy a runner applies (`shift.report.checksPolicy`). 2: every check result except `passed`, `deferred` and
 * `regression_only` refuses the handoff, for findings in any file of the repository. Absent: an older runner, whose results
 * only refuse on `failed` (the server keeps its warning for the rest for one release).
 */
export const CHECKS_POLICY = 2;

/** The roles whose success handoffs run the handoff checks (whole repository): they hand off changed files. */
export const HANDOFF_CHECK_ROLES = ['builder', 'tester', 'writer'] as const;
export const isHandoffCheckRole = (roleKey: string): boolean =>
  (HANDOFF_CHECK_ROLES as readonly string[]).includes(roleKey);

/** The stable reason code of a review or test verdict that arrived without the commit it is for. */
export const VERDICT_HEAD_MISSING = 'verdict_head_missing';

export const CHECK_STATUSES = [
  'passed',
  'failed',
  'preexisting',
  'error',
  'timeout',
  'deferred',
  'regression_only',
] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

/** The statuses that let a handoff through under policy 2: green, owed by another role, or run only at regression. */
export const checkStatusPasses = (s: CheckStatus): boolean =>
  s === 'passed' || s === 'deferred' || s === 'regression_only';

/**
 * The result of one repository check (a `check` suite: lint, format, typecheck) or one unit test run (a `unit` suite, kind
 * `unit`) the runner ran at a handoff, over the whole repository at the card's head.
 * - `failed`: it found problems, in any file (`introduced`: in files this card changed, `elsewhere`: in other files; both
 *   block).
 * - `error` / `timeout`: it produced no verdict (missing tool, could not start, budget used up, incomplete output): blocks.
 * - `deferred`: its only findings are in files the handing-off role may not edit; owed by `owedBy` (stored, shown to the
 *   reviewers, does not block this role).
 * - `regression_only`: a unit suite with no handoff command: not run at handoff, runs at regression (does not block).
 * - `preexisting`: written by runners before policy 2 only (old data).
 */
export const CheckEvidenceSchema = z.object({
  name: z.string().max(60),
  command: z.string().max(500),
  cwd: z.string().max(300).default('.'),
  status: z.enum(CHECK_STATUSES),
  /** A repository check (lint, format, typecheck) or a unit test run. Absent: a check (older runners). */
  kind: z.enum(['check', 'unit']).default('check'),
  exitCode: z.number().int().nullable().default(null),
  durationMs: z.number().int().min(0).default(0),
  /** One line: counts, or why it could not run. */
  summary: z.string().max(500).default(''),
  /** Problems in files this card changed (at most 20 lines). */
  introduced: z.array(z.string().max(300)).max(20).default([]),
  /** How many problems are in files this card changed (absent: older runners, `introduced` is complete). */
  introducedCount: z.number().int().min(0).optional(),
  /** Problems in files this card did not change (at most 20 lines; the count is complete). */
  elsewhere: z.array(z.string().max(300)).max(20).default([]),
  elsewhereCount: z.number().int().min(0).default(0),
  /** Problems in files the handing-off role may not edit, owed by `owedBy` (at most 20 lines). */
  owed: z.array(z.string().max(300)).max(20).optional(),
  owedCount: z.number().int().min(0).optional(),
  /** The role that owes `owed` (`tester` for a builder's E2E findings, `builder` for code a tester or writer may not edit). */
  owedBy: z.string().max(40).optional(),
  /** `error` / `timeout`: the last lines of its output (at most 20). */
  tail: z.array(z.string().max(300)).max(20).optional(),
  /** `error` / `timeout`: the first lines of its output (at most 10), only when `tail` does not already hold all of it. */
  head: z.array(z.string().max(300)).max(10).optional(),
  /** The formatter or import sorter command the agent may run to repair it. */
  fix: z.string().max(500).optional(),
  /**
   * The environment problem that kept a check from a verdict: the unreachable test service host:port (`error` only).
   * Absent: older runners, or no environment problem.
   */
  environment: z.string().max(200).optional(),
  /**
   * A unit run that ran out of time with no failing test in its output (`timed_out`), or one the handoff deadline never
   * reached (`not_run`). Only with `status: 'timeout'` and `kind: 'unit'`. Absent: older runners, or any other result.
   */
  unfinished: z.enum(['timed_out', 'not_run']).optional(),
  /**
   * A unit run whose related selection was too wide: the related run would have selected `wouldSelect` of the suite's
   * `suiteFiles` test files, so only the `ran` directly covering test files ran. Absent: the related run ran as is.
   */
  narrowed: z
    .object({
      wouldSelect: z.number().int().min(0),
      suiteFiles: z.number().int().min(0),
      ran: z.number().int().min(0),
    })
    .optional(),
  /**
   * The run hit its own limit (`firstLimitMin`) and was run once more with `retryLimitMin` (GWP-454); the row's other
   * fields are the retry's. `retryLimitMin` absent: it was not run again (why is in the summary).
   */
  timeoutRetry: z
    .object({
      firstLimitMin: z.number().int().min(1),
      retryLimitMin: z.number().int().min(1).optional(),
      firstDurationMs: z.number().int().min(0),
    })
    .optional(),
  /**
   * The machine load at the timeout (`first`) and, when the retry also timed out, at the retry's timeout (GWP-744).
   * `overloadedTimeout` classes a `timeout` row as "the machine was overloaded". Absent: older runners, or no timeout.
   */
  load: CheckLoadSchema.optional(),
});
export type CheckEvidence = z.infer<typeof CheckEvidenceSchema>;

/** Where the owner raises a handoff run's own limit (the Environments page wording). */
export function checkTimeLimitHint(kind: 'check' | 'unit'): string {
  return kind === 'unit'
    ? `Environments > Test copies > Tests and settings > Unit tests, "Longest handoff run (minutes)", at most ${CHECK_TIMEOUT_MAX_MIN}`
    : `Environments > Test copies > Tests and settings > Checks, "Longest run (minutes)", at most ${CHECK_TIMEOUT_MAX_MIN}`;
}

/**
 * The blocking results when every one of them is a unit run that did not finish with no failures (it ran out of time with
 * no failing test, or the deadline never reached it); else null. Only for policy 2 results.
 */
export function unfinishedOnly(
  c: readonly CheckEvidence[] | undefined | null,
  policy?: number,
): CheckEvidence[] | null {
  if (policy === undefined || policy < CHECKS_POLICY) return null;
  const blocking = (c ?? []).filter((x) => !checkStatusPasses(x.status));
  if (blocking.length === 0) return null;
  return blocking.every((x) => x.kind === 'unit' && x.status === 'timeout' && x.unfinished) ? blocking : null;
}

const quoted = (names: string[]): string =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** 'unit apps/server timed out, apps/web and packages/shared not run' */
export function unfinishedList(c: readonly CheckEvidence[]): string {
  const bare = (x: CheckEvidence) => x.name.replace(/^unit\s+/i, '');
  const timed = c.filter((x) => x.unfinished === 'timed_out').map(bare);
  const notRun = c.filter((x) => x.unfinished === 'not_run').map(bare);
  const parts: string[] = [];
  if (timed.length) parts.push(`unit ${quoted(timed)} timed out`);
  if (notRun.length) parts.push(`${quoted(notRun)} not run`);
  return parts.join(', ');
}

/** The names of the unit suites of unfinished results. */
export const unfinishedSuites = (c: readonly CheckEvidence[] | undefined | null): string[] =>
  (c ?? []).filter((x) => x.kind === 'unit' && x.status === 'timeout' && x.unfinished).map((x) => x.name);

/** The first refusal of a card's handoff whose checks did not finish and show no failure. */
export function unfinishedRefusalText(c: readonly CheckEvidence[]): string {
  return [
    `Handoff checks not finished (no failures): ${unfinishedList(c)}. No test failed, so this is not a failure in your code.`,
    'This first time the handoff is refused so the checks can try again: run `aom handoff` again (the checks that passed at this commit are not run again in this shift, so the unfinished ones get the time).',
    'If they again end with no failures, the handoff is accepted and these suites run in full in Test. A failing test always refuses.',
    'Nothing was handed on.',
  ].join('\n');
}

/** The note on the card when the handoff is accepted with unfinished checks. */
export function unfinishedAcceptedNote(c: readonly CheckEvidence[]): string {
  return `Handoff checks not finished (no failures): ${unfinishedList(c)}; the full suites run in Test.`;
}

/**
 * Why these check results cannot back a handoff (the first refusing check), or null. Policy 2 (this release's runners):
 * everything except `passed`, `deferred` and `regression_only` refuses. Absent policy (older runners): only `failed`.
 * `allowUnfinished`: results that only did not finish with no failures (`unfinishedOnly`) do not refuse.
 */
export function checkEvidenceProblem(
  c: readonly CheckEvidence[] | undefined | null,
  policy?: number,
  opts?: { allowUnfinished?: boolean },
): string | null {
  if (policy !== undefined && policy >= CHECKS_POLICY) {
    if (opts?.allowUnfinished && unfinishedOnly(c, policy)) return null;
    // a real problem is named before an unfinished run
    const f =
      c?.find((x) => !checkStatusPasses(x.status) && !x.unfinished) ??
      c?.find((x) => !checkStatusPasses(x.status));
    if (!f) return null;
    if (f.unfinished)
      return `the unit tests "${f.name}" (\`${f.command}\`) did not finish (no failures)${f.summary ? `: ${f.summary}` : ''}. Hand off again.`;
    if (f.status === 'error' || f.status === 'timeout')
      return `the check "${f.name}" (\`${f.command}\`) did not produce a verdict (${f.status === 'timeout' ? 'timed out' : 'could not run'}${f.summary ? `: ${f.summary}` : ''}). Fix the cause and hand off again, or ask with \`aom question --topic environment\` when the environment is broken.`;
    const fix = f.fix ? ` Fix: \`${f.fix}\`, commit, then hand off again.` : '';
    return `the check "${f.name}" (\`${f.command}\`) fails${f.summary ? `: ${f.summary}` : ''}.${fix}`;
  }
  const f = c?.find((x) => x.status === 'failed');
  if (!f) return null;
  const fix = f.fix ? ` Fix: \`${f.fix}\`, commit, then hand off again.` : '';
  return `the check "${f.name}" (\`${f.command}\`) fails in files this card changed${f.summary ? `: ${f.summary}` : ''}.${fix}`;
}

/** How one check reads to a person. */
export function checkStatusLabel(
  status: CheckEvidence['status'],
  unfinished?: CheckEvidence['unfinished'],
): string {
  if (status === 'timeout' && unfinished)
    return unfinished === 'not_run' ? 'not run: deadline reached' : 'not finished, no failures';
  switch (status) {
    case 'passed':
      return 'passed';
    case 'failed':
      return 'failed';
    case 'preexisting':
      return 'passed (failures only in files the card did not change)';
    case 'timeout':
      return 'timed out';
    case 'deferred':
      return 'owed by another role (does not block this handoff)';
    case 'regression_only':
      return 'not run at handoff: runs at regression';
    default:
      return 'could not run';
  }
}

/**
 * The agent's own lint and unit test lines (`--lint-*`, `--test-*`) as shown to people: its note, not the evidence. The
 * runner's handoff checks (lint, format, typecheck, unit tests) are what was measured.
 */
export function agentEvidenceRows<T extends { kind: string; result: string }>(commands: readonly T[]): T[] {
  return commands.map((c) =>
    c.kind === 'lint' || c.kind === 'test'
      ? { ...c, result: `the agent's note (not measured by the runner)${c.result ? `: ${c.result}` : ''}` }
      : c,
  );
}

/** The checks as rows next to the build and test commands (owner approval, card view). */
export function checkEvidenceRows(
  c: readonly CheckEvidence[] | undefined | null,
): Array<{ kind: 'check'; command: string; status: string; result: string }> {
  return (c ?? []).map((x) => ({
    kind: 'check' as const,
    command: x.kind === 'unit' ? `unit tests: ${x.command}` : x.command,
    status: checkStatusLabel(x.status, x.unfinished),
    result: x.summary,
  }));
}

/** The evidence as stored on the card: bound to the head SHA the runner measured after the shift's autocommit. */
export const StoredBuildEvidenceSchema = BuildEvidenceInputSchema.extend({
  sha: z.string().min(7).max(64),
  at: z.iso.datetime(),
  agentId: z.string().nullable().optional(),
  /** A clean rebase before review moved the head: the evidence followed it (from the earlier SHA). */
  rebasedFrom: z.string().optional(),
  /** What the runner's checks (lint, format, typecheck) found on this commit at the handoff. Absent: an older runner. */
  checks: z.array(CheckEvidenceSchema).max(CHECK_EVIDENCE_MAX).optional(),
});
export type StoredBuildEvidence = z.infer<typeof StoredBuildEvidenceSchema>;

/** Why this evidence cannot back a handoff, or null: a build and a unit test run that passed, or a stated waiver. */
export function buildEvidenceProblem(e: BuildEvidenceInput | undefined | null): string | null {
  if (!e)
    return 'attach the build and unit test evidence: `aom handoff --build-command ... --test-command ...`';
  const failed = e.commands.find((c) => c.status === 'failed');
  if (failed) return `the ${failed.kind} command "${failed.command}" failed: fix it before you hand off`;
  if (e.waived) return null;
  const has = (kind: BuildEvidenceCommand['kind']) =>
    e.commands.some((c) => c.kind === kind && c.status === 'passed');
  if (!has('build'))
    return 'the evidence has no build command: run the build and pass it with --build-command "<command>" --build-result "<what it printed>" (or --no-evidence "<why there is nothing to build>")';
  if (!has('test'))
    return 'the evidence has no unit test run: run the unit tests and pass them with --test-command "<command>" --test-result "<what it printed>" (or --no-evidence "<why there is nothing to test>")';
  return null;
}

/** Data of the build handoff outcome (`aom handoff`): the builder's optional evidence. The runner adds the diff. */
export const BuildHandoffDataSchema = z.object({ buildEvidence: BuildEvidenceInputSchema.optional() });

// ------------------------------------------------------------------------------------------------- the diff

/** The diff the runner uploads at the review handoff (base..head); the server keeps at most this many bytes. */
export const DIFF_MAX_BYTES = 2 * 1024 * 1024;
export const DIFF_TRUNCATED_NOTE =
  '\n\n[The diff was cut here: it is larger than 2 MB. Open the branch comparison for the rest.]\n';
/** The most changed paths a handoff reports (the server computes the high-risk flag from them). */
export const CHANGED_PATHS_MAX = 5000;

export const DiffUploadSchema = z.object({
  /** The unified diff, cut at `DIFF_MAX_BYTES` with `DIFF_TRUNCATED_NOTE` appended. */
  text: z.string().max(DIFF_MAX_BYTES + 4096),
  /** Bytes of the full diff before it was cut. */
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  /** What it was taken against: `origin/main` and the base commit it resolved to. */
  base: z.string().max(200),
  baseSha: z.string().max(64).optional(),
});
export type DiffUpload = z.infer<typeof DiffUploadSchema>;

/** Cuts a diff text to the cap on a line boundary and appends the note. Pure; used by the runner and re-checked by the server. */
export function capDiff(
  full: string,
  max = DIFF_MAX_BYTES,
): { text: string; bytes: number; truncated: boolean } {
  const encoded = new TextEncoder().encode(full);
  const bytes = encoded.length;
  if (bytes <= max) return { text: full, bytes, truncated: false };
  let cut = new TextDecoder().decode(encoded.subarray(0, max));
  // never end inside a multi-byte character (toString replaced it) or in the middle of a line
  cut = cut.replace(/�$/, '');
  const nl = cut.lastIndexOf('\n');
  if (nl > 0) cut = cut.slice(0, nl);
  return { text: cut + DIFF_TRUNCATED_NOTE, bytes, truncated: true };
}

// --------------------------------------------------------------------------------- the owner approval policy

/**
 * `large_or_high_risk` (default): the owner approves large and high-risk cards; a small low-risk card is approved
 * automatically (and the decision is recorded). `always`: the owner approves every card. Two project switches
 * (`OwnerApprovalSwitches`, both on by default) can let high-risk or large cards through after the full review.
 */
export const OwnerApprovalPolicySchema = z.enum(['large_or_high_risk', 'always']);
export type OwnerApprovalPolicy = z.infer<typeof OwnerApprovalPolicySchema>;
export const DEFAULT_OWNER_APPROVAL_POLICY: OwnerApprovalPolicy = 'large_or_high_risk';

/** The project's two owner-approval switches (both on when nothing is stored). */
export interface OwnerApprovalSwitches {
  /** Owner approval for high-risk cards (path-based and reviewer-rated). */
  highRisk: boolean;
  /** Owner approval for large cards (the inverse of "merge large changes without my approval"). */
  large: boolean;
}
export const DEFAULT_OWNER_APPROVAL_SWITCHES: OwnerApprovalSwitches = { highRisk: true, large: true };

export const ownerApprovalSwitchesOf = (p: {
  owner_approval_high_risk?: boolean | null;
  merge_large_without_approval?: boolean | null;
}): OwnerApprovalSwitches => ({
  highRisk: p.owner_approval_high_risk !== false,
  large: p.merge_large_without_approval !== true,
});

export type OwnerApprovalReason =
  | 'high_risk'
  | 'reviewer_high_risk'
  | 'large'
  | 'policy_always'
  | 'waived_large'
  | 'waived_high_risk'
  | 'auto_small';

export interface OwnerApprovalDecision {
  required: boolean;
  reason: OwnerApprovalReason;
}

export const OWNER_APPROVAL_REASON_TEXT: Record<OwnerApprovalReason, string> = {
  high_risk:
    'the change touches high-risk paths (authentication, permissions or secrets, data and migrations, tenancy or billing, or the configuration of the checks)',
  reviewer_high_risk: 'the reviewer rated the change high risk',
  large: 'it is a large change',
  policy_always: 'the project asks for the owner approval of every change',
  waived_large: 'a large change, but the project merges large changes without approval',
  waived_high_risk:
    'a high-risk change, but the project merges high-risk changes without the owner approval (the full review still ran)',
  auto_small: 'a small, low-risk change: approved automatically by the project setting',
};

export function ownerApprovalDecision(i: {
  policy: OwnerApprovalPolicy;
  highRisk: boolean;
  reviewerHighRisk: boolean;
  riskTier: 'small' | 'large' | null | undefined;
  switches: OwnerApprovalSwitches;
}): OwnerApprovalDecision {
  const sw = i.switches;
  if (i.highRisk && sw.highRisk) return { required: true, reason: 'high_risk' };
  if (i.reviewerHighRisk && sw.highRisk) return { required: true, reason: 'reviewer_high_risk' };
  if (i.policy === 'always') return { required: true, reason: 'policy_always' };
  if (i.riskTier === 'large' && sw.large) return { required: true, reason: 'large' };
  if (i.highRisk || i.reviewerHighRisk) return { required: false, reason: 'waived_high_risk' };
  if (i.riskTier === 'large') return { required: false, reason: 'waived_large' };
  return { required: false, reason: 'auto_small' };
}

// ----------------------------------------------------------------------------------------------- E2E areas

export const E2eAreaSchema = z.object({
  name: z.string().trim().min(1).max(60),
  /** Globs of the source paths that belong to the area (`apps/web/src/pages/desk/**`). */
  paths: z.array(z.string().max(300)).max(100).default([]),
  /** Spec files, globs or Playwright tags of the area (`e2e/tests/desk.spec.ts`, `@desk`). */
  specs: z.array(z.string().max(300)).max(100).default([]),
});
export type E2eArea = z.infer<typeof E2eAreaSchema>;

export const E2eAreaMapSchema = z.object({
  areas: z.array(E2eAreaSchema).max(100).default([]),
  /** Specs that always run besides the areas (a smoke test). */
  always: z.array(z.string().max(300)).max(50).default([]),
  /** When no area matches a changed path: run the `always` specs and the core areas (`core`), or everything (`all`). */
  fallback: z.enum(['core', 'all']).default('core'),
});
export type E2eAreaMap = z.infer<typeof E2eAreaMapSchema>;

/** Where the runner looks for a project's own mapping inside the card's repository. */
export const E2E_AREAS_FILE = 'e2e/areas.json';

const SPEC_RE = /\.(spec|test|e2e)\.[a-z0-9]+$/i;
const CORE_NAMES = new Set(['core', 'smoke', 'sanity', 'core-loop', 'happy-path']);

const tokensOf = (s: string): string[] =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);

/** The area a spec file belongs to by folder structure: the first folder under the E2E root, else the file name. */
export function areaNameOfSpec(
  specPath: string,
  roots: readonly string[] = ['e2e/tests', 'tests/e2e', 'playwright', 'e2e'],
): string {
  const p = specPath.replace(/\\/g, '/');
  let rel = p;
  for (const r of roots) {
    if (p.startsWith(`${r}/`)) {
      rel = p.slice(r.length + 1);
      break;
    }
  }
  const parts = rel.split('/');
  if (parts.length > 1 && parts[0]) return parts[0].toLowerCase();
  return (parts[0] ?? p).replace(SPEC_RE, '').toLowerCase();
}

/** The default mapping, derived from the E2E folder structure: one area per spec file or folder, matched by name. */
export function deriveE2eAreas(specFiles: readonly string[]): E2eArea[] {
  const byName = new Map<string, string[]>();
  for (const f of specFiles) {
    if (!SPEC_RE.test(f)) continue;
    const name = areaNameOfSpec(f);
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  return [...byName.entries()].map(([name, specs]) => ({ name, paths: [], specs }));
}

export interface E2eSelection {
  /** `areas`: the specs of the matched areas; `core`/`all`: nothing matched, the fallback applies. */
  mode: 'areas' | 'core' | 'all';
  areas: string[];
  specs: string[];
  /** Why, in one line for the tester's prompt. */
  reason: string;
}

/**
 * Which E2E specs a card needs: the areas its changed paths map to (explicit `paths` globs first, then the default name
 * match: every word of an area name appears in the path), plus the areas the planner named in `hint` and the mapping's
 * `always` specs. Nothing matched: the core specs, or all of them when there are none (or the mapping says `all`).
 */
export function selectE2eSpecs(i: {
  changedPaths: readonly string[];
  mapping?: E2eAreaMap | null;
  specFiles?: readonly string[];
  hint?: string;
}): E2eSelection {
  const mapping = E2eAreaMapSchema.parse(i.mapping ?? {});
  const derived = deriveE2eAreas(i.specFiles ?? []);
  // explicit areas win over a derived one of the same name; derived areas fill in the rest
  const explicit = new Set(mapping.areas.map((a) => a.name.toLowerCase()));
  const areas: E2eArea[] = [...mapping.areas, ...derived.filter((d) => !explicit.has(d.name.toLowerCase()))];
  const hit = new Set<string>();
  const globs = areas.map((a) => ({ a, res: a.paths.map(globToRegExp) }));
  const hintTokens = new Set(tokensOf(i.hint ?? ''));
  for (const p of i.changedPaths) {
    const norm = p.replace(/\\/g, '/');
    const pathTokens = new Set(tokensOf(norm.replace(SPEC_RE, '')));
    for (const { a, res } of globs) {
      if (CORE_NAMES.has(a.name.toLowerCase())) continue;
      if (res.some((re) => re.test(norm))) hit.add(a.name);
      else if (res.length === 0 || !explicit.has(a.name.toLowerCase())) {
        const t = tokensOf(a.name);
        if (t.length > 0 && t.every((x) => pathTokens.has(x))) hit.add(a.name);
      }
    }
  }
  for (const a of areas) {
    if (CORE_NAMES.has(a.name.toLowerCase())) continue;
    const t = tokensOf(a.name);
    if (t.length > 0 && t.every((x) => hintTokens.has(x))) hit.add(a.name);
  }
  const specsOf = (names: Iterable<string>): string[] => {
    const want = new Set([...names].map((n) => n.toLowerCase()));
    return [...new Set(areas.filter((a) => want.has(a.name.toLowerCase())).flatMap((a) => a.specs))];
  };
  const always = mapping.always;
  if (hit.size > 0) {
    const names = [...hit];
    return {
      mode: 'areas',
      areas: names,
      specs: [...new Set([...specsOf(names), ...always])],
      reason: `the changed files belong to the area${names.length === 1 ? '' : 's'} ${names.join(', ')}`,
    };
  }
  const core = areas.filter((a) => CORE_NAMES.has(a.name.toLowerCase())).map((a) => a.name);
  if (mapping.fallback === 'core' && (core.length > 0 || always.length > 0))
    return {
      mode: 'core',
      areas: core,
      specs: [...new Set([...specsOf(core), ...always])],
      reason: 'no area matched the changed files: the core specs run',
    };
  return {
    mode: 'all',
    areas: [],
    specs: [],
    reason:
      mapping.fallback === 'all'
        ? 'no area matched the changed files and the mapping says to run everything'
        : 'no area matched the changed files and the project has no core specs: run the whole E2E suite',
  };
}
