import { type DeskItemDecision, type DeskItemDto, deskDecisionFor } from '@aom/shared';
import type { Row } from '../db/sql.ts';
import { isDecisionItem } from '../queries/desk-attention.ts';

/** What the read side knows about an item beyond its row (worked out once per item; never queried again here). */
export interface DeskDecisionLive {
  /** Approving needs the owner's passkey (the server's existing rule: `passkeyApproval`). */
  passkey?: boolean;
  releaseVersion?: string | null;
}

/**
 * The choices of a Desk item and its one recommended choice, derived from the row when the item is read (so items that
 * waited before the registry existed get their buttons too). Precedence: Ada, then the asker, then the kind's default.
 * The passkey flag only reports what the server already requires; it never changes who may decide.
 */
export function deskDecisionOf(r: Row, live: DeskDecisionLive = {}): DeskItemDecision | null {
  const data = (r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>;
  const ceo = r.ceo_recommendation as {
    option?: string | null;
    text?: string | null;
    reason?: string;
  } | null;
  return deskDecisionFor({
    kind: r.kind,
    subkind: r.subkind ?? null,
    status: r.status,
    blocking: r.blocking === true,
    isDecision: isDecisionItem(r.kind, r.subkind ?? null),
    options: Array.isArray(r.options) ? r.options : [],
    recommendation: r.recommendation ?? null,
    recommendationReason: typeof data.recommendationReason === 'string' ? data.recommendationReason : null,
    askerName: r.agent_name ?? r.asked_by_user_name ?? r.asked_by_role ?? null,
    ada: ceo ? { option: ceo.option ?? null, text: ceo.text ?? null, reason: ceo.reason ?? null } : null,
    ceoName: typeof r.ceo_name === 'string' ? r.ceo_name : null,
    passkey: live.passkey === true,
    data,
    releaseVersion: live.releaseVersion ?? null,
  });
}

/** The DTO with its `decision` (set only when the item asks something). */
export function withDecision(dto: DeskItemDto, r: Row): DeskItemDto {
  const decision = deskDecisionOf(r, {
    passkey: !!dto.passkeyApproval,
    releaseVersion: dto.release?.recommended?.version ?? null,
  });
  return decision ? { ...dto, decision } : dto;
}
