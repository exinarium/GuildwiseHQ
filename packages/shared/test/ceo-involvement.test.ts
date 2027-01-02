import { describe, expect, it } from 'vitest';
import {
  ALWAYS_YOURS_RESERVED,
  applyInvolvement,
  CeoPolicySchema,
  changeLevel,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  devopsOfferApplies,
  effectiveSwitch,
  evaluatePolicy,
  HARD_NEVER,
  INVOLVEMENT_KINDS,
  INVOLVEMENT_LEVELS,
  type Involvement,
  type InvolvementKind,
  type InvolvementLevel,
  InvolvementSchema,
  involvementLoosening,
  involvementPreset,
  involvementReservedKey,
  involvementRoute,
  NEW_ORG_INVOLVEMENT,
  OWNER_RESERVED_KEYS,
  REPORT_ONLY_SUBKINDS,
  SECTION3_SUBKINDS,
} from '../src/index.ts';

const withInv = (inv: Involvement) => ({ ...clonePolicy(DEFAULT_CEO_POLICY), involvement: inv });
const levelPolicy = (l: InvolvementLevel) => withInv(involvementPreset(l));
const withKind = (l: InvolvementLevel, k: InvolvementKind, v: 'ada' | 'owner') => {
  const inv = involvementPreset(l);
  inv.kinds[k] = v;
  inv.handSet = [k];
  return withInv(inv);
};

describe('involvement overlay', () => {
  it('is the identity for an absent block and for the Hands-on preset', () => {
    const custom = clonePolicy(DEFAULT_CEO_POLICY);
    custom.classes['agent.hire'] = { mode: 'never' };
    custom.delegated = ['working_branch', 'outbound'];
    expect(applyInvolvement(custom)).toBe(custom);
    const explicit = { ...custom, involvement: involvementPreset('hands_on') };
    expect(applyInvolvement(explicit)).toBe(explicit);
  });

  it('new organizations start at Check-ins with design, hiring and sensitive code at the owner', () => {
    expect(NEW_ORG_INVOLVEMENT.level).toBe('check_ins');
    expect(NEW_ORG_INVOLVEMENT.kinds.design_approval).toBe('owner');
    expect(NEW_ORG_INVOLVEMENT.kinds.hiring).toBe('owner');
    expect(NEW_ORG_INVOLVEMENT.kinds.sensitive_code).toBe('owner');
    expect(NEW_ORG_INVOLVEMENT.kinds.budget_extension).toBe('ada');
  });

  const classOf = (p: ReturnType<typeof levelPolicy>, c: string) => applyInvolvement(p).classes[c]?.mode;

  it.each([
    ['card_cancel', 'card.cancel'],
    ['hiring', 'agent.retire'],
    ['devops_outside', 'devops.approve'],
  ] as const)('switch %s maps to class %s per level and value', (kind, cls) => {
    for (const l of INVOLVEMENT_LEVELS) {
      expect(classOf(withKind(l, kind, 'ada'), cls)).toBe('decide');
      expect(classOf(withKind(l, kind, 'owner'), cls)).toBe('recommend');
    }
  });

  it('design approval and sensitive code route by switch, level decides the step class', () => {
    expect(classOf(withKind('hands_on', 'design_approval', 'ada'), 'card.approve_step')).toBe('decide');
    expect(classOf(levelPolicy('hands_on'), 'card.approve_step')).toBe('recommend');
    expect(classOf(levelPolicy('check_ins'), 'card.approve_step')).toBe('decide');
    const step = (p: ReturnType<typeof levelPolicy>, f: object) =>
      involvementRoute(p, 'approval', 'approval_step', f);
    expect(step(levelPolicy('hands_off'), { approvalStage: 'design_gate' })).toBe('ada');
    expect(step(levelPolicy('check_ins'), { approvalStage: 'design_gate' })).toBe('owner');
    expect(step(withKind('check_ins', 'design_approval', 'ada'), { approvalStage: 'design_gate' })).toBe(
      'ada',
    );
    expect(step(levelPolicy('check_ins'), { highRisk: true })).toBe('owner');
    expect(step(levelPolicy('hands_off'), { highRisk: true })).toBe('ada');
    expect(step(levelPolicy('check_ins'), {})).toBe('ada');
    expect(step(levelPolicy('hands_on'), {})).toBe('owner');
  });

  it('maps finish_without, hiring, recipes and release to test', () => {
    const a = applyInvolvement(withKind('hands_on', 'finish_without', 'ada'));
    expect(a.delegated).toContain('finalize_merge');
    expect(applyInvolvement(withKind('check_ins', 'finish_without', 'owner')).delegated).not.toContain(
      'finalize_merge',
    );
    const h = applyInvolvement(withKind('hands_on', 'hiring', 'ada'));
    expect(h.delegated).toContain('definition_approval');
    expect(h.desk['approval:definition']).toBe('decide');
    expect(
      applyInvolvement(withKind('hands_on', 'recipe_approval', 'ada')).desk['alert:recipe_approval'],
    ).toBe('decide');
    expect(applyInvolvement(withKind('hands_on', 'release_test', 'ada')).desk['alert:deploy_release']).toBe(
      'decide',
    );
    expect(applyInvolvement(levelPolicy('check_ins')).delegated).toContain('completion_action');
    expect(applyInvolvement(levelPolicy('check_ins')).delegated).not.toContain('outbound');
    expect(applyInvolvement(levelPolicy('hands_off')).delegated).toEqual(
      expect.arrayContaining(['outbound', 'taste_rules']),
    );
  });

  it('never lifts an explicit never', () => {
    const p = levelPolicy('hands_off');
    p.classes['card.cancel'] = { mode: 'never' };
    p.desk['approval:definition'] = 'never';
    const e = applyInvolvement(p);
    expect(e.classes['card.cancel']?.mode).toBe('never');
    expect(e.desk['approval:definition']).toBe('never');
  });

  it('release to production is the owner unless release_publish is delegated', () => {
    for (const l of INVOLVEMENT_LEVELS)
      expect(effectiveSwitch(levelPolicy(l), 'release_production')).toBe('owner');
    const p = levelPolicy('hands_off');
    p.delegated = [...p.delegated, 'release_publish'];
    expect(effectiveSwitch(p, 'release_production')).toBe('ada');
  });

  it('the schema refuses release_production ada and fills kinds a block misses', () => {
    const bad = involvementPreset('hands_off');
    bad.kinds.release_production = 'ada';
    expect(InvolvementSchema.safeParse(bad).success).toBe(false);
    const parsed = InvolvementSchema.parse({ level: 'check_ins', kinds: { hiring: 'ada' } });
    expect(parsed.kinds.hiring).toBe('ada');
    expect(parsed.kinds.sensitive_code).toBe('owner');
    expect(CeoPolicySchema.parse(DEFAULT_CEO_POLICY).involvement).toBeUndefined();
  });
});

