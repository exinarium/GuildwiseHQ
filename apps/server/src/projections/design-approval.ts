import { type DesignApprovalDoc, type EventOf, type EventType, startsDesignEpisode } from '@aom/shared';
import { exec, one } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { Projector, StoredEvent } from '../eventstore/types.ts';

const ev = <T extends EventType>(e: StoredEvent): EventOf<T> => e.event as EventOf<T>;

async function docOf(tx: Tx, cardId: string): Promise<DesignApprovalDoc | null> {
  const row = await one(tx, 'SELECT design_approval FROM cards WHERE id=$1', [cardId]);
  return (row?.design_approval as DesignApprovalDoc | null) ?? null;
}

const save = (
  tx: Tx,
  e: StoredEvent,
  cardId: string,
  doc: DesignApprovalDoc,
  extra = '',
  params: unknown[] = [],
) =>
  exec(tx, `UPDATE cards SET design_approval=$2::jsonb, updated_at=$3${extra} WHERE id=$1`, [
    cardId,
    JSON.stringify(doc),
    e.createdAt,
    ...params,
  ]);

/** A fresh episode, or the running one (the send-back count runs until the gate is passed). */
function episode(doc: DesignApprovalDoc | null, newEpisode: boolean, at: string): DesignApprovalDoc {
  if (!newEpisode && doc && !startsDesignEpisode(doc)) return doc;
  return {
    route: 'architect',
    state: 'reviewing',
    designerAgentIds: [],
    reviewerAgentIds: [],
    sendBacks: 0,
    episodeStartedAt: at,
  };
}

/** The event time as stored in the document. */
const at = (e: StoredEvent): string => new Date(e.createdAt).toISOString();

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

/** One row of the card history (kind `approval`): who decided, the role in the summary, the reasons. */
export function designActivity(
  tx: Tx,
  e: StoredEvent,
  cardId: string,
  summary: string,
  reason: string | null,
  by: { agentId?: string | undefined; userId?: string | undefined },
) {
  return exec(
    tx,
    `INSERT INTO card_activity (card_id, kind, summary, reason, user_id, agent_id, event_seq, at)
     VALUES ($1,'approval',$2,$3,$4,$5,$6,$7)`,
    [cardId, summary, reason, by.userId ?? null, by.agentId ?? null, e.seq.toString(), e.createdAt],
  );
}

const ROLE_WORD = { architect: 'architect', ada: 'Ada', owner: 'the owner' } as const;
const reasonText = (reasons: readonly string[], note?: string) =>
  [...reasons.map((r) => `- ${r}`), ...(note?.trim() ? [note.trim()] : [])].join('\n') || null;

