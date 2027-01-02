import { z } from 'zod';
import { StoredCompletionAction, TestEvidence } from '../cards/types.ts';
import { ForgeKindSchema } from '../forge/index.ts';
import { CommitAsSchema } from '../repo/commit-identity.ts';
import { PostAsPlanSchema } from '../repo/post-as.ts';
import { RebaseErrorInfoSchema } from '../repo/rebase-error.ts';
import { globToRegExp } from '../workflows/high-risk.ts';

export * from './suite-batches.ts';
export * from './suite-job.ts';
export * from './suite-report.ts';
export * from './test-file-results.ts';

/**
 * M4 contract shared by the server and the runner: the `finalize.execute` runner command, the tester environment
 * check and the constants of the bug loop (docs/ARCHITECTURE.md sections 5.2, 9.5, 13.5, 13.6 and 24).
 */

/** Minutes E2E work may wait with every tester busy before the bottleneck alert appears (section 9.5). */
export const TESTER_BOTTLENECK_MINUTES = 5;

/** A suite flaky this many times within `FLAKY_WINDOW_DAYS` raises a desk notice for the project. */
export const FLAKY_NOTICE_COUNT = 3;
export const FLAKY_WINDOW_DAYS = 7;

/** Desk `subkind` values M4 introduces. */
export const DESK_SUBKIND = {
  /** Ada's backlog triage left items for the owner: do what she suggests, or keep them open (a question). */
  backlogTriage: 'backlog_triage',
  largeMerge: 'large_merge',
  /** Finalize would skip a required requirement: the owner decides to finish anyway or keep the card open. */
  requirementGap: 'requirement_gap',
  testerBottleneck: 'tester_bottleneck',
  testEnvironment: 'test_environment',
  /** The runner never confirmed a stop (even after a re-send): the server ended the environment. One item per environment. */
  runStopTimeout: 'run_stop_timeout',
  /** A suite that failed and passed again (flaky) three times in seven days: a notice per project and suite. */
  flakySuite: 'flaky_suite',
  /** Containers a DevOps request left behind, kept past expiry, or old and unlabelled: one item per workstation. */
  leftoverContainers: 'leftover_containers',
  /** A handoff check produced no verdict (error or timeout) twice in a row on a project: one alert per project and check. */
  handoffCheckBroken: 'handoff_check_broken',
  /** A handoff check timed out while the workstation was overloaded (an environment problem): one alert per workstation. */
  machineOverloaded: 'machine_overloaded',
  bugReported: 'bug_reported',
  /** A clone on a workstation where git fails (for example an empty `.git/commondir`) stayed broken for minutes: one item per clone. */
  brokenClone: 'broken_clone',
  /** A suite or regression run found the target app on another commit than the one it tests: no bug was filed. */
  regressionTargetMismatch: 'regression_target_mismatch',
  /** The regression loop stopped (redeploy failed, no DevOps engineer, cap, ...) or a rerun went green. */
  regressionLoop: 'regression_loop',
  finalizeFailed: 'finalize_failed',
  prNotice: 'pr_notice',
  savedWork: 'saved_work',
  /**
   * gate-fixes-4 R7: repository hygiene did not push a working branch tip the runner did not make or record (NOT
   * PUSHED). One item per repository, branch and sha (`subject_key` `not_pushed:<repoId>:<branch>:<sha>`).
   */
  notPushed: 'not_pushed',
  /** Repository hygiene removed branches of finished cards (a notice, one per run). */
  branchCleanup: 'branch_cleanup',
  /**
   * Routine housekeeping left a worktree or branch it could not remove safely and no DevOps engineer could take it. One
   * pinned item per repository, rule and path or branch (`subject_key` `housekeeping:<repoId>:<rule>:<path|branch>`).
   */
  housekeepingSkipped: 'housekeeping_skipped',
  /** Routine housekeeping failed three runs in a row on a workstation (`subject_key` `housekeeping_failing:<ws>`). */
  housekeepingFailing: 'housekeeping_failing',
  outbound: 'outbound',
  outboundFailed: 'outbound_failed',
  repoCreate: 'repo_create',
  repoCreateFailed: 'repo_create_failed',
  /** The release commit of a Ship release stopped at a step (Retry or Dismiss). */
  releaseFailed: 'release_failed',
  /** The release commit of a Ship release is on the working branch (a notice). */
  releaseCommitted: 'release_committed',
  releasePublished: 'release_published',
  loopBackoff: 'loop_backoff',
  /** A card failed `LOOP_PARK_FAILURES` shifts in one loop-breaker episode: it is parked on one blocking item (S4 hook). */
  loopParked: 'loop_parked',
  /** The same question asked again on the same card and stage with nothing changed: the card is parked (one item). */
  repeatQuestion: 'repeat_question',
  /** An environment problem a card asked about (a broken test database, a full disk): one question per problem. */
  environmentProblem: 'environment_problem',
  /** The same question was answered and asked again `SERIAL_REPEAT.parkAt` times with nothing changed: the card is parked (one item). */
  repeatLoop: 'repeat_loop',
  /** A card used its budget of passes, rounds or shifts: the architect arbitrates, then the owner. */
  stopLoss: 'stop_loss',
  /** The tester failed a card again after its bug card was cancelled, or keeps asking for rework: the CEO decides (one item). */
  testerLoop: 'tester_loop',
  /** D5: a project environment needs access or failed on a workstation. */
  environmentAttention: 'environment_attention',
  /**
   * uat-runner-fixes-3: a project repository has no commit yet, so no card can start there. One item per repository with a
   * one-click "Create the first commit on <branch>" (`data`: projectId, repoId, workstationId, branch).
   */
  repoEmpty: 'repo_empty',
  /**
   * uat-runner-fixes-3 Rework 2: the runner refused a DevOps shift's change in a card worktree and could not undo all of it
   * (prior uncommitted work, ignored files that existed before, nothing could be kept): the owner checks by hand.
   */
  devopsCardWorktree: 'devops_card_worktree',
  /** A20: DevOps cannot work on a workstation (grant or box setup missing); its requests are parked. */
  devopsParked: 'devops_parked',
  /** G-Q2: DevOps is trying to resolve a rebase/merge conflict (a notice). */
  conflictAttempt: 'conflict_attempt',
  /** The runner set a DevOps conflict resolution aside (a check failed or a guard tripped); it names the quarantine branch. */
  conflictSetAside: 'conflict_set_aside',
  /** G-Q2: two DevOps attempts failed; the conflict needs a person. */
  conflictUnresolved: 'conflict_unresolved',
  /** The latest main branch could not be merged into the working branch before a build (a notice). */
  mainMergeSkipped: 'main_merge_skipped',
  mainBranchUnset: 'main_branch_unset',
  /** Backlog #65: no commit identity is set for a project on a workstation, so the runner refuses to commit (an alert). */
  noCommitIdentity: 'no_commit_identity',
  /** A project's selected app could not be used on a workstation, so its shift stopped instead of committing as anyone else. */
  appIdentityFailed: 'app_identity_failed',
  /** The runtime's login (Claude Code `/login`) expired on a workstation; cleared when it works again (a notice). */
  claudeAuthExpired: 'claude_auth_expired',
  /** easy-runner-setup: a step that waits on the workstation, with its copy-paste command (`data.command`). No mail. */
  workstationLocalStep: 'workstation_local_step',
  /** A24: something a workstation holds until its owner approves it there (or with a passkey). One item per hold. */
  workstationHold: 'workstation_hold',
  /** A workstation's disk is low (under its warning limit): one notice per low-disk episode, closed once there is room. */
  workstationLowDisk: 'workstation_low_disk',
  /** easy-runner-setup: the approvals page on the workstation could not start (another program uses its port). */
  workstationWindowError: 'workstation_window_error',
  /** The runner's role smoke test failed for a role on a workstation: that role gets no work there (an alert). */
  roleSmokeFailed: 'role_smoke_failed',
  /** The model usage limit (Claude subscription) was hit on a workstation; cleared when work can resume (a notice, backlog #73). */
  claudeUsageLimit: 'claude_usage_limit',
  /** A plugin MCP server granted to a project needs sign-in on a workstation; cleared when signed in (a notice). */
  mcpNeedsSignIn: 'mcp_needs_sign_in',
  /** Investigate & design is switched on for a project but no architect is hired (a notice). */
  noArchitect: 'no_architect',
  /** A sub-workflow stage could not start its child card; the parent card is blocked until the manager looks (an alert). */
  subworkflowRefused: 'subworkflow_refused',
  /** A journey step could not start or no handoff matched; the instance is stuck until the manager looks (an alert). */
  journeyStepRefused: 'journey_step_refused',
  /** A journey gate waits for an approver (a question). */
  journeyGate: 'journey_gate',
  /** A Send a message step waits for a person to read the message and send it (a question). */
  journeyMessageReview: 'journey_message_review',
  /** Send a message steps reached a limit; one per limit and window (a notice). */
  journeyMessageLimit: 'journey_message_limit',
  /** The server stopped while it was sending a message: it may have gone out and is not sent again (an alert). */
  journeyMessageUnknown: 'journey_message_unknown',
  /** A journey wait timed out and asks what to do (a question). */
  journeyWaitEscalated: 'journey_wait_escalated',
  /** A journey wait has a personal form link to pass on (a task). */
  journeyWaitLink: 'journey_wait_link',
  /** The firm's runner came back and a client was sent a secure link (one per case, an alert). */
  formOfflineLink: 'form_offline_link',
  /** A client's secure link could not be sent (hold ran out, mail failed, key unreadable) or expired unused. */
  formOfflineHoldExpired: 'form_offline_hold_expired',
  /** A public form submission was saved but its PDF copy could not be made (one per submission, an alert). */
  formPdfMissing: 'form_pdf_missing',
  /** Public form submissions are held: the hourly start limit of the form was reached (one per form, a notice). */
  formStartHeld: 'form_start_held',
  /** Public form submissions started nothing: the member who set the link left, or the journey or workflow is off. */
  formStartRefused: 'form_start_refused',
  /** Manual QA (docs/design/manual-qa.md): a finished card waits for the person who started it to test it. */
  manualQa: 'manual_qa',
  /** A card waits at an approval step (workflow `human` step with purpose approval). */
  approvalStep: 'approval_step',
} as const;

