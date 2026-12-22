import { deskLevelOf } from '../desk/levels.ts';
import {
  INVOLVEMENT_KINDS,
  INVOLVEMENT_PRESETS,
  type Involvement,
  type InvolvementKind,
  type InvolvementLevel,
  involvementPreset,
  type SwitchValue,
} from './involvement-schema.ts';
import {
  type CeoMode,
  type CeoPolicy,
  clonePolicy,
  type OwnerReservedKey,
  reservedKeyOfDesk,
} from './policy.ts';

/**
 * The overlay that applies the owner's involvement level and switches (GW2-07 sections 3, 5, 6 and 7). The stored policy
 * stays the owner's own text; `applyInvolvement` gives the effective policy the CEO engine reads. Pure.
 */

/** How long an item held for Ada waits before it goes to the owner after all. */
export const INVOLVEMENT_HOLD_MINUTES = 120;
/** Arbitrations Ada may give a card at its stop-loss cap when the owner handed her that kind (GW2-07 open question 4). */
export const INVOLVEMENT_STOP_LOSS_ARBITRATIONS = 6;

/** Owner-reserved keys no level or switch can delegate (GW2-07 section 5). */
export const ALWAYS_YOURS_RESERVED: readonly OwnerReservedKey[] = [
  'production_deploy',
  'release_publish',
  'mass_cancel',
  'devops_destructive',
];

/** Desk decision levels Ada never resolves, whatever the switches say (GW2-07 section 5). */
export const NEVER_ADA_DESK_LEVELS: readonly string[] = ['secret_access', 'spending', 'deletion'];

/** Sub-kinds the owner is not asked about at Hands-off and Check-ins: Ada or the team decides (GW2-07 section 3). */
export const SECTION3_SUBKINDS: readonly string[] = [
  'ci_blocked',
  'flaky_suite',
  'regression_loop',
  'handoff_check_broken',
  'test_environment',
  'run_stop_timeout',
  'submodule_pin',
  'conflict_unresolved',
  'conflict_set_aside',
  'main_merge_skipped',
  'large_merge',
  'finalize_failed',
  'pr_review_timed_out_twice',
];

/** Sub-kinds that are only reported at Hands-off and Check-ins: closed at once with a "handled" record. */
export const REPORT_ONLY_SUBKINDS: readonly string[] = [
  'conflict_attempt',
  'branch_cleanup',
  'pr_notice',
  'regression_target_mismatch',
];

/** Sub-kinds that stay the owner's even though their Desk level is not one of the never-Ada levels. */
const KEPT_SUBKINDS: readonly string[] = [
  'not_pushed',
  'saved_work',
  'leftover_containers',
  'devops_card_worktree',
  'repo_empty',
  'main_branch_unset',
  'ship_release',
  'release_failed',
];

export const involvementOf = (p: CeoPolicy): Involvement => p.involvement ?? involvementPreset('hands_on');

const isDefaultHandsOn = (inv: Involvement): boolean =>
  inv.level === 'hands_on' && INVOLVEMENT_KINDS.every((k) => inv.kinds[k] === 'owner');

/** The switch of one kind. Release to production is Ada's only when the owner delegated `release_publish`. */
export function effectiveSwitch(p: CeoPolicy, kind: InvolvementKind): SwitchValue {
  if (kind === 'release_production') return p.delegated.includes('release_publish') ? 'ada' : 'owner';
  return involvementOf(p).kinds[kind];
}

/** Whether the effective value of a kind comes from a hand-set switch or from the level. */
export const switchBasis = (p: CeoPolicy, kind: InvolvementKind): 'switch' | 'level' =>
  involvementOf(p).handSet.includes(kind) ? 'switch' : 'level';

/** True when the owner still decides every kind and the level adds nothing. */
export const isHandsOn = (p: CeoPolicy): boolean => isDefaultHandsOn(involvementOf(p));

/** Class keys the overlay sets from one switch (read by `applyInvolvement` and `askMeKindOf`). */
export const INVOLVEMENT_CLASS_KIND: Readonly<Record<string, InvolvementKind>> = {
  'card.cancel': 'card_cancel',
  'agent.retire': 'hiring',
  'devops.approve': 'devops_outside',
};
/** Desk keys the overlay sets from one switch. */
export const INVOLVEMENT_DESK_KIND: Readonly<Record<string, InvolvementKind>> = {
  'approval:definition': 'hiring',
  'alert:recipe_approval': 'recipe_approval',
  'alert:deploy_release': 'release_test',
};
/** Sub-kinds whose item a switch governs (read by `involvementRoute` and `askMeKindOf`). */
export const INVOLVEMENT_SUBKIND_KIND: Readonly<Record<string, InvolvementKind>> = {
  environment_problem: 'environment_problem',
  stop_loss: 'budget_extension',
  tester_loop: 'budget_extension',
  requirement_gap: 'finish_without',
  recipe_approval: 'recipe_approval',
  deploy_release: 'release_test',
};