describe('always yours', () => {
  it('holds for every level and every combination of switches', () => {
    const SUBS: Array<[string, string]> = [
      ['alert', 'repo_create'],
      ['alert', 'vault_conflict'],
      ['alert', 'budget_paused'],
      ['alert', 'leftover_containers'],
      ['alert', 'not_pushed'],
      ['approval', 'ship_release'],
      ['approval', 'release_failed'],
      ['approval', 'devops_destructive_probe'],
    ];
    for (const level of INVOLVEMENT_LEVELS) {
      for (let mask = 0; mask < 1 << INVOLVEMENT_KINDS.length; mask++) {
        const inv = involvementPreset(level);
        INVOLVEMENT_KINDS.forEach((k, i) => {
          if (k !== 'release_production') inv.kinds[k] = mask & (1 << i) ? 'ada' : 'owner';
        });
        inv.goWithRecommendations = mask % 2 === 0;
        const p = withInv(inv);
        const e = applyInvolvement(p);
        for (const c of HARD_NEVER) expect(evaluatePolicy(e, c, { confidence: 1 }).verdict).toBe('deny');
        for (const k of ALWAYS_YOURS_RESERVED) expect(e.delegated).not.toContain(k);
        for (const [kind, sub] of SUBS) expect(involvementRoute(p, kind, sub)).toBe('owner');
        for (const k of OWNER_RESERVED_KEYS) {
          if (!ALWAYS_YOURS_RESERVED.includes(k)) continue;
          const v = evaluatePolicy(e, 'devops.approve', { confidence: 1, reservedKey: k });
          expect(v.verdict).not.toBe('allow');
        }
        expect(effectiveSwitch(p, 'release_production')).toBe('owner');
      }
    }
  }, 60_000);

  it('a destructive or local-switch DevOps approval is never routed to Ada', () => {
    const p = levelPolicy('hands_off');
    expect(involvementRoute(p, 'approval', 'devops', {})).toBe('ada');
    expect(involvementRoute(p, 'approval', 'devops', { destructive: true })).toBe('owner');
    expect(involvementRoute(p, 'approval', 'devops', { devopsSwitchItem: true })).toBe('owner');
    expect(involvementReservedKey(p, 'approval', 'devops', { destructive: true })).toBe('devops_destructive');
    expect(involvementReservedKey(p, 'approval', 'devops', {})).toBeNull();
    expect(
      involvementReservedKey(withKind('hands_off', 'devops_outside', 'owner'), 'approval', 'devops'),
    ).toBe('devops_destructive');
  });
});