/** Automatic reruns of the regression loop per chain (so at most 1 + 3 runs) before it stops and asks a person. */
export const REGRESSION_LOOP_MAX_RERUNS = 3;

/** Card origins whose card is a suite (full E2E suite or regression run) rather than a feature under test. */
export const SUITE_ORIGINS = ['full_suite', 'regression'] as const;
export const isSuiteOrigin = (origin: string | null | undefined): boolean =>
  origin === 'full_suite' || origin === 'regression';
/** A suite card (full E2E suite or regression run). A bug card spawned by one keeps the origin for lineage but is not a suite. */
export const isSuiteCard = (
  cardType: string | null | undefined,
  origin: string | null | undefined,
): boolean => cardType === 'regression' && isSuiteOrigin(origin);

/** Payload of the `finalize.execute` runner command. The runner executes the completion action (no agent involved). */
export const FinalizeExecutePayloadSchema = z.object({
  cardId: z.uuid(),
  ref: z.string(),
  title: z.string(),
  projectKey: z.string(),
  /** Keeps worktree directories of same-keyed projects (other organizations) apart; absent in old commands. */
  projectId: z.uuid().optional(),
  action: StoredCompletionAction,
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  baseBranch: z.string(),
  branchName: z.string(),
  /** Where the card's worktree lives on the workstation (null when unknown: the runner recreates it). */
  worktreePath: z.string().nullable(),
  /**
   * Pull request branch name on the git host: the runner pushes `<local branch>:<remote name>`. `remoteBranch` is a name
   * pushed earlier (rework updates the same branch and pull request); otherwise `<prBranchPrefix>/<ticket>`, with
   * `-2`, `-3` when origin already has it. Absent (old servers): the local branch name is used.
   */
  prBranchPrefix: z.string().optional(),
  /** The ticket part of the PR branch name (`ABC-1`, `web-12`; the card ref for a non-intake card). */
  ticket: z.string().optional(),
  /** The card's work reference: the client ticket (`ABC-1`, `acme/web#12`). Sent only with `isClientRef`. */
  workRef: z.string().optional(),
  /** `workRef` is the client's ticket: titles use it, and the runner refuses commits that carry the internal ref. */
  isClientRef: z.boolean().optional(),
  remoteBranch: z.string().optional(),
  prTitle: z.string().optional(),
  prBody: z.string().optional(),
  /** The git provider chosen on the repository (absent: detected from the remote URL). */
  forge: ForgeKindSchema.optional(),
  /** The project's "Commit as" setting (absent: the clone's or the workstation's git identity). */
  commitAs: CommitAsSchema.nullable().optional(),
  /** The project's post-as plan per repository; absent when the project has no app selected. */
  postAs: PostAsPlanSchema.optional(),
  /**
   * lean team: the commit the review and the owner approval were for. The runner refuses to land a branch that is at another
   * commit (before its own rebase onto the working branch); absent: no check.
   */
  expectedSha: z.string().max(64).optional(),
  /**
   * The card is built on another card's branch (build ahead) and not yet moved onto the working branch: the runner
   * refuses to land it (the server never sends it; defence in depth).
   */
  stack: z.object({ baseCardRef: z.string(), baseSha: z.string().max(64) }).optional(),
  /**
   * Commits of a cancelled card the card branch was built on: the runner refuses to land a branch that still carries one
   * (the branch is rebuilt without it first).
   */
  excludedCommits: z
    .array(z.object({ sha: z.string().regex(/^[0-9a-f]{7,64}$/), ref: z.string() }))
    .optional(),
});
export type FinalizeExecutePayload = z.infer<typeof FinalizeExecutePayloadSchema>;