/**
 * The switch at "Ask me" that governs this call, or null (GW2-07 4.1: a switch at "Ask me" is never lifted by "go with
 * your recommendations"). `p` is the STORED policy. Reads `effectiveSwitch`, not `involvementRoute`. Approval steps and
 * DevOps approvals are covered by `prepared.ownerKeeps` in their own actions.
 */
export function askMeKindOf(
  p: CeoPolicy,
  cls: string,
  item?: { kind: string; subkind: string | null } | null,
): InvolvementKind | null {
  const owns = (k: InvolvementKind | undefined): InvolvementKind | null =>
    k && effectiveSwitch(p, k) === 'owner' ? k : null;
  const byClass = owns(INVOLVEMENT_CLASS_KIND[cls]);
  if (byClass) return byClass;
  if (!item) return null;
  const byDesk =
    owns(INVOLVEMENT_DESK_KIND[`${item.kind}:${item.subkind ?? ''}`]) ??
    owns(INVOLVEMENT_DESK_KIND[`${item.kind}:*`]);
  if (byDesk) return byDesk;
  return owns(item.subkind ? INVOLVEMENT_SUBKIND_KIND[item.subkind] : undefined);
}

const setClass = (p: CeoPolicy, cls: string, mode: CeoMode): void => {
  if (p.classes[cls]?.mode === 'never') return;
  p.classes[cls] = { mode };
};
const setDesk = (p: CeoPolicy, key: string, mode: CeoMode): void => {
  if (p.desk[key] === 'never') return;
  p.desk[key] = mode;
};
const setDelegated = (p: CeoPolicy, key: OwnerReservedKey, on: boolean): void => {
  if ((ALWAYS_YOURS_RESERVED as readonly string[]).includes(key)) return;
  const has = p.delegated.includes(key);
  if (on && !has) p.delegated = [...p.delegated, key];
  if (!on && has) p.delegated = p.delegated.filter((k) => k !== key);
};

/**
 * The effective policy for the level and switches. Identity for Hands-on with every switch at the owner. An explicit
 * `never` is never lifted; hard-never classes, the limits, the confidence threshold and the always-yours keys are never
 * touched. Release to production, `repo_create`, `vault_conflict`, `budget_paused`, `working_branch` and `manual_qa`
 * are not touched either (GW2-07 section 5 over section 6).
 */
export function applyInvolvement(p: CeoPolicy): CeoPolicy {
  const inv = involvementOf(p);
  if (isDefaultHandsOn(inv)) return p;
  const e = clonePolicy(p);
  const mode = (k: InvolvementKind): CeoMode => (inv.kinds[k] === 'ada' ? 'decide' : 'recommend');
  const ada = (k: InvolvementKind): boolean => inv.kinds[k] === 'ada';
  const loose = inv.level !== 'hands_on';

  // Approval steps: the action decides per step which switch governs it (design gate, sensitive code, section 3).
  setClass(e, 'card.approve_step', loose || ada('design_approval') ? 'decide' : 'recommend');
  setDelegated(e, 'finalize_merge', ada('finish_without'));
  for (const [cls, k] of Object.entries(INVOLVEMENT_CLASS_KIND)) setClass(e, cls, mode(k));
  for (const [key, k] of Object.entries(INVOLVEMENT_DESK_KIND)) setDesk(e, key, mode(k));
  setDelegated(e, 'definition_approval', ada('hiring'));

  // GW2-07 section 3: CI and pins are never asked of the owner below Hands-on, so the operator may act on them.
  if (loose) {
    setClass(e, 'ci.fix_card', 'decide');
    setClass(e, 'delivery.pin_bump', 'decide');
  }

  // Level-only rows (GW2-07 section 6, second table).
  setDelegated(e, 'completion_action', inv.level !== 'hands_on');
  setDelegated(e, 'outbound', inv.level === 'hands_off');
  setDelegated(e, 'taste_rules', inv.level === 'hands_off');
  return e;
}

export interface RouteFacts {
  approvalStage?: string | undefined;
  highRisk?: boolean | undefined;
  /** An approval raised because a computer's local safety switch is off. */
  devopsSwitchItem?: boolean | undefined;
  /** A DevOps request that destroys or changes production. */
  destructive?: boolean | undefined;
  /**
   * Whether the item is addressed to the organization Owner. `false` (a starter's or a member's approval step, a DevOps
   * approval for another person's computer) keeps an approval step or a DevOps approval with its addressee: the level
   * only hands over what is the owner's to hand over. `undefined` when the caller has already checked it.
   */
  addresseeIsOwner?: boolean | undefined;
  data?: unknown;
}

/** Where a Desk item goes under the involvement level: the owner, Ada (held off the owner's Desk), or a report line. */
export type InvolvementRoute = 'owner' | 'ada' | 'report';

