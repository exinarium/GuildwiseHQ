import { describe, expect, it } from 'vitest';
import {
  applyInvolvement,
  changedByYou,
  changeLevel,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  effectiveSwitch,
  INVOLVEMENT_GOVERNED_RESERVED,
  INVOLVEMENT_KIND_LABEL,
  INVOLVEMENT_KIND_WORDS,
  INVOLVEMENT_KINDS,
  INVOLVEMENT_LEVELS,
  type Involvement,
  type InvolvementKind,
  type InvolvementLevel,
  InvolvementSchema,
  involvementOf,
  involvementPreset,
  needsConfirm,
  OWNER_RESERVED_KEYS,
  planLevelChange,
  setGoWith,
  setSwitch,
} from '../src/index.ts';

const withInv = (inv: Involvement) => ({ ...clonePolicy(DEFAULT_CEO_POLICY), involvement: inv });
const at = (l: InvolvementLevel) => withInv(involvementPreset(l));

describe('words', () => {
  it('give every kind its GW2-07 label, and the server messages use them', () => {
    expect(INVOLVEMENT_KIND_WORDS.finish_without.label).toBe('Finish without a requirement');
    expect(INVOLVEMENT_KIND_WORDS.hiring.label).toBe('Hiring and new roles');
    for (const k of INVOLVEMENT_KINDS)
      expect(INVOLVEMENT_KIND_LABEL[k]).toBe(INVOLVEMENT_KIND_WORDS[k].label);
  });
});

describe('setSwitch and setGoWith', () => {
  it('sets the value, marks the kind hand-set once and leaves the rest alone', () => {
    const p = setSwitch(setSwitch(at('check_ins'), 'design_approval', 'ada'), 'design_approval', 'ada');
    const inv = involvementOf(p);
    expect(inv.kinds.design_approval).toBe('ada');
    expect(inv.handSet).toEqual(['design_approval']);
    expect(inv.level).toBe('check_ins');
    expect(inv.kinds.hiring).toBe('owner');
    expect(InvolvementSchema.safeParse(inv).success).toBe(true);
  });

  it('does not change the policy it was given', () => {
    const p = at('check_ins');
    setSwitch(p, 'hiring', 'ada');
    expect(involvementOf(p).kinds.hiring).toBe('owner');
  });

  it('writes an explicit block for an organization without one', () => {
    const p = setSwitch(clonePolicy(DEFAULT_CEO_POLICY), 'card_cancel', 'ada');
    expect(p.involvement?.level).toBe('hands_on');
  });

  it('refuses the release switch', () => {
    expect(() => setSwitch(at('hands_off'), 'release_production', 'ada')).toThrow();
  });

  it('marks go-with as set by hand', () => {
    const p = setGoWith(at('hands_on'), true);
    expect(involvementOf(p).goWithRecommendations).toBe(true);
    expect(involvementOf(p).goWithRecommendationsSet).toBe(true);
    expect(InvolvementSchema.safeParse(involvementOf(p)).success).toBe(true);
  });
});

describe('changedByYou', () => {
  it('is true only for a hand-set switch that differs from the level', () => {
    const p = setSwitch(at('check_ins'), 'hiring', 'ada');
    const inv = involvementOf(p);
    expect(changedByYou(inv, 'hiring')).toBe(true);
    expect(changedByYou(inv, 'design_approval')).toBe(false);
    const same = involvementOf(setSwitch(at('check_ins'), 'hiring', 'owner'));
    expect(changedByYou(same, 'hiring')).toBe(false);
  });
});

describe('needsConfirm', () => {
  it('is true for each loosening and false for taking freedom away', () => {
    const base = at('check_ins');
    expect(needsConfirm(base, setSwitch(base, 'hiring', 'ada'))).toBe(true);
    expect(needsConfirm(base, setGoWith(base, true))).toBe(true);
    expect(needsConfirm(at('hands_on'), at('hands_off'))).toBe(true);
    const loose = at('hands_off');
    expect(needsConfirm(loose, setSwitch(loose, 'hiring', 'owner'))).toBe(false);
    expect(needsConfirm(loose, setGoWith(loose, false))).toBe(false);
    expect(needsConfirm(loose, at('hands_on'))).toBe(false);
  });

  it('is true when a delegated key is added', () => {
    const base = at('check_ins');
    expect(needsConfirm(base, { ...base, delegated: [...base.delegated, 'repo_create'] })).toBe(true);
  });
});

