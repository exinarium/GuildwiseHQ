import type { EventOf } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector } from '../eventstore/types.ts';

/**
 * Consultations (projection of the `Consultation*` events): `consultations`, `consultation_answerers`,
 * `consultation_turns`, `consultation_refusals`, `shifts.consultation_id`, and the owner-set
 * `organizations.consultation_limits`. It writes nothing else: a consultation outcome never changes a card, an agent, a
 * setting or a right (advice only).
 */
/** GWP-644: the first decision on a pending group (a replay never changes a decided row). */
const decideApproval = (
  tx: Parameters<Projector>[0],
  id: string,
  status: 'approved' | 'refused' | 'fallback',
  at: string,
  fields: Record<string, unknown>,
  deadlineAt?: string,
) =>
  exec(
    tx,
    `UPDATE consultations SET approval_status=$2, updated_at=$3, deadline_at=COALESCE($4::timestamptz, deadline_at),
            approval = COALESCE(approval, '{}'::jsonb) || $5::jsonb
      WHERE id=$1 AND approval_status='pending'`,
    [id, status, at, deadlineAt ?? null, JSON.stringify({ status, decidedAt: at, ...fields })],
  );

export const consultationProjectors: Record<string, Projector> = {
  ConsultationOpened: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationOpened'>).payload;
    await exec(
      tx,
      `INSERT INTO consultations (id, org_id, project_id, card_id, branch, asker_kind, asker_agent_id, asker_shift_id,
                                  parent_id, depth, status, max_rounds, deadline_at, opened_at, updated_at, kind,
                                  asker_card_id, desk_item_id, subject_file, proposal, approval_status,
                                  approval_deadline_at, approval, fallback_of)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open',$11,$12,$13,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21::jsonb,$22)
       ON CONFLICT (id) DO NOTHING`,
      [
        p.consultationId,
        p.subject.orgId,
        p.subject.projectId ?? null,
        p.subject.cardId ?? null,
        p.subject.branch ?? null,
        p.askerKind,
        p.askerAgentId,
        p.askerShiftId ?? null,
        p.parentId ?? null,
        p.depth,
        p.limits.maxRounds,
        p.limits.deadlineAt,
        p.at,
        p.kind ?? 'advice',
        p.askerCardId ?? null,
        p.deskItemId ?? null,
        p.file ?? null,
        p.proposal ? JSON.stringify(p.proposal) : null,
        p.approval ? 'pending' : null,
        p.approval?.deadlineAt ?? null,
        p.approval
          ? JSON.stringify({ status: 'pending', requestedAt: p.at, deadlineAt: p.approval.deadlineAt })
          : null,
        p.fallbackOf ?? null,
      ],
    );
    for (const [i, agentId] of p.answererAgentIds.entries()) {
      const routing = p.routing?.[i] ?? null;
      await exec(
        tx,
        `INSERT INTO consultation_answerers (consultation_id, agent_id, position, routing) VALUES ($1,$2,$3,$4::jsonb)
         ON CONFLICT DO NOTHING`,
        [p.consultationId, agentId, i, routing ? JSON.stringify(routing) : null],
      );
    }
    // A file order's opening is the asker's proposal: the asker agrees with it.
    const by = (p.proposal as { by?: unknown } | undefined)?.by;
    if (typeof by === 'string')
      await exec(
        tx,
        `UPDATE consultation_answerers SET stance = '{"agree":true,"noAnswer":false}'::jsonb
          WHERE consultation_id=$1 AND agent_id=$2`,
        [p.consultationId, by],
      );
    await exec(
      tx,
      `INSERT INTO consultation_turns (id, consultation_id, round, author_agent_id, role, kind, parts, created_at, event_seq)
       VALUES ($1,$2,0,$3,'asker','question',$4::jsonb,$5,$6) ON CONFLICT (id) DO NOTHING`,
      [e.id, p.consultationId, p.askerAgentId, JSON.stringify(p.question), p.at, e.seq.toString()],
    );
  },
  ConsultationDispatched: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationDispatched'>).payload;
    // The shift row of a consult shift (no card claim, like a question shift).
    if (p.workstationId)
      await exec(
        tx,
        `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, overflow,
                             started_at, account_key, consultation_id)
         SELECT $1, a.org_id, a.id, $3, NULL, 'consult', 'consult', 'starting', a.runtime, a.model, false, $4, $5, $6
           FROM agents a WHERE a.id=$2
         ON CONFLICT (id) DO NOTHING`,
        [p.shiftId, p.agentId, p.workstationId, e.createdAt, p.accountKey ?? null, p.consultationId],
      );
    await exec(
      tx,
      `UPDATE consultations SET status='running', current_shift_id=$2, updated_at=$3 WHERE id=$1 AND status='open'`,
      [p.consultationId, p.shiftId, p.at],
    );
    await exec(tx, 'UPDATE shifts SET consultation_id=$2 WHERE id=$1', [p.shiftId, p.consultationId]);
  },
  ConsultationTurnRecorded: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationTurnRecorded'>).payload;
    await exec(
      tx,
      `INSERT INTO consultation_turns (id, consultation_id, round, author_agent_id, role, kind, parts, shift_id, created_at,
                                       event_seq)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
      [
        p.turnId,
        p.consultationId,
        p.round,
        p.authorAgentId,
        p.role,
        p.kind,
        JSON.stringify(p.parts),
        p.shiftId ?? null,
        p.at,
        e.seq.toString(),
      ],
    );
    if (p.group) {
      await exec(tx, 'UPDATE consultations SET proposal=$2::jsonb WHERE id=$1', [
        p.consultationId,
        p.group.proposal ? JSON.stringify(p.group.proposal) : null,
      ]);
      await exec(
        tx,
        `UPDATE consultation_answerers
            SET stance = jsonb_build_object('agree', agent_id = ANY($2::uuid[]), 'noAnswer', agent_id = ANY($3::uuid[]))
          WHERE consultation_id=$1`,
        [p.consultationId, p.group.agreed, p.group.noAnswer],
      );
    }
    if (p.status)
      await exec(
        tx,
        `UPDATE consultations SET status=$2, rounds_used=COALESCE($3, rounds_used),
                current_shift_id=CASE WHEN $2='running' THEN current_shift_id ELSE NULL END, updated_at=$4
          WHERE id=$1 AND status <> 'ended'`,
        [p.consultationId, p.status, p.roundsUsed ?? null, p.at],
      );
  },
  ConsultationShiftMissed: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationShiftMissed'>).payload;
    await exec(
      tx,
      `UPDATE consultations SET status='open', rounds_used=$2, misses=$3, current_shift_id=NULL, updated_at=$4
        WHERE id=$1 AND status <> 'ended'`,
      [p.consultationId, p.roundsUsed, p.misses, p.at],
    );
  },
  ConsultationRefusalRecorded: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationRefusalRecorded'>).payload;
    await exec(
      tx,
      `INSERT INTO consultation_refusals (consultation_id, shift_id, rule, detail, created_at) VALUES ($1,$2,$3,$4,$5)`,
      [p.consultationId, p.shiftId ?? null, p.rule, p.detail, p.at],
    );
  },
  ConsultationEnded: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationEnded'>).payload;
    await exec(
      tx,
      `UPDATE consultations SET status='ended', outcome=$2, end_reason=$3, end_detail=$4,
              rounds_used=COALESCE($5, rounds_used), current_shift_id=NULL, ended_at=$6, updated_at=$6, shared=$7
        WHERE id=$1 AND status <> 'ended'`,
      [p.consultationId, p.outcome, p.reason, p.detail ?? null, p.roundsUsed ?? null, p.at, !!p.shared],
    );
  },
  ConsultationsReported: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationsReported'>).payload;
    await exec(
      tx,
      `UPDATE consultations SET reported_in=$3 WHERE org_id=$1 AND id = ANY($2::uuid[]) AND reported_in IS NULL`,
      [p.orgId, p.consultationIds, p.deskItemId],
    );
  },
  ConsultationEscalated: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationEscalated'>).payload;
    await exec(tx, 'UPDATE consultations SET escalated_desk_item_id=$2 WHERE id=$1', [
      p.consultationId,
      p.deskItemId,
    ]);
  },
  ConsultationOrderApplied: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationOrderApplied'>).payload;
    await exec(tx, 'UPDATE consultations SET order_applied=$2::jsonb WHERE id=$1', [
      p.consultationId,
      JSON.stringify({
        firstCardId: p.firstCardId,
        thenCardId: p.thenCardId,
        applied: p.applied,
        ...(p.reason ? { reason: p.reason } : {}),
        ...(p.code ? { code: p.code } : {}),
        ...(p.cycle ? { cycle: p.cycle } : {}),
      }),
    ]);
  },
  // GWP-644: the approval of a group an agent asked for. Each decision is applied once (decideGroup checks the status
  // under the row lock); the guards below keep a replay from changing a decided row.
  ConsultationGroupApproved: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationGroupApproved'>).payload;
    await decideApproval(tx, p.consultationId, 'approved', p.at, { by: p.by }, p.deadlineAt);
  },
  ConsultationGroupRefused: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationGroupRefused'>).payload;
    await decideApproval(tx, p.consultationId, 'refused', p.at, { by: p.by, reason: p.reason });
  },
  ConsultationGroupFellBack: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationGroupFellBack'>).payload;
    await decideApproval(tx, p.consultationId, 'fallback', p.at, {
      by: 'system',
      fallback: {
        reason: p.reason,
        why: p.why,
        consultationId: p.fallbackConsultationId,
        ...(p.refused ? { refused: p.refused } : {}),
      },
    });
  },
  ConsultationGroupDecisionIgnored: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationGroupDecisionIgnored'>).payload;
    await exec(
      tx,
      `UPDATE consultations
          SET approval = jsonb_set(COALESCE(approval, '{}'::jsonb), '{ignored}',
                (COALESCE(approval->'ignored', '[]'::jsonb) || $2::jsonb))
        WHERE id=$1 AND jsonb_array_length(COALESCE(approval->'ignored', '[]'::jsonb)) < 10`,
      [p.consultationId, JSON.stringify([{ by: p.by, at: p.at, attempted: p.attempted }])],
    );
  },
  ConsultationLimitsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationLimitsSet'>).payload;
    await exec(tx, 'UPDATE organizations SET consultation_limits=$2::jsonb WHERE id=$1', [
      p.orgId,
      JSON.stringify(p.limits),
    ]);
  },
};