describe('involvementRoute', () => {
  it('routes section 3 sub-kinds to Ada and report-only ones to a report, at the two looser levels', () => {
    for (const l of ['hands_off', 'check_ins'] as const) {
      for (const s of SECTION3_SUBKINDS) expect(involvementRoute(levelPolicy(l), 'alert', s)).toBe('ada');
      for (const s of REPORT_ONLY_SUBKINDS)
        expect(involvementRoute(levelPolicy(l), 'alert', s)).toBe('report');
    }
    for (const s of [...SECTION3_SUBKINDS, ...REPORT_ONLY_SUBKINDS])
      expect(involvementRoute(levelPolicy('hands_on'), 'alert', s)).toBe('owner');
  });

  it('routes stop-loss, environment, requirement gap, recipes and test releases by their switch', () => {
    const cases: Array<[string, string, InvolvementKind]> = [
      ['question', 'stop_loss', 'budget_extension'],
      ['question', 'tester_loop', 'budget_extension'],
      ['question', 'environment_problem', 'environment_problem'],
      ['approval', 'requirement_gap', 'finish_without'],
    ];
    for (const [kind, sub, sw] of cases) {
      expect(involvementRoute(withKind('hands_on', sw, 'ada'), kind, sub)).toBe('ada');
      expect(involvementRoute(withKind('hands_off', sw, 'owner'), kind, sub)).toBe('owner');
    }
  });

  // GWP-490: recipes, test releases and new roles are Ada's only when the switch says so AND the server marked the item
  // as not owner-only (production, who may release, gates and secrets never reach her).
  describe('release steps, test releases and new roles', () => {
    const floorCases: Array<[string, string, InvolvementKind]> = [
      ['alert', 'recipe_approval', 'recipe_approval'],
      ['alert', 'deploy_release', 'release_test'],
      ['approval', 'definition', 'hiring'],
    ];
    const levels: InvolvementLevel[] = ['hands_on', 'check_ins', 'hands_off'];
    for (const [kind, sub, sw] of floorCases)
      for (const level of levels) {
        it(`${sub} at ${level}: the switch decides, the floor wins`, () => {
          const free = { data: { ownerOnly: false } };
          for (const v of ['ada', 'owner'] as const) {
            const p = withKind(level, sw, v);
            expect(involvementRoute(p, kind, sub, free)).toBe(v);
            expect(involvementRoute(p, kind, sub, { data: { ownerOnly: true } })).toBe('owner');
            expect(involvementRoute(p, kind, sub, {})).toBe('owner');
            expect(involvementRoute(p, kind, sub, { ...free, addresseeIsOwner: false })).toBe('owner');
          }
        });
        it(`${sub} at ${level}: an unset switch follows the level`, () => {
          const preset = involvementPreset(level);
          const p = withInv(preset);
          const want = preset.kinds[sw] === 'ada' ? 'ada' : 'owner';
          expect(involvementRoute(p, kind, sub, { data: { ownerOnly: false } })).toBe(want);
          expect(involvementRoute(p, kind, sub, { data: { ownerOnly: true } })).toBe('owner');
        });
      }
  });

  it('switching one kind back to the owner sends only that kind', () => {
    const p = withKind('hands_off', 'budget_extension', 'owner');
    expect(involvementRoute(p, 'question', 'stop_loss')).toBe('owner');
    expect(involvementRoute(p, 'question', 'environment_problem')).toBe('ada');
    expect(involvementRoute(p, 'alert', 'ci_blocked')).toBe('ada');
  });

  it('keeps an approval step or a DevOps approval addressed to someone else with that person', () => {
    for (const l of ['hands_off', 'check_ins'] as const) {
      const p = levelPolicy(l);
      expect(involvementRoute(p, 'question', 'approval_step', { addresseeIsOwner: true })).toBe('ada');
      expect(involvementRoute(p, 'question', 'approval_step', { addresseeIsOwner: false })).toBe('owner');
      expect(involvementRoute(p, 'approval', 'devops', { addresseeIsOwner: true })).toBe('ada');
      expect(involvementRoute(p, 'approval', 'devops', { addresseeIsOwner: false })).toBe('owner');
      expect(involvementReservedKey(p, 'approval', 'devops', { addresseeIsOwner: false })).toBe(
        'devops_destructive',
      );
      // the addressee does not change the other kinds
      expect(involvementRoute(p, 'alert', 'ci_blocked', { addresseeIsOwner: false })).toBe('ada');
    }
  });
});

