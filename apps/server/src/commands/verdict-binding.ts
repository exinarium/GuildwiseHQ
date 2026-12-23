import {
  type ApprovalDiffWire,
  CHANGED_PATHS_MAX,
  classifyChangedPaths,
  classifyForTest,
  hasReviewVerdict,
  isClassicVerdictWorkflow,
  isLeanTeamWorkflow,
  pathListText,
  streamId,
} from '@aom/shared';
import { loadWorkflowById } from '../catalogue/loader.ts';
import { one, type Queryable, type Row } from '../db/sql.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';

/** A verdict at a head move: kept (with the paths that changed) or lapsed (with the paths or the reason that decided it). */
export type VerdictCarry =
  | { kept: true; from: string; paths: string[] }
  | { kept: false; from: string; codePaths: string[]; reason?: string };

const sha8 = (sha: string) => sha.slice(0, 8);

/**
 * The shared fail-closed carry decision: the runner's diff must be for exactly `from`→`headSha`, readable and complete,
 * and `blocking` must find nothing in it. Anything unknown lapses the verdict.
 */
export function carryBy(
  i: { from: string; headSha: string; diff: ApprovalDiffWire | undefined },
  blocking: (paths: readonly string[]) => string[],
): VerdictCarry {
  const lapse = (reason: string): VerdictCarry => ({ kept: false, from: i.from, codePaths: [], reason });
  const { diff } = i;
  if (!diff)
    return lapse('the runner did not report the changed paths (update the runner on this workstation)');
  if (diff.error)
    return lapse(`the changes since ${sha8(i.from)} could not be read: ${diff.error}`.slice(0, 500));
  if (diff.from !== i.from || diff.to !== i.headSha) return lapse('the runner compared other commits');
  if (diff.truncated) return lapse(`more than ${CHANGED_PATHS_MAX} paths changed`);
  const found = blocking(diff.paths);
  if (found.length > 0) return { kept: false, from: i.from, codePaths: found };
  return { kept: true, from: i.from, paths: diff.paths };
}

/** Review verdict: kept only when no code path changed since `reviewedSha` (tests, docs, changelog, what's-new may). */
export function reviewCarry(i: {
  reviewedSha: string;
  headSha: string;
  diff: ApprovalDiffWire | undefined;
  e2eGlobs: readonly string[];
}): VerdictCarry {
  return carryBy(
    { from: i.reviewedSha, headSha: i.headSha, diff: i.diff },
    (paths) => classifyChangedPaths(paths, i.e2eGlobs).code,
  );
}

/** Test verdict: kept only when docs, changelog or what's-new alone changed since `testedSha` (a test change lapses it). */
export function testCarry(i: {
  testedSha: string;
  headSha: string;
  diff: ApprovalDiffWire | undefined;
  e2eGlobs: readonly string[];
}): VerdictCarry {
  return carryBy(
    { from: i.testedSha, headSha: i.headSha, diff: i.diff },
    (paths) => classifyForTest(paths, i.e2eGlobs).blocking,
  );
}

/**
 * A test pass the tester's own commits moved: the passing test shift reported `testedHeadSha`, and its spec commits
 * reach the branch after the pass. The pass is kept when the branch is at exactly that commit and the readable,
 * complete diff since the tested commit holds no code (tests and documents only). Any other head (a later commit by
 * anyone), a code path or an unreadable diff leaves `carry` as it is, so the pass lapses.
 */
export function testerCommitCarry(
  carry: VerdictCarry,
  i: {
    testedHeadSha: string | null;
    headSha: string;
    diff: ApprovalDiffWire | undefined;
    e2eGlobs: readonly string[];
  },
): VerdictCarry {
  if (carry.kept || carry.reason || !i.testedHeadSha || i.testedHeadSha !== i.headSha) return carry;
  const atReportedHead = carryBy(
    { from: carry.from, headSha: i.headSha, diff: i.diff },
    (paths) => classifyChangedPaths(paths, i.e2eGlobs).code,
  );
  return atReportedHead.kept ? atReportedHead : carry;
}

export type VerdictLapse = { verdict: 'review' | 'test'; boundSha: string; actualSha: string };

/**
 * The gate: do the review and test verdicts still hold for the card's head? A pure commit comparison (a carried-over
 * verdict was re-pinned to the new head when the move was observed). Null when they hold or nothing is tracked.
 */
