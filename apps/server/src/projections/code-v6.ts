import type { EventOf, EventType } from '@aom/shared';
import {
  appendE2eChange,
  e2eChangesOf,
  reopenE2eChanges,
  resolveE2eChange,
} from '../commands/e2e-changes.ts';
import { exec, one } from '../db/sql.ts';
import type { Projector, StoredEvent } from '../eventstore/types.ts';
import { mutateCard } from './util.ts';

const ev = <T extends EventType>(e: StoredEvent): EventOf<T> => e.event as EventOf<T>;

/** Lean Team v3, workflow lean team: groups, Card Brief, the commit a card is at, test deploy, owner approval policy. */
export const codeV6Projectors: Record<string, Projector> = {
  CardGroupSet: async (tx, e) => {
    const p = ev<'CardGroupSet'>(e).payload;
    await exec(tx, 'UPDATE cards SET group_id=$2, updated_at=$3 WHERE id=$1', [
      p.cardId,
      p.groupId,
      e.createdAt,
    ]);
  },

  CardBriefSet: async (tx, e) => {
    const p = ev<'CardBriefSet'>(e).payload;
    await exec(tx, 'UPDATE cards SET card_brief=$2, updated_at=$3 WHERE id=$1', [
      p.cardId,
      p.brief,
      e.createdAt,
    ]);
  },

  E2eChangeRequired: async (tx, e) => {
    const p = ev<'E2eChangeRequired'>(e).payload;
    const card = await one(tx, 'SELECT e2e_changes FROM cards WHERE id=$1', [p.cardId]);
    if (!card) return;
    await exec(tx, 'UPDATE cards SET e2e_changes=$2::jsonb, updated_at=$3 WHERE id=$1', [
      p.cardId,
      JSON.stringify(appendE2eChange(e2eChangesOf(card), p.entry)),
      e.createdAt,
    ]);
  },

  E2eChangeResolved: async (tx, e) => {
    const p = ev<'E2eChangeResolved'>(e).payload;
    const card = await one(tx, 'SELECT e2e_changes FROM cards WHERE id=$1', [p.cardId]);
    if (!card) return;
    await exec(tx, 'UPDATE cards SET e2e_changes=$2::jsonb, updated_at=$3 WHERE id=$1', [
      p.cardId,
      JSON.stringify(resolveE2eChange(e2eChangesOf(card), p)),
      e.createdAt,
    ]);
  },

  E2eChangesReopened: async (tx, e) => {
    const p = ev<'E2eChangesReopened'>(e).payload;
    const card = await one(tx, 'SELECT e2e_changes FROM cards WHERE id=$1', [p.cardId]);
    if (!card) return;
    await exec(tx, 'UPDATE cards SET e2e_changes=$2::jsonb, updated_at=$3 WHERE id=$1', [
      p.cardId,
      JSON.stringify(reopenE2eChanges(e2eChangesOf(card), p.entryIds)),
      e.createdAt,
    ]);
  },

  GroupBuilderAssigned: async (tx, e) => {
    const p = ev<'GroupBuilderAssigned'>(e).payload;
    await exec(
      tx,
      `INSERT INTO card_groups (project_id, group_id, builder_agent_id, last_card_id, until, assigned_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (project_id, group_id) DO UPDATE
         SET builder_agent_id=EXCLUDED.builder_agent_id, last_card_id=EXCLUDED.last_card_id,
             until=EXCLUDED.until, assigned_at=EXCLUDED.assigned_at`,
      [p.projectId, p.groupId, p.agentId, p.cardId, p.until, e.createdAt],
    );
  },

  GroupBuilderCleared: async (tx, e) => {
    const p = ev<'GroupBuilderCleared'>(e).payload;
    await exec(tx, 'DELETE FROM card_groups WHERE project_id=$1 AND group_id=$2', [p.projectId, p.groupId]);
  },

  // The branch is at another commit. A clean rebase (or a bug fix the card's own child made) carries the build evidence over
  // when it was bound to the commit the branch moved from.
  CardHeadObserved: async (tx, e) => {
    const p = ev<'CardHeadObserved'>(e).payload;
    const card = await one<{ head_sha: string | null; build_evidence: { sha?: string } | null }>(
      tx,
      'SELECT head_sha, build_evidence FROM cards WHERE id=$1',
      [p.cardId],
    );
    const from = p.from ?? card?.head_sha ?? null;
    // A clean rebase, a conflict that only merged and a documentation commit keep what was bound to the old commit.
    const carries = p.source === 'rebase' || p.source === 'conflict' || p.source === 'docs';
    // Events recorded with the review decision (changed paths) follow it for the build evidence; older ones the source.
    // A conflict resolution is read by the merge review itself, so its evidence follows the source as before.
    const carry = (p.review && p.source !== 'conflict' ? p.review.kept : carries) && !!from;
    const reviewCarry = !!p.review?.kept;
    const testCarry = !!p.test?.kept;
    // Events recorded with the owner's decision (changed paths) follow it; older events follow the source.
    const oa = p.ownerApproval;
    const ownerCarry = oa ? oa.kept : carry;
    const ownerFrom = oa ? oa.from : from;
    const cause =
      oa && !oa.kept
        ? JSON.stringify({
            lapseCause: {
              from: oa.from,
              to: p.sha,
              ...(oa.codePaths?.length ? { codePaths: oa.codePaths } : {}),
              ...(oa.reason ? { reason: oa.reason } : {}),
            },
          })
        : null;
    await exec(
      tx,
      `UPDATE cards SET head_sha=$2,
              build_evidence = CASE WHEN $3::boolean AND build_evidence->>'sha' = $4::text THEN build_evidence || jsonb_build_object('sha', $2::text, 'rebasedFrom', $4::text) ELSE build_evidence END,
              owner_approved_sha = CASE WHEN $6::boolean AND owner_approved_sha = $7::text THEN $2 ELSE owner_approved_sha END,
              approval = CASE WHEN $8::text IS NOT NULL THEN COALESCE(approval, '{}'::jsonb) || $8::jsonb ELSE approval END,
              reviewed_sha = CASE WHEN $9::boolean AND reviewed_sha = $10::text THEN $2 ELSE reviewed_sha END,
              tested_sha = CASE WHEN $11::boolean AND tested_sha = $12::text THEN $2 ELSE tested_sha END,
              updated_at=$5
        WHERE id=$1`,
      [
        p.cardId,
        p.sha,
        !!carry,
        from,
        e.createdAt,
        !!ownerCarry && !!ownerFrom,
        ownerFrom,
        cause,
        reviewCarry,
        p.review?.from ?? null,
        testCarry,
        p.test?.from ?? null,
      ],
    );
  },

  // Back to Build: the evidence no longer matches the code.
  EvidenceLapsed: async (tx, e) => {
    const p = ev<'EvidenceLapsed'>(e).payload;
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET stage='build', status='queued', queued_at=$2, updated_at=$2, rework_round = rework_round + 1,
                excluded_agent_ids='{}', review_approvals=0, build_evidence=NULL, head_sha=$3,
                reviewed_sha=NULL, tested_sha=NULL, tested_head_sha=NULL,
                finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
                claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                claimed_at=NULL, lease_expires_at=NULL
          WHERE id=$1`,
        [p.cardId, e.createdAt, p.actualSha],
      ),
    );
  },

  // The tests changed after the test pass: back to be tested at the new commit (the review still holds).
  TestPassLapsed: async (tx, e) => {
    const p = ev<'TestPassLapsed'>(e).payload;
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET stage=$4, status='queued', queued_at=$2, updated_at=$2, head_sha=$3,
                tested_sha=NULL, tested_head_sha=NULL, test_deploy_state=NULL, excluded_agent_ids='{}',
                finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
                claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                claimed_at=NULL, lease_expires_at=NULL
          WHERE id=$1`,
        [p.cardId, e.createdAt, p.actualSha, p.toStage],
      ),
    );
  },

  // The branch moved after the review (seen at Test deploy): back to Review at the present commit, with the resets of a
  // new review request. The build evidence moves to the new commit only when it was for the reviewed one (the same
  // carry as a clean rebase); otherwise the review refuses it.
  TestDeployReviewLapsed: async (tx, e) => {
    const p = ev<'TestDeployReviewLapsed'>(e).payload;
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET stage=$4, status='queued', queued_at=$2, updated_at=$2, head_sha=$3,
                build_evidence = CASE WHEN build_evidence->>'sha' = $5::text
                                      THEN build_evidence || jsonb_build_object('sha', $3::text, 'rebasedFrom', $5::text)
                                      ELSE build_evidence END,
                review_approvals=0, review_risk=NULL, reviewed_sha=NULL, tested_sha=NULL, tested_head_sha=NULL,
                test_deploy_state=NULL, owner_approval_required=NULL, owner_approval_reason=NULL, owner_approved_sha=NULL,
                merge_review=NULL, excluded_agent_ids='{}',
                finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
                claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                claimed_at=NULL, lease_expires_at=NULL
          WHERE id=$1`,
        [p.cardId, e.createdAt, p.actualSha, p.toStage, p.reviewedSha],
      ),
    );
  },

  // Finalize refused an intake card's commits that name its internal ref: back to Build; rewording moves the head, so
  // fresh evidence is due and the approvals no longer count.
  InternalRefInHistory: async (tx, e) => {
    const p = ev<'InternalRefInHistory'>(e).payload;
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET stage='build', status='queued', queued_at=$2, updated_at=$2, rework_round = rework_round + 1,
                excluded_agent_ids='{}', review_approvals=0, build_evidence=NULL,
                finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
                claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                claimed_at=NULL, lease_expires_at=NULL
          WHERE id=$1`,
        [p.cardId, e.createdAt],
      ),
    );
  },

  // The owner chose to keep the card open at the requirement gate: back to Build, like a refused history.
  RequirementGapKeptOpen: async (tx, e) => {
    const p = ev<'RequirementGapKeptOpen'>(e).payload;
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET stage='build', status='queued', queued_at=$2, updated_at=$2, rework_round = rework_round + 1,
                excluded_agent_ids='{}', review_approvals=0, build_evidence=NULL,
                finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
                claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                claimed_at=NULL, lease_expires_at=NULL
          WHERE id=$1`,
        [p.cardId, e.createdAt],
      ),
    );
  },

  // An 'only the order' dependency landed after the card was verified: back to Build to take the working branch and run
  // its checks, review and tests again. No rework round: nothing was wrong with the card.
  DependencyRecheckDue: async (tx, e) => {
    const p = ev<'DependencyRecheckDue'>(e).payload;
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET stage='build', status='queued', queued_at=$2, updated_at=$2,
                excluded_agent_ids='{}', review_approvals=0, build_evidence=NULL,
                finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
                claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                claimed_at=NULL, lease_expires_at=NULL
          WHERE id=$1`,
        [p.cardId, e.createdAt],
      ),
    );
  },

  // The approval was for another commit: the card returns to the approval step; the approval is asked again for this commit.
  OwnerApprovalLapsed: async (tx, e) => {
    const p = ev<'OwnerApprovalLapsed'>(e).payload;
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET stage='owner_approval', status='waiting', updated_at=$2, owner_approved_sha=NULL, head_sha=$3,
                finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
                claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                claimed_at=NULL, lease_expires_at=NULL,
                approval = COALESCE(approval, '{}'::jsonb) || jsonb_build_object('state', 'lapsed')
                  || jsonb_build_object('lapse', $4::jsonb)
          WHERE id=$1`,
        [
          p.cardId,
          e.createdAt,
          p.actualSha,
          JSON.stringify({
            approvedSha: p.approvedSha,
            actualSha: p.actualSha,
            ...(p.codePaths?.length ? { codePaths: p.codePaths } : {}),
            ...(p.reason ? { reason: p.reason } : {}),
          }),
        ],
      ),
    );
  },

  TestDeployResolved: async (tx, e) => {
    const p = ev<'TestDeployResolved'>(e).payload;
    await exec(tx, 'UPDATE cards SET test_deploy_state=$2, updated_at=$3 WHERE id=$1', [
      p.cardId,
      p.result,
      e.createdAt,
    ]);
  },

  ProjectOwnerApprovalSet: async (tx, e) => {
    const p = ev<'ProjectOwnerApprovalSet'>(e).payload;
    await exec(tx, 'UPDATE projects SET owner_approval_policy=$2 WHERE id=$1', [p.projectId, p.policy]);
  },

  ProjectE2eAreasSet: async (tx, e) => {
    const p = ev<'ProjectE2eAreasSet'>(e).payload;
    await exec(tx, 'UPDATE projects SET e2e_areas=$2::jsonb WHERE id=$1', [
      p.projectId,
      p.mapping ? JSON.stringify(p.mapping) : null,
    ]);
  },

  FinalizeConflictHeld: async (tx, e) => {
    const p = ev<'FinalizeConflictHeld'>(e).payload;
    await exec(
      tx,
      `UPDATE cards SET finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL, updated_at=$2 WHERE id=$1`,
      [p.cardId, e.createdAt],
    );
  },

  // Recorded for the thread and the merge review brief; the card's move is a separate event.
  ConflictResolutionRecorded: async (tx, e) => {
    const p = ev<'ConflictResolutionRecorded'>(e).payload;
    await exec(tx, 'UPDATE cards SET merge_review=$2::jsonb, updated_at=$3 WHERE id=$1', [
      p.cardId,
      JSON.stringify({
        mergeOnly: p.mergeOnly ?? null,
        oldHead: p.oldHead ?? null,
        newHead: p.newHead ?? null,
        touched: p.touched,
        ...(p.checksNotRun?.length ? { checksNotRun: p.checksNotRun } : {}),
        at: e.createdAt,
      }),
      e.createdAt,
    ]);
  },
};
