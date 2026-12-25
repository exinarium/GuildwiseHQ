import { describe, expect, it } from 'vitest';
import {
  ALWAYS_YOURS_RESERVED,
  applyInvolvement,
  type CeoMode,
  type CeoPolicy,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  governedChanges,
  INVOLVEMENT_CLASS_KIND,
  INVOLVEMENT_DESK_KIND,
  INVOLVEMENT_GOVERNED_RESERVED,
  INVOLVEMENT_KINDS,
  INVOLVEMENT_LEVELS,
  type Involvement,
  type InvolvementKind,
  involvementGovernedRows,
  involvementOf,
  involvementPreset,
  keepGovernedRows,
  type OwnerReservedKey,
} from '../src/index.ts';

const at = (level: 'hands_on' | 'check_ins' | 'hands_off', p = DEFAULT_CEO_POLICY): CeoPolicy => ({
  ...clonePolicy(p),
  involvement: involvementPreset(level),
});
const find = (p: CeoPolicy, kind: string, key: string) =>
  involvementGovernedRows(p).find((r) => r.kind === kind && r.key === key);

describe('involvementGovernedRows', () => {
  it('is empty for Hands-on with every switch at the owner', () => {
    expect(involvementGovernedRows(DEFAULT_CEO_POLICY)).toEqual([]);
    expect(involvementGovernedRows(at('hands_on'))).toEqual([]);
  });

  it('lists the rows Check-ins sets, with their values', () => {
    const p = at('check_ins');
    expect(find(p, 'class', 'card.approve_step')).toMatchObject({ mode: 'decide' });
    expect(find(p, 'class', 'card.cancel')).toMatchObject({ mode: 'decide' });
    expect(find(p, 'class', 'agent.retire')).toMatchObject({ mode: 'recommend' });
    expect(find(p, 'class', 'devops.approve')).toMatchObject({ mode: 'decide' });
    expect(find(p, 'class', 'ci.fix_card')).toMatchObject({ mode: 'decide' });
    expect(find(p, 'class', 'card.order')).toMatchObject({ mode: 'decide' });
    expect(find(p, 'class', 'delivery.pin_bump')).toMatchObject({ mode: 'decide' });
    for (const key of Object.keys(INVOLVEMENT_DESK_KIND)) expect(find(p, 'desk', key)).toBeDefined();
    expect(find(p, 'reserved', 'finalize_merge')).toMatchObject({ on: true });
    expect(find(p, 'reserved', 'definition_approval')).toMatchObject({ on: false });
    expect(find(p, 'reserved', 'completion_action')).toMatchObject({ on: true });
    expect(find(p, 'reserved', 'outbound')).toMatchObject({ on: false });
    expect(find(p, 'reserved', 'taste_rules')).toMatchObject({ on: false });
  });

  it('lists Ada deciding everything at Hands-off, and never an always-yours key', () => {
    const p = at('hands_off');
    expect(find(p, 'class', 'agent.retire')).toMatchObject({ mode: 'decide' });
    expect(find(p, 'reserved', 'outbound')).toMatchObject({ on: true });
    expect(find(p, 'reserved', 'taste_rules')).toMatchObject({ on: true });
    for (const k of ALWAYS_YOURS_RESERVED) expect(find(p, 'reserved', k)).toBeUndefined();
  });

  it('lists rows at Hands-on once one switch is set by hand, without the loose-only rows', () => {
    const inv = involvementPreset('hands_on');
    inv.kinds.card_cancel = 'ada';
    inv.handSet = ['card_cancel'];
    const p = { ...clonePolicy(DEFAULT_CEO_POLICY), involvement: inv };
    expect(find(p, 'class', 'card.cancel')).toMatchObject({ mode: 'decide' });
    expect(find(p, 'class', 'ci.fix_card')).toBeUndefined();
    expect(find(p, 'class', 'card.order')).toBeUndefined();
  });

  it('does not govern a class or desk row the owner stored as never', () => {
    const p = at('check_ins');
    p.classes['card.cancel'] = { mode: 'never' };
    p.desk['alert:recipe_approval'] = 'never';
    expect(find(p, 'class', 'card.cancel')).toBeUndefined();
    expect(find(p, 'desk', 'alert:recipe_approval')).toBeUndefined();
    expect(applyInvolvement(p).classes['card.cancel']?.mode).toBe('never');
  });

  it('covers exactly the static reserved list', () => {
    const seen = new Set<string>();
    for (const level of INVOLVEMENT_LEVELS)
      for (const r of involvementGovernedRows(at(level))) if (r.kind === 'reserved') seen.add(r.key);
    expect([...seen].sort()).toEqual([...INVOLVEMENT_GOVERNED_RESERVED].sort());
  });
});