export function involvementRoute(
  p: CeoPolicy,
  kind: string,
  subkind: string | null | undefined,
  facts: RouteFacts = {},
): InvolvementRoute {
  const inv = involvementOf(p);
  if (isDefaultHandsOn(inv)) return 'owner';
  const sub = subkind ?? '';
  const reserved = reservedKeyOfDesk(kind, sub);
  const level = deskLevelOf({ kind, subkind, data: facts.data, dismissOnlyCloses: false }).reason;
  if (NEVER_ADA_DESK_LEVELS.includes(level)) return 'owner';
  if (reserved && (ALWAYS_YOURS_RESERVED as readonly string[]).includes(reserved) && sub !== 'devops')
    return 'owner';
  if (KEPT_SUBKINDS.includes(sub)) return 'owner';
  const lowLevel = inv.level !== 'hands_on';
  if (lowLevel && REPORT_ONLY_SUBKINDS.includes(sub)) return 'report';
  if (lowLevel && SECTION3_SUBKINDS.includes(sub)) return 'ada';
  const by = (k: InvolvementKind): InvolvementRoute => (effectiveSwitch(p, k) === 'ada' ? 'ada' : 'owner');
  const notTheOwners = facts.addresseeIsOwner === false;
  if (sub === 'approval_step' || (kind === 'approval' && sub === 'approval_step')) {
    if (notTheOwners) return 'owner';
    if (facts.approvalStage === 'design_gate') return by('design_approval');
    if (facts.highRisk) return by('sensitive_code');
    return lowLevel ? 'ada' : 'owner';
  }
  const subKind = INVOLVEMENT_SUBKIND_KIND[sub];
  if (subKind) return by(subKind);
  if (kind === 'approval' && sub === 'devops') {
    if (notTheOwners || facts.devopsSwitchItem || facts.destructive) return 'owner';
    return by('devops_outside');
  }
  return 'owner';
}

/**
 * The reserved key of an item, once the level has been applied: a DevOps approval that destroys nothing is no longer
 * `devops_destructive` when the owner handed that kind to Ada, and the section 3 merges are no longer `finalize_merge`.
 */
export function involvementReservedKey(
  p: CeoPolicy,
  kind: string,
  subkind: string | null | undefined,
  facts: RouteFacts = {},
): OwnerReservedKey | null {
  const key = reservedKeyOfDesk(kind, subkind);
  if (!key) return null;
  const inv = involvementOf(p);
  if (isDefaultHandsOn(inv)) return key;
  if (
    key === 'devops_destructive' &&
    !facts.destructive &&
    !facts.devopsSwitchItem &&
    facts.addresseeIsOwner !== false
  )
    return effectiveSwitch(p, 'devops_outside') === 'ada' ? null : key;
  if (key === 'finalize_merge' && inv.level !== 'hands_on' && subkind && SECTION3_SUBKINDS.includes(subkind))
    return null;
  return key;
}

const LEVEL_ORDER: Record<InvolvementLevel, number> = { hands_on: 0, check_ins: 1, hands_off: 2 };

/**
 * The block after the owner moves to another level (GW2-07 7.2): the level's preset, except that a stricter switch the
 * owner set by hand stays, and a looser one goes back unless it is listed in `keepLooser`.
 */
export function changeLevel(
  cur: Involvement | undefined,
  level: InvolvementLevel,
  keepLooser: readonly InvolvementKind[] = [],
): Involvement {
  const next = involvementPreset(level);
  const old = cur ?? involvementPreset('hands_on');
  const handSet: InvolvementKind[] = [];
  for (const k of old.handSet) {
    const target = INVOLVEMENT_PRESETS[level][k];
    const mine = old.kinds[k];
    const stricter = mine === 'owner' && target === 'ada';
    const looser = mine === 'ada' && target === 'owner';
    if (stricter || (looser && keepLooser.includes(k))) {
      next.kinds[k] = mine;
      handSet.push(k);
    }
  }
  next.handSet = handSet;
  if (old.goWithRecommendationsSet) {
    next.goWithRecommendations = old.goWithRecommendations;
    next.goWithRecommendationsSet = true;
  }
  return next;
}

/** What a change from `before` to `after` hands to Ada: the labels the owner must confirm. Empty when it only tightens. */
export function involvementLoosening(before: CeoPolicy, after: CeoPolicy): string[] {
  const a = involvementOf(before);
  const b = involvementOf(after);
  const out: string[] = [];
  for (const k of INVOLVEMENT_KINDS) if (a.kinds[k] === 'owner' && b.kinds[k] === 'ada') out.push(k);
  if (!a.goWithRecommendations && b.goWithRecommendations) out.push('go_with_recommendations');
  if (LEVEL_ORDER[b.level] > LEVEL_ORDER[a.level]) out.push(`level:${b.level}`);
  return out;
}
