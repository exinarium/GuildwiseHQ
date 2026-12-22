import { changeLevel, effectiveSwitch, involvementLoosening, involvementOf } from './involvement.ts';
import {
  INVOLVEMENT_KINDS,
  INVOLVEMENT_PRESETS,
  type Involvement,
  type InvolvementKind,
  type InvolvementLevel,
  type SwitchValue,
} from './involvement-schema.ts';
import { INVOLVEMENT_KIND_WORDS } from './involvement-words.ts';
import {
  type CeoPolicy,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  OWNER_RESERVED_LABEL,
  type OwnerReservedKey,
} from './policy.ts';

/**
 * Pure helpers for Settings > Ada (GW2-07 7.2 and 8.2), built on the overlay in `involvement.ts`. They only build the
 * policy to save; the server stores what parses and decides nothing here.
 */

/** Reserved keys the overlay sets from a switch or a level (a mirror of `applyInvolvement`; a test probes it). */
export const INVOLVEMENT_GOVERNED_RESERVED: readonly OwnerReservedKey[] = [
  'finalize_merge',
  'definition_approval',
  'completion_action',
  'outbound',
  'taste_rules',
];

/** The two keys that together hand "Release to production" to Ada. */
const RELEASE_KEYS: readonly OwnerReservedKey[] = ['production_deploy', 'release_publish'];

/** "Changed by you": hand-set and different from the current level's preset. */
export const changedByYou = (inv: Involvement, kind: InvolvementKind): boolean =>
  inv.handSet.includes(kind) && inv.kinds[kind] !== INVOLVEMENT_PRESETS[inv.level][kind];

const withInvolvement = (p: CeoPolicy, change: (inv: Involvement) => void): CeoPolicy => {
  const next = clonePolicy({ ...p, involvement: involvementOf(p) });
  change(next.involvement as Involvement);
  return next;
};

/** One switch set by hand: the value is set and the kind is added to `handSet` (once). */
export function setSwitch(p: CeoPolicy, kind: InvolvementKind, value: SwitchValue): CeoPolicy {
  if (kind === 'release_production')
    throw new Error(
      'Release to production is handed to Ada only through the release and production deploy keys',
    );
  return withInvolvement(p, (inv) => {
    inv.kinds[kind] = value;
    if (!inv.handSet.includes(kind)) inv.handSet.push(kind);
  });
}

/** "Go with your recommendations" set by hand: a later level change keeps it. */
export const setGoWith = (p: CeoPolicy, on: boolean): CeoPolicy =>
  withInvolvement(p, (inv) => {
    inv.goWithRecommendations = on;
    inv.goWithRecommendationsSet = true;
  });

/** Whether this save gives Ada more freedom, so the server needs `confirmDelegation` (the screen's dialog is the confirm). */
export const needsConfirm = (saved: CeoPolicy, next: CeoPolicy): boolean =>
  involvementLoosening(saved, next).length > 0 || next.delegated.some((k) => !saved.delegated.includes(k));

/** One thing the owner handed to Ada and may keep when the level changes. */
export interface KeepChoice {
  id: string;
  label: string;
  kind?: InvolvementKind;
  reserved?: OwnerReservedKey[];
}

export interface LevelChangePlan {
  to: InvolvementLevel;
  /** Kinds that go from "Ada decides" to "Ask me" (nothing kept). */
  nowAskYou: InvolvementKind[];
  /** Kinds that go from "Ask me" to "Ada decides" (nothing kept). */
  nowAdaDecides: InvolvementKind[];
  /** Hand-set "Ask me" switches that stay, because the new level would give them to Ada. */
  staySet: InvolvementKind[];
  /** What the owner handed to Ada by hand and may keep; every one is off unless named in `apply`. */
  keepChoices: KeepChoice[];
  goWith: { from: boolean; to: boolean };
  /** The level or a switch moves towards Ada deciding (with nothing kept). */
  moreFreedom: boolean;
  /** The kinds that change when the ticked choices are kept. */
  diff(keep: readonly string[]): { nowAskYou: InvolvementKind[]; nowAdaDecides: InvolvementKind[] };
  apply(keep: readonly string[]): { policy: CeoPolicy; confirmDelegation: boolean };
}

const releaseChoice = (p: CeoPolicy): KeepChoice | null => {
  const present = RELEASE_KEYS.filter((k) => p.delegated.includes(k));
  if (present.length === 0) return null;
  return {
    id: 'release_production',
    label: INVOLVEMENT_KIND_WORDS.release_production.label,
    reserved: present,
  };
};

/** The level-change sheet of GW2-07 7.2 as data. */
export function planLevelChange(p: CeoPolicy, to: InvolvementLevel): LevelChangePlan {
  const cur = involvementOf(p);
  const preset = INVOLVEMENT_PRESETS[to];

  const staySet = cur.handSet.filter((k) => cur.kinds[k] === 'owner' && preset[k] === 'ada');
  const keepChoices: KeepChoice[] = [];
  for (const k of cur.handSet)
    if (cur.kinds[k] === 'ada' && preset[k] === 'owner')
      keepChoices.push({ id: k, label: INVOLVEMENT_KIND_WORDS[k].label, kind: k });
  const own = p.delegated.filter(
    (k) =>
      !INVOLVEMENT_GOVERNED_RESERVED.includes(k) &&
      !DEFAULT_CEO_POLICY.delegated.includes(k) &&
      !RELEASE_KEYS.includes(k),
  );
  const release = releaseChoice(p);
  if (release) keepChoices.push(release);
  for (const k of own) keepChoices.push({ id: k, label: OWNER_RESERVED_LABEL[k], reserved: [k] });

  const apply = (keep: readonly string[]) => {
    const keptKinds = keepChoices.flatMap((c) => (c.kind && keep.includes(c.id) ? [c.kind] : []));
    const removed = keepChoices.flatMap((c) => (c.reserved && !keep.includes(c.id) ? c.reserved : []));
    const next = clonePolicy(p);
    next.involvement = changeLevel(cur, to, keptKinds);
    next.delegated = p.delegated.filter((k) => !removed.includes(k));
    return { policy: next, confirmDelegation: needsConfirm(p, next) };
  };

  const diff = (keep: readonly string[]) => {
    const after = apply(keep).policy;
    const nowAskYou: InvolvementKind[] = [];
    const nowAdaDecides: InvolvementKind[] = [];
    for (const k of INVOLVEMENT_KINDS) {
      const a = effectiveSwitch(p, k);
      const b = effectiveSwitch(after, k);
      if (a === 'ada' && b === 'owner') nowAskYou.push(k);
      if (a === 'owner' && b === 'ada') nowAdaDecides.push(k);
    }
    return { nowAskYou, nowAdaDecides };
  };

  const base = apply([]).policy;
  return {
    to,
    ...diff([]),
    staySet,
    keepChoices,
    goWith: { from: cur.goWithRecommendations, to: involvementOf(base).goWithRecommendations },
    moreFreedom: involvementLoosening(p, base).length > 0,
    diff,
    apply,
  };
}
