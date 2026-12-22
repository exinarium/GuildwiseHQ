import { randomUUID } from 'node:crypto';
import {
  afterDesignSendBack,
  cleanReasons,
  DESIGN_GATE_STAGE,
  DESIGN_REVIEW_CAPABILITY,
  DESIGN_REVIEW_STAGE,
  DESIGN_REVIEW_TO_ADA,
  type DesignApprovalDoc,
  type DesignApprovalReviewData,
  type DesignApprovalRoute,
  designApprovalRoute,
  designReviewRefusal,
  startsDesignEpisode,
  streamId,
  type WorkflowDefinition,
} from '@aom/shared';
import { involvementSwitch } from '../ceo/involvement.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { eligibility } from '../dispatcher/candidates.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { agentActor, cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';

/** True for a workflow version with the design review stage (`code` v9 and later). */
export function workflowHasDesignReview(def: WorkflowDefinition): boolean {
  return def.stages.some((s) => s.id === DESIGN_REVIEW_STAGE);
}

export const designApprovalDocOf = (card: Row): DesignApprovalDoc | null =>
  (card.design_approval as DesignApprovalDoc | null | undefined) ?? null;

const REFS = {
  id: 'a.id',
  orgId: 'a.org_id',
  allowedProjects: 'a.allowed_project_ids',
  roleKey: 'a.role_key',
  senior: `(a.seniority = 'senior')`,
  workstationId: 'ws.id',
  capabilities: `COALESCE((SELECT ARRAY(SELECT jsonb_array_elements_text(r->'capabilities'))
                             FROM jsonb_array_elements(ws.runtimes) r WHERE r->>'id' = a.runtime LIMIT 1), ARRAY[]::text[])`,
  riskTiers: `ARRAY(SELECT jsonb_array_elements_text(COALESCE(a.permissions->'riskTiers', '["small","large"]'::jsonb)))`,
};

/**
 * Can an architect other than the designers take the design review of this card? The dispatcher's own eligibility
 * clauses, evaluated for the `design_review` stage with the designers excluded and the review's capability required.
 * An offline architect counts (it gets the card when it comes back), a retired or paused one does not.
 */
export async function secondArchitectFor(
  tx: Tx,
  card: Row,
  designerIds: readonly string[],
): Promise<boolean> {
  const E = eligibility(REFS);
  const keys = [
    'scope',
    'role',
    'senior',
    'reviewGuard',
    'tier',
    'caps',
    'home',
    'repo',
    'env',
    'office',
    'vault',
    'worktree',
  ] as const;
  const clauses = keys
    .map((k) => (E as Record<string, string>)[k])
    .filter((c): c is string => typeof c === 'string')
    .map((c) => c.replaceAll('c.excluded_agent_ids', '$2::uuid[]'));
  const row = await one(
    tx,
    `SELECT 1 FROM cards c
       JOIN projects p ON p.id = c.project_id
       JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = $4::text
       JOIN agents a ON a.status = 'active' AND NOT a.is_devops
       JOIN workstations ws ON ws.id = a.workstation_id
      WHERE c.id = $1 AND NOT (a.id = ANY ($2::uuid[]))
        AND ${clauses.join('\n        AND ')}
        AND EXISTS (SELECT 1 FROM workstation_capabilities wc
                     WHERE wc.workstation_id = ws.id AND $3::text = ANY (wc.capabilities))
      LIMIT 1`,
    [card.id, [...designerIds], DESIGN_REVIEW_CAPABILITY, DESIGN_REVIEW_STAGE],
  );
  return !!row;
}

export interface DesignHandoffRoute {
  route: DesignApprovalRoute;
  reason?: 'second_send_back' | 'no_second_architect';
  designerIds: string[];
  newEpisode: boolean;
  round: number;
}

/** Who gets a design the gate stops: the owner (switch "Ask me"), another architect, or Ada. */
export async function designHandoffRoute(tx: Tx, card: Row, designerId: string): Promise<DesignHandoffRoute> {
  const doc = designApprovalDocOf(card);
  const newEpisode = startsDesignEpisode(doc);
  const designerIds = [...new Set([...(newEpisode ? [] : (doc?.designerAgentIds ?? [])), designerId])];
  const round = (newEpisode ? 0 : (doc?.sendBacks ?? 0)) + 1;
  const switchValue =
    (await involvementSwitch(tx, card.org_id, 'design_approval')) === 'ada' ? 'ada' : 'owner';
  if (switchValue === 'owner') return { route: 'owner', designerIds, newEpisode, round };
  const decided = designApprovalRoute({
    switchValue,
    doc,
    secondArchitect: await secondArchitectFor(tx, card, designerIds),
  });
  return { ...decided, designerIds, newEpisode, round };
}

/** The events of a design hand-off routed to an architect or Ada (the owner's route adds none). */
export function designHandoffEvents(
  card: Row,
  r: DesignHandoffRoute,
  mk: (event: AppendInput['event']) => AppendInput,
): AppendInput[] {
  const cardId = card.id as string;
  if (r.route === 'architect')
    return [
      mk({
        type: 'DesignReviewRequested',
        payload: { cardId, designerAgentIds: r.designerIds, round: r.round, newEpisode: r.newEpisode },
      }),
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `${card.ref} goes to design review by another architect (the design approval is Ada's at your involvement level).`,
      ),
    ];
  if (r.route === 'ada')
    return [
      mk({
        type: 'DesignApprovalEscalated',
        payload: {
          cardId,
          from: 'architect',
          to: 'ada',
          reason: r.reason ?? 'no_second_architect',
          reasons: [],
          newEpisode: r.newEpisode,
          designerAgentIds: r.designerIds,
        },
      }),
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        r.reason === 'second_send_back'
          ? `${card.ref}'s design goes to Ada: it was sent back twice.`
          : `${card.ref}'s design goes to Ada: no other architect can review it.`,
      ),
    ];
  return [];
}

