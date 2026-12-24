import type { EventOf } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector } from '../eventstore/types.ts';

/**
 * Consultations (projection of the `Consultation*` events): `consultations`, `consultation_answerers`,
 * `consultation_turns`, `consultation_refusals`, `shifts.consultation_id`, and the owner-set
 * `organizations.consultation_limits`. It writes nothing else: a consultation outcome never changes a card, an agent, a
 * setting or a right (advice only).
 */
export const consultationProjectors: Record<string, Projector> = {
  ConsultationOpened: async (tx, e) => {
    const p = (e.event as EventOf<'ConsultationOpened'>).payload;
    await exec(
      tx,
      `INSERT INTO consultations (id, org_id, project_id, card_id, branch, asker_kind, asker_agent_id, asker_shift_id,
                                  parent_id, depth, status, max_rounds, deadline_at, opened_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open',$11,$12,$13,$13)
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
      ],
    );
    for (const [i, agentId] of p.answererAgentIds.entries())
      await exec(
        tx,
        `INSERT INTO consultation_answerers (consultation_id, agent_id, position) VALUES ($1,$2,$3)
         ON CONFLICT DO NOTHING`,
        [p.consultationId, agentId, i],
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
              rounds_used=COALESCE($5, rounds_used), current_shift_id=NULL, ended_at=$6, updated_at=$6
        WHERE id=$1 AND status <> 'ended'`,
      [p.consultationId, p.outcome, p.reason, p.detail ?? null, p.roundsUsed ?? null, p.at],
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