/** `command.result.result` of `finalize.execute`. Expected failures set `ok: false` with `error` or `conflict`. */
export const FinalizeResultSchema = z.object({
  ok: z.boolean(),
  action: StoredCompletionAction,
  mergeCommit: z.string().optional(),
  prUrl: z.string().optional(),
  pushedBranch: z.string().optional(),
  /** E.g. `gh` was not available: the branch was pushed and the manager opens the PR by hand. */
  notice: z.string().optional(),
  /** The working branch is protected: the change went out as a pull request instead of a merge (`action` is then `pr`). */
  protectedBranch: z.boolean().optional(),
  /** The pre-finalize rebase conflicted (card goes to Rework, no agent resolves it). */
  conflict: z.boolean().optional(),
  /** lean team: the branch was at another commit than `expectedSha`; nothing was landed. */
  headMoved: z.boolean().optional(),
  headSha: z.string().optional(),
  conflictedFiles: z.array(z.string()).optional(),
  error: z.string().optional(),
  /**
   * The pre-finalize rebase failed for a reason other than a conflict (with `ok: false`, never with `conflict`): the base
   * ref, the git command, its exit code and git's message. Optional: an older server strips it and shows `error`.
   */
  rebaseError: RebaseErrorInfoSchema.optional(),
  /** An intake card's commits name its internal ref (with `ok: false`): nothing was pushed, merged or opened. */
  internalRef: z
    .object({
      ref: z.string(),
      workRef: z.string(),
      commits: z.array(z.object({ sha: z.string().max(64), subject: z.string().max(200) })).max(50),
    })
    .optional(),
});
export type FinalizeResult = z.infer<typeof FinalizeResultSchema>;

