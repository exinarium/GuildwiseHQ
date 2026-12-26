import { OWNER_ONLY_LABEL, type OwnerOnly, ownerOnlyOf } from '../ceo/owner-only.ts';
import type { OwnerReservedKey } from '../ceo/policy.ts';
import { deskLevelOf } from './levels.ts';
import { PASSKEY_BOUND_SUBKINDS } from './passkey-approval.ts';

/**
 * Owner's decision D1 (GWP-606): on the owner's verified word Ada may approve a merge that needs the passkey today
 * (`large_merge`, a code approval step), but only into the project's working branch and only at the commit she showed.
 * The passkey button and its assertion stay as they are. False: those merges stay passkey only on this path.
 */
export const OWNER_WORD_MAY_APPROVE_BOUND_MERGES = true;

/** Why the owner's word cannot decide an item: an owner-only category, or one of this path's own stricter rows. */
export type OwnerWordCategory = OwnerOnly | 'merge_passkey' | 'access_rights' | 'unknown';

/** Words of the categories that are not on the shared owner-only list. */
export const OWNER_WORD_CATEGORY_LABEL: Record<Exclude<OwnerWordCategory, OwnerOnly>, string> = {
  merge_passkey: 'a merge that needs your passkey',
  access_rights: 'access and rights for agents, workstations or the platform',
  unknown: 'could not tell what this changes',
};

export const ownerWordCategoryLabel = (c: OwnerWordCategory): string =>
  c in OWNER_ONLY_LABEL
    ? OWNER_ONLY_LABEL[c as OwnerOnly]
    : OWNER_WORD_CATEGORY_LABEL[c as Exclude<OwnerWordCategory, OwnerOnly>];

/** Desk sub-kinds that are about who is on the team (making a role available is hiring). */
export const OWNER_WORD_MEMBER_SUBKINDS: ReadonlySet<string> = new Set(['definition', 'suspicious_role']);

/** Sub-kinds that widen Ada's own authority: an authorized standing order, a gate. */
const OWN_RIGHTS_ROWS: ReadonlySet<string> = new Set(['standing_order', 'gate']);

/** Sub-kinds the owner decides only where they stand (a workstation hold, a local step). */
const FAIL_SAFE_SUBKINDS: ReadonlySet<string> = new Set(['workstation_hold', 'workstation_local_step']);

/** Ada's recommendations the owner's word may accept ("Do it" / "Not now"); any other class needs the passkey. */
export const OWNER_WORD_RECOMMENDATION_CLASSES: ReadonlySet<string> = new Set([
  'card.release',
  'card.release_backoff',
  'card.reprioritise',
  'message.agent',
  'shift.stop',
  'agent.pause',
  'agent.resume',
  'desk.answer_question',
  'desk.triage',
  'desk.resolve_notice',
  'devops.request',
  'devops.ada_repair',
]);

/** Ada's own decision for review: the owner's word acknowledges or dismisses it; a correction has its own path. */
const CEO_DECISION = 'ceo_decision';

export interface OwnerWordGateFacts {
  kind: string;
  subkind: string | null;
  data: unknown;
  /** The server's own rule: closing the item as dismissed does nothing else. */
  dismissOnlyCloses: boolean;
  /** The resolution the call would make (approved, rejected, dismissed, acknowledged, answered). */
  resolution: string;
  /** For a `ceo_recommendation`: the reserved key of its stored action (server row). */
  reservedKey?: OwnerReservedKey | null | undefined;
  /** D1 as the server reads it; defaults to `OWNER_WORD_MAY_APPROVE_BOUND_MERGES`. */
  mayApproveBoundMerges?: boolean | undefined;
}

export type OwnerWordGate =
  | { ok: true; boundMerge?: true }
  | { ok: false; category: OwnerWordCategory; code: 'needs_passkey' };

const refuse = (category: OwnerWordCategory): OwnerWordGate => ({
  ok: false,
  category,
  code: 'needs_passkey',
});

/**
 * Whether the owner's word may decide this item, yes or no. Pure; fed from the server's own rows. Rule 1 is the shared
 * owner-only floor; rule 2 is this path's stricter rows. Fails safe: anything not allowed below needs the passkey.
 * `boundMerge` means the merge is allowed only into the working branch at the presented commit (the server checks it).
 */