export function verdictLapse(card: Row): VerdictLapse | null {
  const head = card.head_sha as string | null;
  if (!head) return null; // no head recorded yet (a classic card before its first shift since head tracking): see landingCheck
  const reviewed = card.reviewed_sha as string | null;
  if (reviewed && reviewed !== head) return { verdict: 'review', boundSha: reviewed, actualSha: head };
  const tested = card.tested_sha as string | null;
  if (tested && tested !== head) return { verdict: 'test', boundSha: tested, actualSha: head };
  return null;
}

/** The built-in stages after the review where a lapsed review or test verdict sends the card back. */
export const POST_REVIEW_STAGES: ReadonlySet<string> = new Set(['test', 'docs', 'finalize']);

/** How a card's landing is bound to its verdicts: classic (v1 to v5), lean team (v6 and later), or not at all. */
export type LandingBinding = 'classic' | 'lean' | 'none';

/**
 * The binding of a card's landing: `classic` on a classic workflow with verdicts, `lean` on a lean team workflow with a
 * review verdict, `none` for every other card (no workflow, an investigation-only card, a workflow with no verdicts).
 */
export async function landingBinding(db: Queryable, card: Row): Promise<LandingBinding> {
  if (!card.workflow_version_id) return 'none';
  // An investigation-only card has a report, never a review commit: there is nothing to bind a landing to.
  if (card.investigation_only === true) return 'none';
  const wf = await loadWorkflowById(db, card.workflow_version_id as string);
  if (!wf) return 'none';
  if (isClassicVerdictWorkflow(wf.definition)) return 'classic';
  // lean: only when the workflow has a review verdict to bind to (a variant without a review is never refused for it)
  return isLeanTeamWorkflow(wf.definition) && hasReviewVerdict(wf.definition) ? 'lean' : 'none';
}

/** Is the card on a classic workflow whose verdicts are bound to a commit (code v1 to v5 and variants on them)? */
export async function classicBound(db: Queryable, card: Row): Promise<boolean> {
  return (await landingBinding(db, card)) === 'classic';
}

/**
 * Must the card branch stay at the reviewed commit before this stage's work (no rebase onto the base)? True for a
 * classic card past its review that has a review verdict: a rebase would bring the base's code into the head and lapse
 * the review at the next shift. The landing itself still rebases. Lean stages say so in their own definition.
 */
export async function keepsReviewedCommit(db: Queryable, card: Row): Promise<boolean> {
  if (!card.reviewed_sha || !POST_REVIEW_STAGES.has(card.stage as string)) return false;
  return classicBound(db, card);
}

/**
 * What a landing gate may do with the card: land (`ok`, with the one commit the runner may land when it is set), send
 * it back (`lapsed`), or refuse (`unbound`: there is no commit at all to bind the landing to).
 */
export type LandingCheck =
  | { kind: 'ok'; expectedSha?: string }
  | { kind: 'lapsed'; lapse: VerdictLapse; unbound?: true; unreviewed?: true }
  | { kind: 'unbound' };

/**
 * The landing gate. Every card: `verdictLapse`. No binding: nothing more. Lean team: a head with no reviewed commit (the
 * review lapsed, or the owner moved the card past it by hand) is sent back to be reviewed again; otherwise it lands
 * (the expected commit follows from the build evidence). Classic: it fails closed when the review recorded no commit; a
 * card with no recorded head yet (no shift since head tracking) lands only the reviewed commit, and lapses when the
 * tests ran at another commit than the review.
 */
export function landingCheck(card: Row, binding: LandingBinding): LandingCheck {
  const lapse = verdictLapse(card);
  if (lapse) return { kind: 'lapsed', lapse };
  if (binding === 'none') return { kind: 'ok' };
  if (binding === 'lean') {
    const head = card.head_sha as string | null;
    if (head && !card.reviewed_sha)
      return {
        kind: 'lapsed',
        lapse: { verdict: 'review', boundSha: head, actualSha: head },
        unreviewed: true,
      };
    return { kind: 'ok' };
  }
  const head = card.head_sha as string | null;
  const reviewed = card.reviewed_sha as string | null;
  const tested = card.tested_sha as string | null;
  if (head) {
    if (!reviewed)
      return { kind: 'lapsed', lapse: { verdict: 'review', boundSha: head, actualSha: head }, unbound: true };
    return { kind: 'ok', expectedSha: head };
  }
  if (!reviewed) {
    if (!tested) return { kind: 'unbound' };
    return {
      kind: 'lapsed',
      lapse: { verdict: 'review', boundSha: tested, actualSha: tested },
      unbound: true,
    };
  }
  if (tested && tested !== reviewed)
    return { kind: 'lapsed', lapse: { verdict: 'review', boundSha: reviewed, actualSha: tested } };
  return { kind: 'ok', expectedSha: reviewed };
}