describe('INVOLVEMENT_GOVERNED_RESERVED', () => {
  it('equals the reserved keys applyInvolvement sets', () => {
    const touched = new Set<string>();
    const policies = [
      involvementPreset('hands_off'),
      involvementPreset('check_ins'),
      involvementPreset('hands_on'),
      ...INVOLVEMENT_LEVELS.flatMap((level) =>
        (['ada', 'owner'] as const).map((v) => {
          const inv = involvementPreset(level);
          for (const k of INVOLVEMENT_KINDS) if (k !== 'release_production') inv.kinds[k] = v;
          return inv;
        }),
      ),
    ];
    for (const inv of policies)
      for (const delegated of [[...OWNER_RESERVED_KEYS], []]) {
        const stored = { ...clonePolicy(DEFAULT_CEO_POLICY), delegated, involvement: inv };
        const eff = applyInvolvement(stored);
        for (const k of OWNER_RESERVED_KEYS)
          if (eff.delegated.includes(k) !== stored.delegated.includes(k)) touched.add(k);
      }
    expect([...touched].sort()).toEqual([...INVOLVEMENT_GOVERNED_RESERVED].sort());
  });
});

describe('planLevelChange', () => {
  it('moves every pair of levels to the preset when nothing is hand-set', () => {
    for (const from of INVOLVEMENT_LEVELS)
      for (const to of INVOLVEMENT_LEVELS) {
        const out = planLevelChange(at(from), to).apply([]).policy;
        expect(involvementOf(out)).toEqual(involvementPreset(to));
        expect(InvolvementSchema.safeParse(involvementOf(out)).success).toBe(true);
      }
  });

  it('returns exactly the Hands-on preset when moving to Hands-on', () => {
    const p = setSwitch(at('hands_off'), 'hiring', 'owner');
    const out = planLevelChange(p, 'hands_on').apply([]).policy;
    expect(involvementOf(out)).toEqual(involvementPreset('hands_on'));
  });

  it('lists the kinds that ask the owner now, and the ones Ada takes', () => {
    const down = planLevelChange(at('hands_off'), 'check_ins');
    expect(down.nowAskYou).toEqual(['design_approval', 'hiring', 'sensitive_code']);
    expect(down.nowAdaDecides).toEqual([]);
    expect(down.moreFreedom).toBe(false);
    const up = planLevelChange(at('hands_on'), 'hands_off');
    expect(up.nowAskYou).toEqual([]);
    expect(up.nowAdaDecides).not.toContain('release_production');
    expect(up.nowAdaDecides).toContain('design_approval');
    expect(up.moreFreedom).toBe(true);
    expect(up.goWith).toEqual({ from: false, to: true });
  });

  it('keeps a hand-set "Ask me" that is stricter than the new level, and lists it', () => {
    const p = setSwitch(at('hands_off'), 'environment_problem', 'owner');
    const plan = planLevelChange(p, 'check_ins');
    expect(plan.staySet).toEqual(['environment_problem']);
    expect(plan.nowAskYou).toEqual(['design_approval', 'hiring', 'sensitive_code']);
    const toOff = planLevelChange(setSwitch(at('check_ins'), 'environment_problem', 'owner'), 'hands_off');
    expect(toOff.staySet).toEqual(['environment_problem']);
    const out = toOff.apply([]).policy;
    expect(involvementOf(out).kinds.environment_problem).toBe('owner');
    expect(involvementOf(out).handSet).toEqual(['environment_problem']);
    expect(toOff.nowAdaDecides).not.toContain('environment_problem');
  });

  it('lists a looser hand-set kind and reverts it unless it is kept', () => {
    const p = setSwitch(at('hands_off'), 'design_approval', 'ada');
    const plan = planLevelChange(setSwitch(at('check_ins'), 'hiring', 'ada'), 'hands_on');
    expect(plan.keepChoices.map((c) => c.id)).toEqual(['hiring']);
    expect(involvementOf(plan.apply([]).policy).kinds.hiring).toBe('owner');
    const kept = plan.apply(['hiring']);
    expect(involvementOf(kept.policy).kinds.hiring).toBe('ada');
    expect(kept.confirmDelegation).toBe(false);
    expect(plan.diff(['hiring']).nowAskYou).not.toContain('hiring');
    expect(planLevelChange(p, 'check_ins').keepChoices.map((c) => c.id)).toEqual(['design_approval']);
  });

  it("lists the owner's own hand-overs as one release row and others, and drops them unless kept", () => {
    const p = {
      ...at('check_ins'),
      delegated: [
        'working_branch',
        'production_deploy',
        'release_publish',
        'repo_create',
        'outbound',
      ] as never,
    };
    const plan = planLevelChange(p, 'hands_on');
    expect(plan.keepChoices.map((c) => c.id)).toEqual(['release_production', 'repo_create']);
    expect(plan.keepChoices[0]?.label).toBe('Release to production');
    expect(plan.nowAskYou).toContain('release_production');
    const none = plan.apply([]).policy;
    expect(none.delegated).toEqual(['working_branch', 'outbound']);
    const kept = plan.apply(['release_production']);
    expect(kept.policy.delegated).toEqual([
      'working_branch',
      'production_deploy',
      'release_publish',
      'outbound',
    ]);
    expect(effectiveSwitch(kept.policy, 'release_production')).toBe('ada');
    expect(kept.confirmDelegation).toBe(false);
  });

  it('never adds a delegated key and never touches classes, desk, limits or confidence', () => {
    const p = { ...at('hands_on'), delegated: [...DEFAULT_CEO_POLICY.delegated] };
    for (const to of INVOLVEMENT_LEVELS) {
      const out = planLevelChange(p, to).apply([]).policy;
      expect(out.delegated.every((k) => DEFAULT_CEO_POLICY.delegated.includes(k))).toBe(true);
      expect(out.classes).toEqual(p.classes);
      expect(out.desk).toEqual(p.desk);
      expect(out.limits).toEqual(p.limits);
      expect(out.minConfidence).toEqual(p.minConfidence);
    }
  });

  it('asks for the confirmation on a move towards Hands-off and not on a move towards Hands-on', () => {
    expect(planLevelChange(at('hands_on'), 'hands_off').apply([]).confirmDelegation).toBe(true);
    expect(planLevelChange(at('check_ins'), 'hands_off').apply([]).confirmDelegation).toBe(true);
    expect(planLevelChange(at('hands_off'), 'hands_on').apply([]).confirmDelegation).toBe(false);
  });

  it('keeps a hand-set go-with, and takes the level preset otherwise', () => {
    const set = setGoWith(at('hands_off'), false);
    const plan = planLevelChange(set, 'check_ins');
    expect(plan.goWith).toEqual({ from: false, to: false });
    const kept = planLevelChange(setGoWith(at('hands_on'), true), 'check_ins').apply([]).policy;
    expect(involvementOf(kept).goWithRecommendations).toBe(true);
    expect(involvementOf(kept).goWithRecommendationsSet).toBe(true);
    const free = planLevelChange(at('hands_on'), 'hands_off').apply([]).policy;
    expect(involvementOf(free).goWithRecommendations).toBe(true);
    expect(involvementOf(free).goWithRecommendationsSet).toBeUndefined();
  });

  it('never gives release_production to Ada, whatever the plan', () => {
    for (const from of INVOLVEMENT_LEVELS)
      for (const to of INVOLVEMENT_LEVELS)
        for (const k of INVOLVEMENT_KINDS) {
          if (k === 'release_production') continue;
          const out = planLevelChange(setSwitch(at(from), k as InvolvementKind, 'ada'), to).apply([k]).policy;
          expect(involvementOf(out).kinds.release_production).toBe('owner');
        }
  });
});

describe('changeLevel and go-with', () => {
  it('keeps a hand-set go-with and resets an unset one', () => {
    const cur = { ...involvementPreset('hands_off', false), goWithRecommendationsSet: true };
    expect(changeLevel(cur, 'hands_off').goWithRecommendations).toBe(false);
    expect(changeLevel(involvementPreset('hands_off'), 'hands_on').goWithRecommendations).toBe(false);
  });
});