export function ownerWordGate(f: OwnerWordGateFacts): OwnerWordGate {
  const data = (f.data && typeof f.data === 'object' ? f.data : {}) as Record<string, unknown>;
  const isRecommendation = f.subkind === 'ceo_recommendation';
  const cls = isRecommendation ? String(data.class ?? '') : '';
  const stored = isRecommendation ? storedOwnerOnlyFacts(data) : null;
  // Rule 1: the one shared list of what is always the owner's.
  const floor = ownerOnlyOf({
    cls,
    reservedKey: isRecommendation ? (f.reservedKey ?? stored?.reservedKey ?? null) : null,
    devopsProduction: stored?.devopsProduction === true,
    item: { kind: f.kind, subkind: f.subkind, data: f.data },
  });
  if (floor) return refuse(floor);
  // Rule 2: what the floor leaves open.
  const subkind = f.subkind ?? '';
  if (isRecommendation) {
    // The floor of the prepared call, stored when the recommendation was raised (reserved key, production work, the
    // target Desk item). Without it (an older recommendation) the owner's word cannot tell: the passkey decides.
    if (!OWNER_WORD_RECOMMENDATION_CLASSES.has(cls)) return refuse('access_rights');
    if (!stored) return refuse('unknown');
    return stored.category ? refuse(stored.category) : { ok: true };
  }
  if (subkind === CEO_DECISION)
    return f.resolution === 'acknowledged' || f.resolution === 'dismissed' ? { ok: true } : refuse('unknown');
  if (OWNER_WORD_MEMBER_SUBKINDS.has(subkind)) return refuse('members');
  if (OWN_RIGHTS_ROWS.has(subkind) || 'policy' in data || 'involvement' in data || 'delegation' in data)
    return refuse('own_rights');
  if (FAIL_SAFE_SUBKINDS.has(subkind)) return refuse('unknown');
  const { reason } = deskLevelOf({
    kind: f.kind,
    subkind: f.subkind,
    data: f.data,
    dismissOnlyCloses: f.dismissOnlyCloses,
  });
  switch (reason) {
    case 'question':
    case 'plan':
    case 'trusted_tool':
    case 'retry':
    case 'notice':
      return { ok: true };
    case 'merge':
      if (!PASSKEY_BOUND_SUBKINDS.has(subkind)) return { ok: true };
      // A "no" on a bound merge changes no code; a "yes" is D1.
      if (f.resolution !== 'approved') return { ok: true };
      return (f.mayApproveBoundMerges ?? OWNER_WORD_MAY_APPROVE_BOUND_MERGES)
        ? { ok: true, boundMerge: true }
        : refuse('merge_passkey');
    case 'release':
      // A test release the floor leaves open: this path stays stricter (owner's point a).
      return refuse('production_release');
    case 'grant':
    case 'step_up':
    case 'untrusted_tool':
      return refuse('access_rights');
    default:
      return refuse('unknown');
  }
}

/**
 * What the server stores on a `ceo_recommendation` when it is raised: the owner-only category of the prepared call (null
 * when it is not owner-only), its reserved key and whether the DevOps work names production.
 */
export interface RecommendationOwnerOnlyFacts {
  category: OwnerOnly | null;
  reservedKey: OwnerReservedKey | null;
  devopsProduction: boolean;
}

/** The stored facts of a recommendation, or null when they are missing or unreadable. */
export function storedOwnerOnlyFacts(data: Record<string, unknown>): RecommendationOwnerOnlyFacts | null {
  const s = data.ownerOnlyFacts;
  if (!s || typeof s !== 'object') return null;
  const o = s as Record<string, unknown>;
  const category = o.category;
  if (category !== null && !(typeof category === 'string' && Object.hasOwn(OWNER_ONLY_LABEL, category)))
    return null;
  if (o.reservedKey !== null && typeof o.reservedKey !== 'string') return null;
  return {
    category: category as OwnerOnly | null,
    reservedKey: o.reservedKey as OwnerReservedKey | null,
    devopsProduction: o.devopsProduction === true,
  };
}

/** The refusal line Ada reads back: what is needed and where to open it. */
export function ownerWordPasskeyText(title: string, category: OwnerWordCategory, itemId: string): string {
  return `"${title}" needs your passkey (${ownerWordCategoryLabel(category)}). Open it: ${ownerWordItemLink(itemId)}`;
}

export const ownerWordItemLink = (itemId: string): string => `/desk/${itemId}`;