export type DesignReviewApplied =
  | { ok: false; error: string }
  | {
      ok: true;
      /** The outcome the card moves by (`approve`, `send_back` or the server's `to_ada`). */
      outcomeId: string;
      toStage: string;
      rework: boolean;
      events: AppendInput[];
      message: string;
    };

/**
 * A design review report (`aom design-review approve|send-back`). Refuses the designer's own review, a send-back
 * without a reason, an approval with a criterion marked missing and a review that changed the branch. The second
 * send-back of an episode hands the design to Ada at the gate.
 */
export function applyDesignReview(input: {
  card: Row;
  agent: Row;
  outcomeId: string;
  data: DesignApprovalReviewData;
  note: string;
  startSha: string | null;
  headSha: string | null;
  mk: (event: AppendInput['event']) => AppendInput;
  /** The owner's involvement level, for the "decided for you" record of an approval. */
  level?: 'hands_on' | 'check_ins' | 'hands_off';
}): DesignReviewApplied {
  const { card, agent, data, mk } = input;
  if (input.outcomeId !== 'approve' && input.outcomeId !== 'send_back')
    return {
      ok: false,
      error: 'a design review ends with `aom design-review approve` or `aom design-review send-back`',
    };
  const decision = input.outcomeId === 'approve' ? 'approve' : 'send_back';
  const doc = designApprovalDocOf(card);
  const refusal = designReviewRefusal({ agentId: agent.id, doc, decision, data });
  if (refusal) return { ok: false, error: refusal };
  if (input.startSha && input.headSha && input.startSha !== input.headSha)
    return {
      ok: false,
      error: "a design review changes nothing: the design is the designer's. Reset your changes",
    };
  const cardId = card.id as string;
  const reasons = cleanReasons(data.reasons);
  const note = (data.note ?? input.note ?? '').trim();
  const round = (doc?.sendBacks ?? 0) + 1;
  const by = { role: 'architect' as const, agentId: agent.id as string, name: String(agent.name ?? '') };
  const author = { kind: 'agent' as const, agentId: agent.id as string };
  if (decision === 'approve') {
    return {
      ok: true,
      outcomeId: 'approve',
      toStage: 'build',
      rework: false,
      events: [
        mk({
          type: 'DesignApprovalDecided',
          payload: {
            cardId,
            decision: 'approved',
            by,
            reasons: [],
            criteriaMissed: [],
            round,
            ...(note ? { note } : {}),
          },
        }),
        cardMessage(
          card,
          author,
          'comment',
          `${by.name} (architect) approved the design of ${card.ref}${note ? `: ${note}` : '.'}`,
        ),
        // The owner reads it under "Decided for you": the switch "Design approval" is at "Ada decides".
        {
          streamId: streamId.ceo(card.org_id),
          event: {
            type: 'InvolvementDecisionTaken',
            payload: {
              decisionId: randomUUID(),
              orgId: card.org_id,
              projectId: card.project_id,
              cardId,
              section: 'decided',
              matter: 'design_approval',
              basis: 'switch',
              level: input.level ?? 'hands_off',
              what: `Architect ${by.name} approved the design of ${card.ref}`.slice(0, 300),
              why: (
                note ||
                'Another architect checked the design against the card, the code and earlier decisions.'
              ).slice(0, 1000),
              subject: {
                kind: 'card',
                id: cardId,
                label: String(card.title ?? card.ref ?? '').slice(0, 300),
              },
              change: {
                kind: 'design_report',
                cardId,
                ...(card.investigation?.commit
                  ? { sha: String(card.investigation.commit).slice(0, 80) }
                  : {}),
              },
              reversible: false,
            },
          },
          actor: agentActor(agent.id as string),
          scope: projectScope(card.org_id, card.project_id),
        } as AppendInput,
      ],
      message: 'Recorded. The design is approved; the card goes to Build. Finish now.',
    };
  }
  const criteriaMissed = data.criteria.filter((c) => c.verdict === 'missing').map((c) => c.criterion);
  const toAda = afterDesignSendBack(doc?.sendBacks ?? 0) === 'ada';
  const events: AppendInput[] = [
    mk({
      type: 'DesignApprovalDecided',
      payload: {
        cardId,
        decision: 'sent_back',
        by,
        reasons,
        criteriaMissed,
        round,
        ...(note ? { note } : {}),
      },
    }),
    cardMessage(
      card,
      author,
      'comment',
      `Design sent back:\n${reasons.map((r) => `- ${r}`).join('\n')}${note ? `\n\n${note}` : ''}`,
    ),
  ];
  if (toAda) {
    events.push(
      mk({
        type: 'DesignApprovalEscalated',
        payload: {
          cardId,
          from: 'architect',
          to: 'ada',
          reason: 'second_send_back',
          byAgentId: agent.id,
          reasons,
          newEpisode: false,
          designerAgentIds: [],
        },
      }),
    );
    return {
      ok: true,
      outcomeId: DESIGN_REVIEW_TO_ADA,
      toStage: DESIGN_GATE_STAGE,
      rework: false,
      events,
      message: 'Recorded. This is the second send-back: Ada decides the design now. Finish now.',
    };
  }
  return {
    ok: true,
    outcomeId: 'send_back',
    toStage: 'investigate',
    rework: true,
    events,
    message: 'Recorded. The design goes back to its architect with your reasons. Finish now.',
  };
}