describe('changeLevel and loosening', () => {
  it('keeps a stricter hand-set switch and drops a looser one unless kept', () => {
    const cur = involvementPreset('hands_off');
    cur.kinds.card_cancel = 'owner';
    cur.handSet = ['card_cancel'];
    const down = changeLevel(cur, 'check_ins');
    expect(down.kinds.card_cancel).toBe('owner');
    const cur2 = involvementPreset('check_ins');
    cur2.kinds.hiring = 'ada';
    cur2.handSet = ['hiring'];
    expect(changeLevel(cur2, 'check_ins').kinds.hiring).toBe('owner');
    expect(changeLevel(cur2, 'hands_on').kinds.hiring).toBe('owner');
    expect(changeLevel(cur2, 'hands_on', ['hiring']).kinds.hiring).toBe('ada');
  });

  it('lists what a change hands to Ada', () => {
    const before = levelPolicy('check_ins');
    expect(involvementLoosening(before, levelPolicy('hands_off'))).toEqual(
      expect.arrayContaining([
        'design_approval',
        'hiring',
        'sensitive_code',
        'go_with_recommendations',
        'level:hands_off',
      ]),
    );
    expect(involvementLoosening(levelPolicy('hands_off'), before)).toEqual([]);
    expect(involvementLoosening(DEFAULT_CEO_POLICY, before)).toContain('level:check_ins');
  });
});

describe('chosen marker (first answer in setup)', () => {
  it('a stored block without the field reads as chosen', () => {
    const { chosen: _c, ...old } = involvementPreset('hands_off');
    expect(InvolvementSchema.parse(old).chosen).toBe(true);
  });
  it('presets and the new-organization block carry chosen: true; only provisioning writes false', () => {
    for (const l of INVOLVEMENT_LEVELS) expect(involvementPreset(l).chosen).toBe(true);
    expect(NEW_ORG_INVOLVEMENT.chosen).toBe(true);
  });
});

describe('devopsOfferApplies (GW2-07 8.1)', () => {
  it('is true for Hands-off and Check-ins', () => {
    expect(devopsOfferApplies('hands_off')).toBe(true);
    expect(devopsOfferApplies('check_ins')).toBe(true);
  });
  it('is false for Hands-on, even with switch 7 passed at Ada decides', () => {
    expect(devopsOfferApplies('hands_on')).toBe(false);
    expect(devopsOfferApplies('hands_on', { devops_outside: 'ada' })).toBe(false);
  });
  it('is false when switch 7 is at Ask me', () => {
    expect(devopsOfferApplies('check_ins', { devops_outside: 'owner' })).toBe(false);
    expect(devopsOfferApplies('hands_off', { devops_outside: 'owner' })).toBe(false);
  });
  it('leaves the presets as they were', () => {
    expect(involvementPreset('check_ins').kinds.devops_outside).toBe('ada');
    expect(involvementPreset('hands_off').kinds.devops_outside).toBe('ada');
    expect(involvementPreset('hands_on').kinds.devops_outside).toBe('owner');
  });
});