/** Data of the `fail` outcome of a tester: the bug that becomes a child card (or a standalone bug after finalize). */
export const TestFailDataSchema = TestEvidence.extend({ title: z.string().min(1).max(300) });
export type TestFailData = z.infer<typeof TestFailDataSchema>;

/** Bug card description assembled from a tester's failure report. */
export function bugDescription(input: { note: string; evidence: TestEvidence; parentRef?: string }): string {
  const lines: string[] = [];
  if (input.parentRef) lines.push(`Found while testing ${input.parentRef}.`, '');
  lines.push(input.note.trim());
  if (input.evidence.summary.trim() && input.evidence.summary.trim() !== input.note.trim())
    lines.push('', `Evidence: ${input.evidence.summary.trim()}`);
  if (input.evidence.commands.length)
    lines.push('', 'Commands:', ...input.evidence.commands.map((c) => `- ${c}`));
  if (input.evidence.outputExcerpt.trim()) lines.push('', 'Output:', input.evidence.outputExcerpt.trim());
  return lines.join('\n');
}

/** The failure output a tester reports is cut at this many characters (the runner's `aom test fail`, the rework note). */
export const TEST_FAIL_OUTPUT_MAX = 4000;
/** The whole rework note that a failed test puts on the card is cut at this many characters. */
export const TEST_REWORK_NOTE_MAX = 12000;