/** The events that send back a card whose landing check lapsed (`verdictLapsedEvents`, worded for an unbound review). */
export function landingLapseEvents(
  db: Queryable,
  card: Row,
  check: Extract<LandingCheck, { kind: 'lapsed' }>,
): Promise<AppendInput[]> {
  return verdictLapsedEvents(
    db,
    card,
    check.lapse,
    check.unbound
      ? { unbound: true, reason: 'the review recorded no commit' }
      : check.unreviewed
        ? { unreviewed: true, reason: UNREVIEWED_REASON }
        : undefined,
  );
}

/** Why a lean card with a head and no reviewed commit did not land (`EvidenceLapsed.reason`). */
export const UNREVIEWED_REASON = 'no review approval for the current commit';

/** The refusal when a classic card has no commit at all to bind its landing to (hand-moved, no verdict history). */
export const unboundLandingText = (ref: string) =>
  `The review of ${ref} recorded no commit, so nothing can be bound to the code that would merge and nothing was merged. Move the card back to Review so it is reviewed again.`;

/** Where a lapsed test pass goes: the test deploy step when the workflow has it, else Test. */
export async function testRetryStage(db: Queryable, card: Row): Promise<string> {
  const deploy = await one(
    db,
    `SELECT 1 FROM workflow_stages WHERE workflow_version_id=$1 AND stage_id='test_deploy'`,
    [card.workflow_version_id],
  );
  return deploy ? 'test_deploy' : 'test';
}

/**
 * The events that send a card whose verdict lapsed back: a lapsed review to Build (fresh evidence and a new review), a
 * lapsed test pass to be tested again. Each says why in the card thread. The caller appends them.
 */
export async function verdictLapsedEvents(
  db: Queryable,
  card: Row,
  lapse: VerdictLapse,
  cause?: { codePaths?: string[]; reason?: string; unbound?: boolean; unreviewed?: boolean },
): Promise<AppendInput[]> {
  const scope = projectScope(card.org_id, card.project_id);
  const codePaths = cause?.codePaths?.slice(0, 50) ?? [];
  const reason = cause?.reason?.slice(0, 500);
  const why = codePaths.length
    ? ` Changed since then: ${pathListText(codePaths)}.`
    : reason
      ? ` The changes could not be judged, so the verdict lapsed: ${reason}.`
      : '';
  const at = `${card.ref} is at ${lapse.actualSha.slice(0, 10)}`;
  if (lapse.verdict === 'review')
    return [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'EvidenceLapsed',
          payload: {
            cardId: card.id,
            stage: card.stage,
            expectedSha: lapse.boundSha,
            actualSha: lapse.actualSha,
            verdict: 'review',
            ...(codePaths.length ? { codePaths } : {}),
            ...(reason ? { reason } : {}),
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        cause?.unbound
          ? `The review of ${card.ref} recorded no commit, so it cannot be bound to the code that would merge and nothing was merged. The card goes back to Build for fresh evidence and a new review.`
          : cause?.unreviewed
            ? `${card.ref} has no review approval for its current commit ${lapse.actualSha.slice(0, 10)} (the review lapsed or the card was moved past it by hand), so nothing was merged. The card goes back to Build for fresh evidence and a new review.`
            : `The review approved ${lapse.boundSha.slice(0, 10)} but ${at} now: the code changed after the review, so the approval no longer counts and nothing was merged. The card goes back to Build for fresh evidence and a new review.${why}`,
      ),
    ];
  const toStage = await testRetryStage(db, card);
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'TestPassLapsed',
        payload: {
          cardId: card.id,
          testedSha: lapse.boundSha,
          actualSha: lapse.actualSha,
          fromStage: card.stage,
          toStage,
          ...(codePaths.length ? { paths: codePaths } : {}),
          ...(reason ? { reason } : {}),
        },
      },
      actor: SYSTEM_ACTOR,
      scope,
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `The tests passed at ${lapse.boundSha.slice(0, 10)} but ${at} now: the tests changed after the test pass, so it no longer counts and nothing was merged. The card goes back to be tested at the new commit.${why}`,
    ),
  ];
}
