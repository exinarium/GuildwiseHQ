import { reservedKeyOfDesk } from '../ceo/policy.ts';
import { type DeskLevelFacts, deskLevelOf } from '../desk/levels.ts';
import { DESK_SUBKIND } from '../testing/index.ts';
import type { ApiScope } from './scopes.ts';

/**
 * The never-list gate for Desk items: what no API key can close, whatever its scopes (API-1 section 5). Pure: the
 * caller reads the facts from the server's own `desk_items` row, never from the request.
 */

export type NeverReason =
  | 'owner_reserved'
  | 'involvement_owner'
  | 'recipe_approval'
  | 'security_approval'
  | 'passkey_level'
  | 'plan_approval'
  | 'budget_extension'
  | 'not_environment';

/** The owner decisions a key never closes; a subset of the involvement kinds, named apart so the barrel stays unambiguous. */
export type OwnerDecisionKind =
  | 'design_approval'
  | 'hiring'
  | 'recipe_approval'
  | 'release_test'
  | 'release_production'
  | 'sensitive_code';

export interface KeyDeskFacts extends DeskLevelFacts {
  /** Whether the owner keeps this kind of decision at their involvement level (until levels are built: always true). */
  ownerKeeps: (kind: OwnerDecisionKind) => boolean;
}

/** Sub-kinds a key never closes: spending-like, owner approvals and holds. */
export const KEY_NEVER_SUBKINDS: ReadonlySet<string> = new Set([
  'recipe_approval',
  'stop_loss',
  'tester_loop',
  'size_exception',
  'approval_step',
  'ceo_decision',
  'ceo_recommendation',
  'manual_qa',
  'workstation_hold',
]);

export const OWNER_DECISION_KINDS: ReadonlySet<OwnerDecisionKind> = new Set([
  'design_approval',
  'hiring',
  'recipe_approval',
  'release_test',
  'release_production',
  'sensitive_code',
]);

/** Desk sub-kinds that count as environment items (`desk:answer:environment`). */
export const ENVIRONMENT_DESK_SUBKINDS: ReadonlySet<string> = new Set([
  DESK_SUBKIND.environmentProblem,
  DESK_SUBKIND.testEnvironment,
  DESK_SUBKIND.runStopTimeout,
  DESK_SUBKIND.handoffCheckBroken,
  DESK_SUBKIND.machineOverloaded,
]);

const NEVER_SUBKIND_REASON: Record<string, NeverReason> = {
  recipe_approval: 'recipe_approval',
  stop_loss: 'budget_extension',
  tester_loop: 'budget_extension',
  size_exception: 'budget_extension',
  approval_step: 'plan_approval',
  ceo_decision: 'owner_reserved',
  ceo_recommendation: 'owner_reserved',
  manual_qa: 'owner_reserved',
  workstation_hold: 'security_approval',
};

/** The involvement kind a Desk item belongs to, when it has one (the mapping grows with the involvement levels). */
export function involvementKindOfDesk(_kind: unknown, subkind: unknown): OwnerDecisionKind | null {
  return subkind === 'recipe_approval' ? 'recipe_approval' : null;
}

/** null = the key may try (the command's own permission check still runs); otherwise why not. */
export function keyMayCloseDeskItem(f: KeyDeskFacts, scopes: ReadonlySet<ApiScope>): NeverReason | null {
  const lvl = deskLevelOf(f);
  if (lvl.level === 'passkey')
    return lvl.reason === 'grant' || lvl.reason === 'secret_access' || lvl.reason === 'step_up'
      ? 'security_approval'
      : 'passkey_level';
  if (reservedKeyOfDesk(String(f.kind), typeof f.subkind === 'string' ? f.subkind : null))
    return 'owner_reserved';
  if (lvl.reason === 'plan') return 'plan_approval';
  if (lvl.reason === 'trusted_tool') return 'security_approval';
  const sub = typeof f.subkind === 'string' ? f.subkind : '';
  if (KEY_NEVER_SUBKINDS.has(sub)) return NEVER_SUBKIND_REASON[sub] ?? 'owner_reserved';
  const kind = involvementKindOfDesk(f.kind, f.subkind);
  if (kind && OWNER_DECISION_KINDS.has(kind) && f.ownerKeeps(kind)) return 'involvement_owner';
  if (!scopes.has('desk:answer:all') && !ENVIRONMENT_DESK_SUBKINDS.has(sub)) return 'not_environment';
  return null;
}

export const NEVER_REASON_TEXT: Record<NeverReason, string> = {
  owner_reserved: 'Only the owner can do this, in Guildwise (an owner-reserved matter)',
  involvement_owner: 'Only the owner can do this, in Guildwise (a decision the owner keeps)',
  recipe_approval: 'Only the owner can do this, in Guildwise (recipe approvals)',
  security_approval: 'Only the owner can do this, in Guildwise (security approvals)',
  passkey_level: 'Only the owner can do this, in Guildwise (it needs a passkey)',
  plan_approval: 'Only the owner can do this, in Guildwise (plan approvals)',
  budget_extension: 'Only the owner can do this, in Guildwise (budget and attempts)',
  not_environment: 'This key may answer environment items only',
};
