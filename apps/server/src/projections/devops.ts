import type { EventOf } from '@aom/shared';
import { exec, one } from '../db/sql.ts';
import type { Projector } from '../eventstore/types.ts';

export const devopsProjectors: Record<string, Projector> = {
  DevOpsRequested: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsRequested'>).payload;
    // The request belongs to the organization of the DevOps engineer that works it (not the workstation's user).
    const agent = await one<{ org_id: string }>(tx, 'SELECT org_id FROM agents WHERE id=$1', [
      p.devopsAgentId,
    ]);
    const orgId = agent?.org_id ?? e.scope.orgId;
    const card = p.cardId
      ? await one<{ project_id: string }>(tx, 'SELECT project_id FROM cards WHERE id=$1', [p.cardId])
      : undefined;
    await exec(
      tx,
      `INSERT INTO devops_requests (id, org_id, workstation_id, devops_agent_id, thread_id, requested_by_kind,
         requested_by_id, requested_by_name, card_id, summary, hygiene, status, created_at, updated_at, origin, context,
         job_ref, problem_key, repair)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$12::jsonb,'queued',$11,$11,$13,$14::jsonb,$15,$16,$17::jsonb)`,
      [
        p.requestId,
        orgId,
        p.workstationId,
        p.devopsAgentId,
        p.threadId,
        p.requestedBy.kind,
        p.requestedBy.id,
        p.requestedBy.name ?? null,
        p.cardId ?? null,
        p.summary,
        e.createdAt,
        p.hygiene ? JSON.stringify(p.hygiene) : null,
        p.origin ?? null,
        p.context ? JSON.stringify(p.context) : null,
        p.jobRef ?? null,
        p.problemKey ?? null,
        p.repair ? JSON.stringify(p.repair) : null,
      ],
    );
    if (p.hygiene)
      await exec(tx, 'UPDATE workstations SET hygiene_last_at=$2 WHERE id=$1', [
        p.workstationId,
        e.createdAt,
      ]);
    await exec(
      tx,
      `INSERT INTO threads (id, org_id, project_id, card_id, kind, agent_id, title, created_by, created_at)
       VALUES ($1,$2,$3,$4,'devops',$5,$6,$7,$8)`,
      [
        p.threadId,
        orgId,
        card?.project_id ?? null,
        p.cardId ?? null,
        p.devopsAgentId,
        `DevOps: ${p.summary.replace(/\s+/g, ' ').slice(0, 100)}`,
        p.requestedBy.kind === 'user' ? p.requestedBy.id : null,
        e.createdAt,
      ],
    );
  },
  DevOpsShiftDispatched: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsShiftDispatched'>).payload;
    const a = await one<{ org_id: string; runtime: string; model: string }>(
      tx,
      'SELECT org_id, runtime, model FROM agents WHERE id=$1',
      [p.agentId],
    );
    if (a) {
      await exec(
        tx,
        `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, overflow, started_at, reserved)
         VALUES ($1,$2,$3,$4,NULL,'devops',NULL,'starting',$5,$6,false,$7,$8)
         ON CONFLICT (id) DO NOTHING`,
        [
          p.shiftId,
          a.org_id,
          p.agentId,
          p.workstationId,
          a.runtime,
          a.model,
          e.createdAt,
          p.reserved === true,
        ],
      );
    }
    await exec(
      tx,
      `UPDATE devops_requests SET status='running', shift_id=$2, updated_at=$3, wait_reason=NULL, wait_since=NULL WHERE id=$1`,
      [p.requestId, p.shiftId, e.createdAt],
    );
  },
  EnvironmentChanged: async (tx, e) => {
    const p = (e.event as EventOf<'EnvironmentChanged'>).payload;
    await exec(
      tx,
      `INSERT INTO environment_changes (id, request_id, workstation_id, summary, commands, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [p.changeId, p.requestId ?? null, p.workstationId, p.summary, p.commands, e.createdAt],
    );
  },
  DevOpsApprovalNeeded: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsApprovalNeeded'>).payload;
    await exec(
      tx,
      `UPDATE devops_requests SET status='needs_approval', shift_id=NULL, updated_at=$2, wait_reason=NULL, wait_since=NULL,
              approval = $3::jsonb WHERE id=$1`,
      [
        p.requestId,
        e.createdAt,
        JSON.stringify({
          deskItemId: p.deskItemId,
          action: p.action,
          reason: p.reason,
          commands: p.commands,
          ...(p.question ? { question: true } : {}),
          ...(p.blockedBy ? { blockedBy: p.blockedBy } : {}),
          ...(p.alwaysPath ? { alwaysPath: p.alwaysPath } : {}),
          ...(p.onceOffered === false ? { onceOffered: false } : {}),
          resolution: null,
        }),
      ],
    );
  },
  // A12.3: the shared switch item was handed over; this request now waits on the new one.
  DevOpsApprovalItemMoved: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsApprovalItemMoved'>).payload;
    await exec(
      tx,
      `UPDATE devops_requests
          SET approval = COALESCE(approval, '{}'::jsonb) || jsonb_build_object('deskItemId', $2::text), updated_at = $3
        WHERE id=$1`,
      [p.requestId, p.deskItemId, e.createdAt],
    );
  },
  // G-Q8: one party said yes; the request keeps waiting for the other.
  DevOpsApprovalAgreed: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsApprovalAgreed'>).payload;
    await exec(
      tx,
      `UPDATE devops_requests
          SET approval = COALESCE(approval, '{}'::jsonb) || jsonb_build_object($2::text, true)
                || CASE WHEN $4 THEN jsonb_build_object($5::text, true) ELSE '{}'::jsonb END,
              updated_at = $3
        WHERE id=$1`,
      [
        p.requestId,
        p.party === 'manager' ? 'managerApproved' : 'workstationUserAgreed',
        e.createdAt,
        p.always === true,
        p.party === 'manager' ? 'managerAlways' : 'workstationUserAlways',
      ],
    );
  },
  DevOpsApprovalResolved: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsApprovalResolved'>).payload;
    await exec(
      tx,
      `UPDATE devops_requests
          SET status = CASE WHEN $2 = 'approved' THEN 'queued' ELSE 'failed' END,
              result_summary = CASE WHEN $2 = 'approved' THEN result_summary ELSE 'Approval rejected' || COALESCE(': ' || $4, '') END,
              approval = COALESCE(approval, '{}'::jsonb) || jsonb_build_object('resolution', $2::text, 'note', $4::text),
              updated_at = $3, wait_reason = NULL, wait_since = NULL
        WHERE id=$1`,
      [p.requestId, p.resolution, e.createdAt, p.note ?? null],
    );
  },
  // G-Q2: the card waits for DevOps' attempt, then goes on to Rework (the dispatcher's unpark pass).
  ConflictAttemptStarted: async (tx, e) => {
    const p = (e.event as EventOf<'ConflictAttemptStarted'>).payload;
    await exec(
      tx,
      `UPDATE cards SET status='waiting', parked_request_id=$2, park_problem='conflict', updated_at=$3 WHERE id=$1`,
      [p.cardId, p.requestId, e.createdAt],
    );
  },
  DevOpsWorkParked: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsWorkParked'>).payload;
    await exec(
      tx,
      `INSERT INTO devops_parks (id, workstation_id, org_id, agent_id, cause, missing, command, desk_item_id, attempts,
         next_probe_at, parked_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$10)`,
      [
        p.parkId,
        p.workstationId,
        p.orgId,
        p.agentId,
        p.cause,
        p.missing,
        p.command ?? null,
        p.deskItemId,
        p.nextProbeAt,
        e.createdAt,
      ],
    );
  },
  DevOpsParkProbed: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsParkProbed'>).payload;
    await exec(tx, `UPDATE devops_parks SET attempts=$2, next_probe_at=$3 WHERE id=$1`, [
      p.parkId,
      p.attempt,
      p.nextProbeAt,
    ]);
  },
  DevOpsWorkResumed: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsWorkResumed'>).payload;
    await exec(tx, `UPDATE devops_parks SET resumed_at=$2, resumed_how=$3 WHERE id=$1`, [
      p.parkId,
      e.createdAt,
      p.how,
    ]);
  },
  DevOpsRequestRequeued: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsRequestRequeued'>).payload;
    await exec(
      tx,
      `UPDATE devops_requests SET status='queued', shift_id=NULL, updated_at=$2, wait_reason=NULL, wait_since=NULL WHERE id=$1`,
      [p.requestId, e.createdAt],
    );
  },
  // Why a queued request waits, and since when (kept while the reason stays the same). Only these two columns: the
  // queue order and the overdue clocks read created_at/updated_at.
  DevOpsRequestWaiting: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsRequestWaiting'>).payload;
    await exec(
      tx,
      `UPDATE devops_requests SET wait_reason=$2::text,
              wait_since = CASE WHEN $2::text IS NULL THEN NULL ELSE COALESCE(wait_since, $3) END
        WHERE id=$1`,
      [p.requestId, p.reason, e.createdAt],
    );
  },
  DevOpsRequestCompleted: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsRequestCompleted'>).payload;
    // Structured add-ons merged into `context` (absent on older events: context stays as it is)
    const add = {
      ...(p.conflictMove ? { conflictMove: p.conflictMove } : {}),
      ...(p.refusal ? { runtimeRefusal: p.refusal } : {}),
    };
    await exec(
      tx,
      `UPDATE devops_requests SET status=$2, shift_id=NULL, result_summary=$3, updated_at=$4, wait_reason=NULL, wait_since=NULL,
         context = CASE WHEN $5::jsonb IS NULL THEN context ELSE COALESCE(context, '{}'::jsonb) || $5::jsonb END
       WHERE id=$1`,
      [p.requestId, p.status, p.summary, e.createdAt, Object.keys(add).length ? JSON.stringify(add) : null],
    );
  },
  DevOpsRequestCancelled: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsRequestCancelled'>).payload;
    const summary =
      p.reason === 'no_longer_needed'
        ? p.note
          ? `Closed: no longer needed. Checked: ${p.note}`.slice(0, 2000)
          : 'Closed: no longer needed'
        : `Cancelled by ${p.by.name}`;
    await exec(
      tx,
      `UPDATE devops_requests
          SET status='cancelled', shift_id=NULL, result_summary=$2, updated_at=$3, cancelled_at=$3, wait_reason=NULL, wait_since=NULL,
              cancelled_by_kind=$4, cancelled_by_id=$5, cancelled_by_name=$6, cancel_source=$7, cancel_reason=$8,
              approval = CASE WHEN approval IS NULL THEN NULL
                              ELSE approval || jsonb_build_object('resolution', 'cancelled') END
        WHERE id=$1`,
      [
        p.requestId,
        summary,
        e.createdAt,
        p.by.kind,
        p.by.userId ?? null,
        p.by.name,
        p.source,
        p.reason ?? null,
      ],
    );
  },
  // Ada closed a request she filed, with its outcome (owner's Card 71).
  DevOpsRequestClosed: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsRequestClosed'>).payload;
    await exec(
      tx,
      `UPDATE devops_requests SET ada_closed_at=$2, ada_close_outcome=$3, ada_close_note=$4, ada_close_by_name=$5
        WHERE id=$1 AND ada_closed_at IS NULL`,
      [p.requestId, e.createdAt, p.outcome, p.note, p.by.name],
    );
  },
  // A repair Ada ran herself for this request, and later its result (one entry per repairRef).
  CeoRepairRequested: async (tx, e) => {
    const p = (e.event as EventOf<'CeoRepairRequested'>).payload;
    if (!p.requestId) return;
    const entry = { ref: p.repairRef, at: e.createdAt, action: p.action, ground: p.ground, why: p.why };
    await exec(
      tx,
      `UPDATE devops_requests SET ada_repairs = COALESCE(ada_repairs, '[]'::jsonb) || jsonb_build_array($2::jsonb)
        WHERE id=$1`,
      [p.requestId, JSON.stringify(entry)],
    );
  },
  CeoRepairFinished: async (tx, e) => {
    const p = (e.event as EventOf<'CeoRepairFinished'>).payload;
    if (!p.requestId) return;
    await exec(
      tx,
      `UPDATE devops_requests SET ada_repairs = (
          SELECT COALESCE(jsonb_agg(CASE WHEN x->>'ref' = $2
                                         THEN x || jsonb_build_object('decision', $3::text, 'report', $4::text,
                                                                      'repairId', $5::text)
                                         ELSE x END), '[]'::jsonb)
            FROM jsonb_array_elements(COALESCE(ada_repairs, '[]'::jsonb)) x)
        WHERE id=$1`,
      [p.requestId, p.repairRef, p.decision, p.report.slice(0, 2000), p.repairId ?? null],
    );
  },
  // The same request, a new attempt. The earlier approval is cleared: a retry never carries a yes.
  DevOpsRequestRetried: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsRequestRetried'>).payload;
    await exec(
      tx,
      `UPDATE devops_requests
          SET status='queued', attempt=$2, shift_id=NULL, approval=NULL, result_summary=NULL, updated_at=$3,
              wait_reason=NULL, wait_since=NULL,
              cancelled_at=NULL, cancelled_by_kind=NULL, cancelled_by_id=NULL, cancelled_by_name=NULL,
              cancel_source=NULL, cancel_reason=NULL,
              context = CASE WHEN context ? 'runtimeRefusal' THEN context - 'runtimeRefusal' ELSE context END
        WHERE id=$1`,
      [p.requestId, p.attempt, e.createdAt],
    );
  },
  DevOpsRequestReopened: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsRequestReopened'>).payload;
    // As a Retry, plus the marker `runtimeReopened` that nothing clears: a runtime change reopens a request only once.
    await exec(
      tx,
      `UPDATE devops_requests
          SET status='queued', attempt=$2, shift_id=NULL, approval=NULL, result_summary=NULL, updated_at=$3,
              wait_reason=NULL, wait_since=NULL,
              cancelled_at=NULL, cancelled_by_kind=NULL, cancelled_by_id=NULL, cancelled_by_name=NULL,
              cancel_source=NULL, cancel_reason=NULL,
              context = (COALESCE(context, '{}'::jsonb) - 'runtimeRefusal')
                || jsonb_build_object('runtimeReopened',
                     jsonb_build_object('at', $6::text, 'from', $4::text, 'to', $5::text))
        WHERE id=$1`,
      [p.requestId, p.attempt, e.createdAt, p.fromRuntime, p.toRuntime, new Date(e.createdAt).toISOString()],
    );
  },
  DevOpsAccessChanged: async (tx, e) => {
    const p = (e.event as EventOf<'DevOpsAccessChanged'>).payload;
    await exec(tx, 'UPDATE workstations SET devops_access=$2::jsonb WHERE id=$1', [
      p.workstationId,
      JSON.stringify(p.access),
    ]);
  },
};
