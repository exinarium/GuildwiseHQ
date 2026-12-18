import {
  type ApprovalDiffWire,
  CHANGED_PATHS_MAX,
  classifyChangedPaths,
  classifyForTest,
  pathListText,
  streamId,
} from '@aom/shared';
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
  if (!head) return null; // classic workflows track no head
  const reviewed = card.reviewed_sha as string | null;
  if (reviewed && reviewed !== head) return { verdict: 'review', boundSha: reviewed, actualSha: head };
  const tested = card.tested_sha as string | null;
  if (tested && tested !== head) return { verdict: 'test', boundSha: tested, actualSha: head };
  return null;
}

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
  cause?: { codePaths?: string[]; reason?: string },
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
        `The review approved ${lapse.boundSha.slice(0, 10)} but ${at} now: the code changed after the review, so the approval no longer counts and nothing was merged. The card goes back to Build for fresh evidence and a new review.${why}`,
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