/**
 * A card queued for a design review that no architect can take any more (the other architect was retired, paused or
 * moved) goes to Ada at the gate, so it never waits forever. Returns the number of cards moved.
 */
export async function sweepDesignReviewers(ctx: Ctx): Promise<number> {
  const queued = await rows<{ id: string }>(
    ctx.pool,
    `SELECT id FROM cards WHERE stage = $1 AND status = 'queued'`,
    [DESIGN_REVIEW_STAGE],
  );
  let moved = 0;
  for (const q of queued) {
    moved += await withAppendTx(ctx.pool, async (tx) => {
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [q.id]);
      if (!card || card.stage !== DESIGN_REVIEW_STAGE || card.status !== 'queued') return 0;
      const doc = designApprovalDocOf(card);
      if (await secondArchitectFor(tx, card, doc?.designerAgentIds ?? [])) return 0;
      const mk = (event: AppendInput['event']): AppendInput => ({
        streamId: streamId.card(card.id),
        event,
        actor: SYSTEM_ACTOR,
        scope: projectScope(card.org_id, card.project_id),
      });
      await ctx.store.append(reviewerGoneEvents(card, mk), { tx });
      return 1;
    });
  }
  return moved;
}

/** The events that hand a queued design review to Ada because nobody can review it any more. */
export function reviewerGoneEvents(
  card: Row,
  mk: (event: AppendInput['event']) => AppendInput,
): AppendInput[] {
  const cardId = card.id as string;
  return [
    mk({
      type: 'DesignApprovalEscalated',
      payload: {
        cardId,
        from: 'architect',
        to: 'ada',
        reason: 'reviewer_gone',
        reasons: [],
        newEpisode: false,
        designerAgentIds: [],
      },
    }),
    mk({
      type: 'StageCompleted',
      payload: {
        cardId,
        fromStage: DESIGN_REVIEW_STAGE,
        toStage: DESIGN_GATE_STAGE,
        outcome: DESIGN_REVIEW_TO_ADA,
      },
    }),
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `${card.ref}'s design goes to Ada: no other architect can review it any more.`,
    ),
  ];
}