/** A frozen copy of the overlay as it was before it became a table of writes. */
function legacyApply(p: CeoPolicy): CeoPolicy {
  const inv = involvementOf(p);
  if (inv.level === 'hands_on' && INVOLVEMENT_KINDS.every((k) => inv.kinds[k] === 'owner')) return p;
  const e = clonePolicy(p);
  const setClass = (cls: string, mode: CeoMode) => {
    if (e.classes[cls]?.mode === 'never') return;
    e.classes[cls] = { mode };
  };
  const setDesk = (key: string, mode: CeoMode) => {
    if (e.desk[key] === 'never') return;
    e.desk[key] = mode;
  };
  const setDelegated = (key: OwnerReservedKey, on: boolean) => {
    if ((ALWAYS_YOURS_RESERVED as readonly string[]).includes(key)) return;
    const has = e.delegated.includes(key);
    if (on && !has) e.delegated = [...e.delegated, key];
    if (!on && has) e.delegated = e.delegated.filter((k) => k !== key);
  };
  const mode = (k: InvolvementKind): CeoMode => (inv.kinds[k] === 'ada' ? 'decide' : 'recommend');
  const ada = (k: InvolvementKind) => inv.kinds[k] === 'ada';
  const loose = inv.level !== 'hands_on';
  setClass('card.approve_step', loose || ada('design_approval') ? 'decide' : 'recommend');
  setDelegated('finalize_merge', ada('finish_without'));
  for (const [cls, k] of Object.entries(INVOLVEMENT_CLASS_KIND)) setClass(cls, mode(k));
  for (const [key, k] of Object.entries(INVOLVEMENT_DESK_KIND)) setDesk(key, mode(k));
  setDelegated('definition_approval', ada('hiring'));
  if (loose) {
    setClass('ci.fix_card', 'decide');
    setClass('card.order', 'decide');
    setClass('delivery.pin_bump', 'decide');
    setClass('devops.ada_repair', inv.level === 'hands_off' ? 'decide' : 'recommend');
  }
  setDelegated('completion_action', inv.level !== 'hands_on');
  setDelegated('outbound', inv.level === 'hands_off');
  setDelegated('taste_rules', inv.level === 'hands_off');
  return e;
}

describe('applyInvolvement equals the overlay before the refactor', () => {
  it('for every level, switch value and stored variant', () => {
    const variants: Array<(p: CeoPolicy) => void> = [
      () => {},
      (p) => {
        p.classes['card.cancel'] = { mode: 'never' };
        p.desk['approval:definition'] = 'never';
      },
      (p) => {
        p.delegated = ['outbound', 'working_branch', 'completion_action', 'finalize_merge'];
      },
      (p) => {
        p.delegated = ['taste_rules', 'definition_approval', 'production_deploy'];
        p.classes['ci.fix_card'] = { mode: 'recommend' };
      },
    ];
    for (const level of INVOLVEMENT_LEVELS)
      for (const value of ['owner', 'ada'] as const)
        for (const kind of [null, ...INVOLVEMENT_KINDS])
          for (const v of variants) {
            const inv: Involvement = involvementPreset(level);
            if (kind) {
              inv.kinds[kind] = value;
              inv.handSet = [kind];
            }
            const p = { ...clonePolicy(DEFAULT_CEO_POLICY), involvement: inv };
            v(p);
            expect(applyInvolvement(p)).toEqual(legacyApply(p));
          }
  });
});

describe('governedChanges', () => {
  it('finds a changed governed row and ignores an ungoverned one', () => {
    const stored = at('check_ins');
    const next = clonePolicy(stored);
    next.classes['card.cancel'] = { mode: 'never' };
    expect(governedChanges(stored, next).map((r) => r.key)).toEqual(['card.cancel']);
    const other = clonePolicy(stored);
    other.classes['card.reprioritise'] = { mode: 'never' };
    expect(governedChanges(stored, other)).toEqual([]);
  });

  it('treats a missing class as recommend', () => {
    const stored = at('check_ins');
    delete stored.classes['agent.retire'];
    const next = clonePolicy(stored);
    next.classes['agent.retire'] = { mode: 'recommend' };
    expect(governedChanges(stored, next)).toEqual([]);
  });

  it('gives nothing for a level change alone, and finds a row governed only by the new level', () => {
    const stored = at('hands_on');
    const next = { ...clonePolicy(stored), involvement: involvementPreset('check_ins') };
    expect(governedChanges(stored, next)).toEqual([]);
    next.classes['card.cancel'] = { mode: 'never' };
    expect(governedChanges(stored, next).map((r) => r.key)).toEqual(['card.cancel']);
  });

  it('finds a changed governed reserved or desk row', () => {
    const stored = at('check_ins');
    stored.delegated = [...stored.delegated, 'finalize_merge'];
    const next = clonePolicy(stored);
    next.delegated = next.delegated.filter((k) => k !== 'finalize_merge');
    next.desk['alert:recipe_approval'] = 'never';
    expect(
      governedChanges(stored, next)
        .map((r) => r.key)
        .sort(),
    ).toEqual(['alert:recipe_approval', 'finalize_merge']);
  });
});

describe('keepGovernedRows', () => {
  it('copies governed rows from the source and leaves the rest of the target', () => {
    const source = at('check_ins');
    source.classes['card.cancel'] = { mode: 'recommend' };
    source.classes['card.reprioritise'] = { mode: 'never' };
    source.delegated = source.delegated.filter((k) => k !== 'finalize_merge');
    const target = clonePolicy(DEFAULT_CEO_POLICY);
    target.delegated = [...target.delegated, 'finalize_merge'];
    const out = keepGovernedRows(target, source);
    expect(out.classes['card.cancel']?.mode).toBe('recommend');
    expect(out.classes['card.reprioritise']).toEqual(DEFAULT_CEO_POLICY.classes['card.reprioritise']);
    expect(out.delegated).not.toContain('finalize_merge');
  });
});
