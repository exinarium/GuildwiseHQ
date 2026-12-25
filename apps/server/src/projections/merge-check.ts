import type { EventOf, EventType } from '@aom/shared';
import { exec, one } from '../db/sql.ts';
import type { Projector, StoredEvent } from '../eventstore/types.ts';
import { mutateCard } from './util.ts';

const ev = <T extends EventType>(e: StoredEvent): EventOf<T> => e.event as EventOf<T>;

/** The merge-check queue (migration 3071): entries, batches, base results and lanes. */
export const mergeCheckProjectors: Record<string, Projector> = {
  MergeCheckQueued: async (tx, e) => {
    const p = ev<'MergeCheckQueued'>(e).payload;
    await exec(
      tx,
      `INSERT INTO merge_check_entries (id, org_id, project_id, repo_id, branch, card_id, card_ref, workstation_id,
          card_sha, action, request, status, position, queued_at, progress_at, event_seq)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,'queued',$12,$13,$13,$12) ON CONFLICT (id) DO NOTHING`,
      [
        p.entryId,
        p.orgId,
        p.projectId,
        p.repoId,
        p.branch,
        p.cardId,
        p.cardRef,
        p.workstationId,
        p.cardSha,
        p.action,
        JSON.stringify(p.request),
        e.seq.toString(),
        p.at,
      ],
    );
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET status='waiting', finalize_action=$2, finalize_state='checking', finalize_error=NULL,
            updated_at=$3 WHERE id=$1`,
        [p.cardId, p.action, p.at],
      ),
    );
  },
  MergeCheckBatchDispatched: async (tx, e) => {
    const p = ev<'MergeCheckBatchDispatched'>(e).payload;
    await exec(
      tx,
      `INSERT INTO merge_check_batches (id, org_id, project_id, repo_id, branch, kind, entry_ids, card_ids, workstation_id,
          command_id, status, base_sha, deadline_at, requested_at, event_seq, suite_keys)
       VALUES ($1,$2,$3,$4,$5,$6,$7::uuid[],$8::uuid[],$9,$10,'running',$11,$12,$13,$14,$15::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [
        p.batchId,
        p.orgId,
        p.projectId,
        p.repoId,
        p.branch,
        p.kind,
        p.entryIds,
        p.cardIds,
        p.workstationId,
        p.commandId,
        p.baseSha,
        p.deadlineAt,
        p.at,
        e.seq.toString(),
        p.suiteKeys ? JSON.stringify(p.suiteKeys) : null,
      ],
    );
    if (p.entryIds.length > 0)
      await exec(
        tx,
        `UPDATE merge_check_entries SET status='testing', batch_id=$2, started_at=COALESCE(started_at, $3), progress_at=$3,
            event_seq=$4
          WHERE id = ANY($1::uuid[]) AND status IN ('queued', 'testing')`,
        [p.entryIds, p.batchId, p.at, e.seq.toString()],
      );
  },
  MergeCheckBatchStarted: async (tx, e) => {
    const p = ev<'MergeCheckBatchStarted'>(e).payload;
    await exec(
      tx,
      `UPDATE merge_check_batches SET started_at=$2, base_sha=COALESCE($3, base_sha), deadline_at=$4, event_seq=$5
        WHERE id=$1 AND status='running'`,
      [p.batchId, p.at, p.baseSha, p.deadlineAt, e.seq.toString()],
    );
    await exec(tx, `UPDATE merge_check_entries SET progress_at=$2 WHERE batch_id=$1`, [p.batchId, p.at]);
  },
  MergeCheckBatchFinished: async (tx, e) => {
    const p = ev<'MergeCheckBatchFinished'>(e).payload;
    const lane = await one<{ project_id: string; repo_id: string; branch: string }>(
      tx,
      `UPDATE merge_check_batches SET status=$2, verdict=$3, base_sha=COALESCE($4, base_sha), base_tree=$5,
          tested=$6::jsonb, suites=$7::jsonb, reason=$8, reason_kind=$9, attempts=$10, duration_ms=$11, finished_at=$12,
          event_seq=$13
        WHERE id=$1
        RETURNING project_id, repo_id, branch`,
      [
        p.batchId,
        p.status,
        p.verdict,
        p.baseSha,
        p.baseTree,
        p.tested ? JSON.stringify(p.tested) : null,
        JSON.stringify(p.suites),
        p.reason,
        p.reasonKind,
        p.attempts,
        p.durationMs,
        p.at,
        e.seq.toString(),
      ],
    );
    await exec(tx, `UPDATE merge_check_entries SET progress_at=$2 WHERE batch_id=$1`, [p.batchId, p.at]);
    if (!lane || !p.baseTree) return;
    for (const r of p.baseResults ?? [])
      await exec(
        tx,
        `INSERT INTO merge_check_base_results (project_id, repo_id, branch, base_tree, suite_key, failing, source_batch_id,
            event_seq)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
         ON CONFLICT (project_id, repo_id, branch, base_tree, suite_key) DO UPDATE SET failing=EXCLUDED.failing,
            source_batch_id=EXCLUDED.source_batch_id, event_seq=EXCLUDED.event_seq`,
        [
          lane.project_id,
          lane.repo_id,
          lane.branch,
          p.baseTree,
          r.suiteKey,
          JSON.stringify(r.failing),
          p.batchId,
          e.seq.toString(),
        ],
      );
  },
  MergeCheckEntryRequeued: async (tx, e) => {
    const p = ev<'MergeCheckEntryRequeued'>(e).payload;
    await exec(
      tx,
      `UPDATE merge_check_entries SET status='queued', batch_cap=$2, attempts=$3, note=$4, landing_id=NULL, event_seq=$5,
          progress_at=$6
        WHERE id=$1 AND status IN ('queued', 'testing', 'green', 'landing')`,
      [p.entryId, p.batchCap, p.attempts, p.note, e.seq.toString(), e.createdAt],
    );
    // a landing that did not happen: the card waits in the queue again
    await exec(
      tx,
      `UPDATE cards SET finalize_state='checking' WHERE finalize_state='running' AND status='waiting'
          AND id = (SELECT card_id FROM merge_check_entries WHERE id=$1)`,
      [p.entryId],
    );
  },
  MergeCheckLandingRequested: async (tx, e) => {
    const p = ev<'MergeCheckLandingRequested'>(e).payload;
    await exec(
      tx,
      `UPDATE merge_check_entries SET status='landing', landing_id=$2, result=COALESCE($3::jsonb, result), event_seq=$4,
          progress_at=$5, covered_suites=$6::jsonb
        WHERE id = ANY($1::uuid[]) AND status IN ('testing', 'green', 'landing')`,
      [
        p.entryIds,
        p.landingId,
        p.result ? JSON.stringify(p.result) : null,
        e.seq.toString(),
        p.at,
        p.coveredSuites ? JSON.stringify(p.coveredSuites) : null,
      ],
    );
  },
  MergeCheckEntryLanded: async (tx, e) => {
    const p = ev<'MergeCheckEntryLanded'>(e).payload;
    await exec(
      tx,
      `UPDATE merge_check_entries SET status='landed', merge_commit=$2, finished_at=$3, event_seq=$4 WHERE id=$1`,
      [p.entryId, p.mergeCommit, p.at, e.seq.toString()],
    );
  },
  MergeCheckFailed: async (tx, e) => {
    const p = ev<'MergeCheckFailed'>(e).payload;
    await exec(
      tx,
      `UPDATE merge_check_entries SET status='red', result=$2::jsonb, finished_at=$3, event_seq=$4 WHERE id=$1`,
      [p.entryId, JSON.stringify({ failing: p.failing, baseFailing: p.baseFailing }), p.at, e.seq.toString()],
    );
    // Back to Build like a refused history: a new rework round, the review and the evidence start again.
    await mutateCard(tx, e, p.cardId, () =>
      exec(
        tx,
        `UPDATE cards SET stage=$3, status='queued', queued_at=$2, updated_at=$2, rework_round = rework_round + 1,
                excluded_agent_ids='{}', review_approvals=0, build_evidence=NULL,
                finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
                claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                claimed_at=NULL, lease_expires_at=NULL
          WHERE id=$1`,
        [p.cardId, e.createdAt, p.toStage],
      ),
    );
  },
  MergeCheckEntryWithdrawn: async (tx, e) => {
    const p = ev<'MergeCheckEntryWithdrawn'>(e).payload;
    await exec(
      tx,
      `UPDATE merge_check_entries SET status='withdrawn', note=$2, finished_at=$3, event_seq=$4
        WHERE id=$1 AND status IN ('queued', 'testing', 'green', 'landing')`,
      [p.entryId, p.reason, p.at, e.seq.toString()],
    );
  },
  MergeCheckBaseFailureReported: async (tx, e) => {
    const p = ev<'MergeCheckBaseFailureReported'>(e).payload;
    await exec(
      tx,
      `UPDATE merge_check_base_results SET reported=true, event_seq=$6
        WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND base_tree=$4 AND suite_key=$5`,
      [p.projectId, p.repoId, p.branch, p.baseTree, p.suiteKey, e.seq.toString()],
    );
  },
  MergeCheckLanePaused: async (tx, e) => {
    const p = ev<'MergeCheckLanePaused'>(e).payload;
    await exec(
      tx,
      `INSERT INTO merge_check_lanes (project_id, repo_id, branch, paused, reason, pause_cause, event_seq)
       VALUES ($1,$2,$3,true,$4,$6,$5)
       ON CONFLICT (project_id, repo_id, branch) DO UPDATE SET paused=true, reason=$4, pause_cause=$6, event_seq=$5`,
      [p.projectId, p.repoId, p.branch, p.reason, e.seq.toString(), p.cause ?? null],
    );
  },
  MergeCheckLaneResumed: async (tx, e) => {
    const p = ev<'MergeCheckLaneResumed'>(e).payload;
    await exec(
      tx,
      `UPDATE merge_check_lanes SET paused=false, reason=NULL, pause_cause=NULL, event_seq=$4 WHERE project_id=$1 AND repo_id=$2 AND branch=$3`,
      [p.projectId, p.repoId, p.branch, e.seq.toString()],
    );
    // the waiting cards get their tries again: the cause was fixed outside the queue
    await exec(
      tx,
      `UPDATE merge_check_entries SET attempts=0 WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='queued'`,
      [p.projectId, p.repoId, p.branch],
    );
  },
  MergeCheckLaneArmed: async (tx, e) => {
    const p = ev<'MergeCheckLaneArmed'>(e).payload;
    await exec(
      tx,
      `INSERT INTO merge_check_lanes (project_id, repo_id, branch, armed, event_seq) VALUES ($1,$2,$3,true,$4)
       ON CONFLICT (project_id, repo_id, branch) DO UPDATE SET armed=true, event_seq=$4`,
      [p.projectId, p.repoId, p.branch, e.seq.toString()],
    );
  },
};