export interface TestReworkSuite {
  suite: string;
  kind: string | null;
  status: string;
  passed: number;
  failed: number;
  skipped: number;
  failures: string[];
}

/**
 * The rework note of a card whose test failed: what the builder needs to reproduce and fix it. Carries the tester's
 * notes, the suites that did not pass with their failing test names, the tested commit, the repro commands and the
 * output (first TEST_FAIL_OUTPUT_MAX characters).
 */
export function testReworkNote(i: {
  ref: string;
  title: string;
  note: string;
  evidence: TestEvidence;
  testedSha: string | null;
  suites: TestReworkSuite[];
}): string {
  const lines: string[] = [
    `Test failed on ${i.ref} at commit ${i.testedSha ? i.testedSha.slice(0, 12) : 'unknown'}: ${i.title}`,
  ];
  const note = i.note.trim();
  if (note) lines.push('', 'Tester notes:', note);
  const summary = i.evidence.summary.trim();
  if (summary && summary !== note) lines.push('', `Evidence: ${summary}`);
  const bad = i.suites.filter((s) => s.status !== 'passed');
  if (bad.length) {
    lines.push('', 'Suites:');
    for (const s of bad) {
      lines.push(
        `- ${s.suite}${s.kind ? ` (${s.kind})` : ''}: ${s.status}, ${s.failed} failed / ${s.passed} passed / ${s.skipped} skipped`,
      );
      for (const f of s.failures) lines.push(`  - ${f}`);
    }
  }
  if (i.evidence.commands.length)
    lines.push('', 'Repro commands:', ...i.evidence.commands.map((c) => `- ${c}`));
  const out = i.evidence.outputExcerpt.trim();
  if (out)
    lines.push('', `Output (first ${TEST_FAIL_OUTPUT_MAX} characters):`, out.slice(0, TEST_FAIL_OUTPUT_MAX));
  return lines.join('\n').slice(0, TEST_REWORK_NOTE_MAX);
}

/** Loop breaker (docs/design/phases.md B0): failed shifts on one card within a window put the card in back-off. */
export const LOOP_BREAKER = { failures: 3, windowMinutes: 10, baseMinutes: 1, capMinutes: 60 } as const;

/**
 * Failures of one loop-breaker episode after which the card is parked (blocked on one desk item) instead of backing off
 * again: the dispatcher stops claiming it until a manager answers the item or moves the card back to the queue.
 */
export const LOOP_PARK_FAILURES = 10;

/** Back-off after the `failures`-th failed shift of an episode (3 -> 1 min, 4 -> 2 min, ... capped at 1 h). */
export function loopBackoffMinutes(failures: number): number {
  return Math.min(
    LOOP_BREAKER.capMinutes,
    LOOP_BREAKER.baseMinutes * 2 ** Math.max(0, failures - LOOP_BREAKER.failures),
  );
}

/** Consecutive tester reworks of one card with no new commit between them before the CEO is asked (`tester_loop`). */
export const TESTER_REWORK_CAP = 3;

/** All tester reworks of one card since its last test result or `tester_loop` answer, even when the branch moves between them. */
export const TESTER_TOTAL_REWORK_CAP = 6;

/** Option ids of a `tester_loop` question: each performs its action when the item is answered. */
export const TESTER_LOOP_OPTIONS = {
  builder: 'builder',
  tester: 'tester',
  cancel: 'cancel',
} as const;

const E2E_NOT_TEST_EXT = /\.(?:md|mdx|txt)$/i;
const E2E_MANIFEST =
  /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i;
const E2E_DATA_DIR =
  /(?:^|\/)(?:fixtures|__fixtures__|snapshots|__snapshots__|testdata|test-data|mocks|data|expected|golden|[^/]+-snapshots)\//i;