/** Design approval by another architect, then Ada (code v9). Runs after the `StageCompleted` that moves the card. */
export const designApprovalProjectors: Record<string, Projector> = {
  DesignReviewRequested: async (tx, e) => {
    const p = ev<'DesignReviewRequested'>(e).payload;
    const cur = episode(await docOf(tx, p.cardId), p.newEpisode, at(e));
    const doc: DesignApprovalDoc = {
      ...cur,
      route: 'architect',
      state: 'reviewing',
      designerAgentIds: union(cur.designerAgentIds, p.designerAgentIds),
    };
    // The designers never review their own design (the dispatcher's review guard reads this list).
    await save(tx, e, p.cardId, doc, ', excluded_agent_ids=$4::uuid[]', [doc.designerAgentIds]);
    await designActivity(
      tx,
      e,
      p.cardId,
      `Design review by another architect requested (round ${p.round})`,
      null,
      {},
    );
  },

  DesignApprovalDecided: async (tx, e) => {
    const p = ev<'DesignApprovalDecided'>(e).payload;
    const cur = episode(await docOf(tx, p.cardId), false, at(e));
    const name = p.by.name || ROLE_WORD[p.by.role];
    const decided = {
      role: p.by.role,
      ...(p.by.agentId ? { agentId: p.by.agentId } : {}),
      ...(p.by.userId ? { userId: p.by.userId } : {}),
      name,
      at: at(e),
      ...(p.note ? { note: p.note } : {}),
    };
    const reviewers = p.by.role === 'architect' && p.by.agentId ? [p.by.agentId] : [];
    const doc: DesignApprovalDoc =
      p.decision === 'approved'
        ? {
            ...cur,
            state: 'approved',
            reviewerAgentIds: union(cur.reviewerAgentIds, reviewers),
            decidedBy: decided,
          }
        : {
            ...cur,
            state: 'sent_back',
            reviewerAgentIds: union(cur.reviewerAgentIds, reviewers),
            sendBacks: cur.sendBacks + 1,
            lastSendBack: {
              role: p.by.role === 'ada' ? 'ada' : 'architect',
              agentId: p.by.agentId ?? '',
              name,
              reasons: p.reasons,
              criteriaMissed: p.criteriaMissed,
              ...(p.note ? { note: p.note } : {}),
              at: at(e),
            },
          };
    await save(tx, e, p.cardId, doc);
    const who = p.by.role === 'architect' ? `architect ${name}` : ROLE_WORD[p.by.role];
    await designActivity(
      tx,
      e,
      p.cardId,
      p.decision === 'approved' ? `Design approved by ${who}` : `Design sent back by ${who}`,
      reasonText(p.reasons, p.note),
      p.by,
    );
  },

  DesignApprovalEscalated: async (tx, e) => {
    const p = ev<'DesignApprovalEscalated'>(e).payload;
    const cur = episode(await docOf(tx, p.cardId), p.newEpisode, at(e));
    const doc: DesignApprovalDoc = {
      ...cur,
      route: p.to,
      state: p.to === 'ada' ? 'with_ada' : 'with_owner',
      designerAgentIds: union(cur.designerAgentIds, p.designerAgentIds),
    };
    await save(tx, e, p.cardId, doc);
    const why = {
      second_send_back: 'second send-back',
      no_second_architect: 'no other architect can review it',
      reviewer_gone: 'the reviewing architect is no longer available',
      ada_escalated: 'Ada asks the owner to decide',
    }[p.reason];
    await designActivity(
      tx,
      e,
      p.cardId,
      `Design approval escalated to ${p.to === 'ada' ? 'Ada' : 'the owner'}: ${why}`,
      reasonText(p.reasons, p.note),
      p.byAgentId ? { agentId: p.byAgentId } : {},
    );
  },
};

/**
 * Ada's or the owner's decision at the design gate (`ApprovalDecided` at `design_gate`): who decided, and on a send-back
 * the reasons, the count and the last send-back for the designer's next brief.
 */
export async function designGateDecided(
  tx: Tx,
  e: StoredEvent,
  cardId: string,
  decision: 'approved' | 'sent_back',
  by: { role: 'ada' | 'owner'; agentId?: string; userId?: string; name: string },
  note: string | null,
): Promise<void> {
  const cur = await docOf(tx, cardId);
  const base = episode(cur, false, at(e));
  const decided = {
    role: by.role,
    ...(by.agentId ? { agentId: by.agentId } : {}),
    ...(by.userId ? { userId: by.userId } : {}),
    name: by.name,
    at: at(e),
    ...(note ? { note } : {}),
  };
  const doc: DesignApprovalDoc =
    decision === 'approved'
      ? { ...base, route: by.role, state: 'approved', decidedBy: decided }
      : {
          ...base,
          route: by.role,
          state: 'sent_back',
          sendBacks: base.sendBacks + 1,
          lastSendBack: {
            role: by.role === 'ada' ? 'ada' : 'architect',
            agentId: by.agentId ?? '',
            name: by.name,
            reasons: [note?.trim() || 'sent back'],
            criteriaMissed: [],
            at: at(e),
          },
        };
  // The owner's own send-back stays the owner's (personSendBack reads `cards.approval`): only Ada's is a design send-back.
  if (decision === 'sent_back' && by.role === 'owner') delete doc.lastSendBack;
  await save(tx, e, cardId, doc);
}