/** JSON files that configure a test runner (they select or skip specs): test content wherever they are. */
const E2E_RUNNER_CONFIG = /(?:^|\/)(?:cypress\.json|\.mocharc\.json|jest\.config\.json|\.detoxrc\.json)$/i;

/**
 * Is a path inside the E2E globs real test content (a spec or its support code: helpers, scripts, config, fixtures,
 * snapshots)? Docs (`*.md|mdx|txt`), `package.json` and lock files, and JSON configuration outside fixture or snapshot
 * folders (the help-video `screens.json`, `tsconfig.json`) are not: a builder may change them (BLOCKERS.md section 2).
 * Anything in a fixture, data or snapshot folder (a `.txt` text snapshot included) and a JSON test-runner config
 * (`cypress.json`, `.mocharc.json`, ...) is test content. Conservative: anything else counts as test content. The path is repository-relative, forward slashes.
 */
export function isE2eTestContent(path: string): boolean {
  const p = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  // fixtures and snapshots (a Playwright text snapshot is a .txt) and runner configs are always test content
  if (E2E_DATA_DIR.test(p) || E2E_RUNNER_CONFIG.test(p)) return true;
  if (E2E_NOT_TEST_EXT.test(p)) return false;
  if (E2E_MANIFEST.test(p)) return false;
  if (/\.json$/i.test(p)) return false;
  return true;
}

/**
 * The one rule that classifies a changed path as E2E test content: inside the project's E2E globs AND
 * `isE2eTestContent`. `inGlobs` compiles the globs (default `globToRegExp`; the runner passes picomatch). No globs: nothing
 * matches. Used by the builder guard, the builder's handoff checks and `e2eOnlyFailure`.
 */
export function e2eTestPathMatcher(
  globs: readonly string[],
  inGlobs?: (globs: readonly string[]) => (path: string) => boolean,
): (path: string) => boolean {
  if (globs.length === 0) return () => false;
  const within =
    inGlobs?.(globs) ??
    ((): ((path: string) => boolean) => {
      const res = globs.map((g) => globToRegExp(g));
      return (path) => res.some((re) => re.test(path));
    })();
  return (path) => within(path) && isE2eTestContent(path);
}

const PATH_TOKEN = /(?:[A-Za-z0-9_.@~-]*\/)+[A-Za-z0-9_.@-]+\.[A-Za-z0-9]{1,8}\b/g;

/**
 * Does a failure report (the tester's note, title and evidence summary and output) name only the project's E2E paths?
 * Then the work may be in the E2E spec or its fixtures, which only the tester may change (production: GWP-11). This is a
 * HINT shown in the `tester_loop` question: it never overrides the scope the tester reported.
 * Conservative: any path outside the E2E globs, or no path at all, is not an E2E-only failure.
 */
export function e2eOnlyFailure(
  text: string,
  e2eGlobs: readonly string[],
): { e2eOnly: boolean; paths: string[]; reason: string } {
  const none = { e2eOnly: false, paths: [] as string[] };
  if (e2eGlobs.length === 0) return { ...none, reason: 'the project has no E2E paths' };
  const matches = e2eTestPathMatcher(e2eGlobs);
  const clean = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
  const tokens = [...new Set(clean.match(PATH_TOKEN) ?? [])];
  const isE2e = (raw: string): boolean => {
    const path = raw.replace(/^(?:\.\/)+/, '');
    if (matches(path)) return true;
    if (!path.startsWith('/')) return false;
    // An absolute path (a worktree): any tail of it that is an E2E path.
    const parts = path.split('/').filter(Boolean);
    return parts.some((_, i) => matches(parts.slice(i).join('/')));
  };
  const e2e = tokens.filter(isE2e);
  const other = tokens.filter((t) => !isE2e(t));
  if (other.length > 0)
    return { e2eOnly: false, paths: e2e, reason: `it names a path outside the E2E paths: ${other[0]}` };
  if (e2e.length > 0)
    return { e2eOnly: true, paths: e2e, reason: `it names only E2E paths (${e2e.slice(0, 3).join(', ')})` };
  return { ...none, reason: 'it names no E2E path' };
}
