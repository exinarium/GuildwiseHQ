import { describe, expect, it } from 'vitest';
import {
  ACTION_CLASSES,
  agreementScores,
  CEO_COUNTED_SUBJECT_KINDS,
  CEO_LIMIT_FIELDS,
  CeoLimitsSchema,
  CeoPolicySchema,
  ceoLimitText,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  deskMode,
  evaluatePolicy,
  extendTraining,
  graduate,
  isStaffingClass,
  OWNER_RESERVED_KEYS,
  reservedKeyOfDesk,
  STAFFING_CLASSES,
  startTraining,
  sumScores,
  trainingDaysLeft,
  withDelegation,
} from '../src/index.ts';

const P = DEFAULT_CEO_POLICY;
const base = { confidence: 0.9 };

describe('the default policy', () => {
  it('gives every action class a mode', () => {
    for (const c of ACTION_CLASSES) expect(P.classes[c], c).toBeDefined();
  });

  it('lets the CEO decide the safe operational classes and recommends the risky ones', () => {
    for (const c of [
      'card.release',
      'card.release_backoff',
      'card.reprioritise',
      'shift.stop',
      'agent.pause',
      'devops.request',
      'notify.owner',
    ])
      expect(evaluatePolicy(P, c, base).verdict, c).toBe('allow');
    for (const c of ['card.cancel', 'agent.retire', 'devops.approve', 'standing_order.activate'])
      expect(evaluatePolicy(P, c, base).verdict, c).toBe('recommend');
  });

  it('decides agent questions only for the desk kinds the policy maps to decide', () => {
    expect(deskMode(P, 'question', null)).toBe('decide');
    expect(deskMode(P, 'question', 'manual_qa')).toBe('recommend');
    expect(deskMode(P, 'approval', 'large_merge')).toBe('recommend');
    expect(deskMode(P, 'alert', 'loop_backoff')).toBe('decide');
    expect(
      evaluatePolicy(P, 'desk.answer_question', { ...base, deskMode: deskMode(P, 'question', 'manual_qa') })
        .verdict,
    ).toBe('recommend');
  });
});

describe('the gate', () => {
  it('owner-reserved matters are recommendations unless delegated', () => {
    const r = evaluatePolicy(P, 'desk.answer_question', { ...base, reservedKey: 'manual_qa' });
    expect(r).toMatchObject({ verdict: 'recommend', cause: 'reserved' });
    const delegated = withDelegation(P, 'manual_qa', true);
    expect(
      evaluatePolicy(delegated, 'desk.answer_question', { ...base, reservedKey: 'manual_qa' }).verdict,
    ).toBe('allow');
    expect(
      evaluatePolicy(withDelegation(delegated, 'manual_qa', false), 'desk.answer_question', {
        ...base,
        reservedKey: 'manual_qa',
      }).verdict,
    ).toBe('recommend');
    expect(P.delegated).toEqual(['working_branch']); // the only default delegation
  });

  it("working-branch questions are the CEO's to decide by default, and the owner can take them back", () => {
    const key = reservedKeyOfDesk('question', 'working_branch');
    expect(key).toBe('working_branch');
    expect(
      evaluatePolicy(P, 'desk.answer_question', { ...base, reservedKey: key, deskMode: 'decide' }).verdict,
    ).toBe('allow');
    expect(
      evaluatePolicy(withDelegation(P, 'working_branch', false), 'desk.answer_question', {
        ...base,
        reservedKey: key,
      }),
    ).toMatchObject({ verdict: 'recommend', cause: 'reserved' });
  });

  it('maps desk items to their reserved key', () => {
    expect(reservedKeyOfDesk('alert', 'manual_qa')).toBe('manual_qa');
    expect(reservedKeyOfDesk('approval', 'large_merge')).toBe('finalize_merge');
    expect(reservedKeyOfDesk('approval', 'devops')).toBe('devops_destructive');
    expect(reservedKeyOfDesk('question', null)).toBeNull();
    for (const k of OWNER_RESERVED_KEYS) expect(typeof k).toBe('string');
  });

  it('a confidence below the threshold, a missing citation and a reached limit downgrade to a recommendation', () => {
    expect(evaluatePolicy(P, 'card.release', { confidence: 0.5 })).toMatchObject({
      verdict: 'recommend',
      cause: 'confidence',
    });
    expect(evaluatePolicy(P, 'desk.answer_question', { ...base, evidenceMissing: true })).toMatchObject({
      verdict: 'recommend',
      cause: 'evidence',
    });
    expect(evaluatePolicy(P, 'card.release', { ...base, limitReached: '3 per day' })).toMatchObject({
      verdict: 'recommend',
      cause: 'limit',
    });
  });

  it('text from outside cannot cause staffing, standing orders or memories', () => {
    for (const c of ['agent.hire', 'agent.change_model', 'standing_order.propose', 'memory.write'])
      expect(evaluatePolicy(P, c, { ...base, untrustedOrigin: true }), c).toMatchObject({
        verdict: 'recommend',
        cause: 'untrusted',
      });
    expect(evaluatePolicy(P, 'card.release', { ...base, untrustedOrigin: true }).verdict).toBe('allow');
  });

  it('never-mode and hard-never classes are refused, and an unknown class too', () => {
    const p = clonePolicy(P);
    p.classes['card.release'] = { mode: 'never' };
    expect(evaluatePolicy(p, 'card.release', base).verdict).toBe('deny');
    for (const c of [
      'ceo.policy',
      'budget.raise',
      'budget.override',
      'billing',
      'secrets',
      'agent.widen_permissions',
      'devops.fire',
    ])
      expect(evaluatePolicy(P, c, { confidence: 1, ...{ reservedKey: null } }), c).toMatchObject({
        verdict: 'deny',
        cause: 'never',
      });
    expect(evaluatePolicy(P, 'made.up', base).verdict).toBe('deny');
    expect(evaluatePolicy(P, 'card.release', { ...base, deskMode: 'never' }).verdict).toBe('deny');
  });
});

describe('there is no training period: the table decides staffing from the first day', () => {
  it('staffing and model changes follow the table, whatever the CEO has done so far', () => {
    expect(STAFFING_CLASSES.length).toBeGreaterThan(5);
    const allDecide = clonePolicy(P);
    for (const c of STAFFING_CLASSES) allDecide.classes[c] = { mode: 'decide' };
    for (const c of STAFFING_CLASSES) expect(evaluatePolicy(allDecide, c, base).verdict, c).toBe('allow');
    const allRecommend = clonePolicy(P);
    for (const c of STAFFING_CLASSES) allRecommend.classes[c] = { mode: 'recommend' };
    for (const c of STAFFING_CLASSES)
      expect(evaluatePolicy(allRecommend, c, base), c).toMatchObject({ verdict: 'recommend', cause: 'mode' });
    expect(isStaffingClass('agent.pause')).toBe(false);
    expect(evaluatePolicy(P, 'agent.pause', base).verdict).toBe('allow');
  });

  it('a hard never stays a denial', () => {
    expect(evaluatePolicy(P, 'budget.raise', base).verdict).toBe('deny');
  });

  it('the new specify class is known, labelled, and decided by default', () => {
    expect(ACTION_CLASSES).toContain('card.specify');
    expect(P.classes['card.specify']?.mode).toBe('decide');
    expect(evaluatePolicy(P, 'card.specify', base).verdict).toBe('allow');
  });
});

describe('training state and agreement', () => {
  const now = new Date('2026-10-14T10:00:00Z');
  it('starts for 14 days, can be extended and ends when the owner graduates', () => {
    const t = startTraining(now);
    expect(t.on).toBe(true);
    expect(trainingDaysLeft(t, now)).toBe(14);
    expect(trainingDaysLeft(t, new Date(now.getTime() + 10 * 86_400_000))).toBe(4);
    const late = new Date(now.getTime() + 20 * 86_400_000);
    expect(trainingDaysLeft(t, late)).toBe(0);
    expect(t.on).toBe(true); // still training: only graduating ends it
    const ext = extendTraining(t, late);
    expect(ext.extensions).toBe(1);
    expect(trainingDaysLeft(ext, late)).toBe(7);
    const g = graduate(ext, late);
    expect(g).toMatchObject({ on: false });
    expect(g.graduatedAt).toBe(late.toISOString());
    expect(trainingDaysLeft(g, late)).toBe(0);
  });

  it('scores agreement per class: only an accepted recommendation counts as agreed', () => {
    const scores = agreementScores([
      { class: 'agent.hire', response: 'accepted' },
      { class: 'agent.hire', response: 'rejected' },
      { class: 'agent.hire', response: 'accepted_changed' },
      { class: 'agent.change_model', response: 'accepted' },
      { class: 'desk.answer_question', response: 'different' },
    ]);
    expect(scores.find((s) => s.class === 'agent.hire')).toEqual({
      class: 'agent.hire',
      agreed: 1,
      total: 3,
    });
    expect(sumScores(scores)).toEqual({ agreed: 2, total: 5 });
    expect(scores[0]!.class).toBe('agent.hire'); // most answered first
  });
});

describe('a stored policy with the retired cooling-off field', () => {
  it('still parses, and the field is dropped', () => {
    const legacy = JSON.parse(JSON.stringify(DEFAULT_CEO_POLICY));
    for (const c of Object.keys(legacy.classes)) legacy.classes[c].delayMinutes = 30;
    const parsed = CeoPolicySchema.parse(legacy);
    expect(parsed.classes['card.release']).toEqual({ mode: 'decide' });
    expect(parsed).toEqual(DEFAULT_CEO_POLICY);
  });
});

describe('full power: what the Owner present changes, and what no mode changes', () => {
  const owner = { kind: 'owner' as const };
  const order = { kind: 'order' as const, covers: [] as string[] };

  it('a missing citation or a reached limit asks the Owner in the chat instead of refusing', () => {
    for (const extra of [{ evidenceMissing: true }, { limitReached: '30 actions an hour' }]) {
      const v = evaluatePolicy(P, 'card.move', { ...base, ...extra, origin: owner });
      expect(v).toMatchObject({ verdict: 'recommend', inline: true });
    }
  });

  it('a wake and an order turn keep the exact verdicts they had: a recommendation, never an inline card', () => {
    for (const origin of [undefined, { kind: 'wake' as const }, order]) {
      for (const extra of [{ evidenceMissing: true }, { limitReached: '30 actions an hour' }]) {
        const v = evaluatePolicy(P, 'card.move', { ...base, ...extra, origin });
        expect(v.verdict).toBe('recommend');
        expect(v.inline).toBeUndefined();
        expect(v.cause).toBe(extra.evidenceMissing ? 'evidence' : 'limit');
      }
    }
  });

  it('what the owner set to never, hard-never matters and unknown actions stay refused in every mode, with a reason that says where to go', () => {
    const never = clonePolicy(P);
    never.classes['card.move'] = { mode: 'never' };
    for (const origin of [owner, order, { kind: 'wake' as const }, undefined]) {
      const v = evaluatePolicy(never, 'card.move', { ...base, origin });
      expect(v).toMatchObject({ verdict: 'deny', cause: 'never' });
      expect(v.reason).toContain('Settings, CEO, Policy');
      const hard = evaluatePolicy(P, 'billing', { ...base, origin });
      expect(hard).toMatchObject({ verdict: 'deny', cause: 'never' });
      expect(hard.reason).toContain('owner-only action in the Guildwise UI');
      expect(evaluatePolicy(P, 'no.such.class', { ...base, origin }).reason).toContain('Tell the owner');
    }
  });

  it('the owner-reserved and low-confidence cases are unchanged: inline for the Owner, plain recommendations elsewhere', () => {
    const reserved = { ...base, reservedKey: 'finalize_merge' as const };
    expect(evaluatePolicy(P, 'card.move', { ...reserved, origin: owner })).toMatchObject({ inline: true });
    expect(evaluatePolicy(P, 'card.move', reserved).inline).toBeUndefined();
    expect(evaluatePolicy(P, 'card.move', { confidence: 0.1, origin: owner }).inline).toBe(true);
    expect(evaluatePolicy(P, 'card.move', { confidence: 0.1 }).inline).toBeUndefined();
  });
});

describe('the per-subject daily limit', () => {
  const parse = (v: unknown) => CeoLimitsSchema.safeParse({ maxActionsPerSubjectPerDay: v });
  it('accepts 1, 3, 50 and 200 and keeps the default 3', () => {
    for (const v of [1, 3, 50, 200]) expect(parse(v).success).toBe(true);
    expect(CeoLimitsSchema.parse({}).maxActionsPerSubjectPerDay).toBe(3);
  });
  it('rejects 0, 201, NaN and a fraction with a message naming the field and the range', () => {
    for (const v of [0, 201, Number.NaN, 2.5]) {
      const r = parse(v);
      expect(r.success).toBe(false);
      if (!r.success) {
        expect(r.error.issues[0]?.path).toEqual(['maxActionsPerSubjectPerDay']);
        expect(r.error.issues[0]?.message).toContain('Actions per subject per day must be 1 to 200');
      }
    }
  });
  it('the hint names every subject kind that is counted', () => {
    const words: Record<(typeof CEO_COUNTED_SUBJECT_KINDS)[number], string> = {
      card: 'card',
      agent: 'agent',
      project: 'project',
      desk: 'desk item',
      backlog_item: 'backlog item',
      role: 'role',
      workstation: 'workstation',
      order: 'standing order',
      hr: 'HR recommendation',
      shift: 'shift',
      pull_request: 'pull request',
    };
    const hint = CEO_LIMIT_FIELDS.maxActionsPerSubjectPerDay.hint;
    for (const k of CEO_COUNTED_SUBJECT_KINDS) expect(hint).toContain(words[k]);
  });
  it('limit text names the label, the value, the use and where to change it', () => {
    const t = ceoLimitText('maxActionsPerHour', 5, { n: 5, window: 'in the last hour' });
    expect(t).toContain('"Actions per hour" is 5');
    expect(t).toContain('5 used in the last hour');
    expect(t).toContain('CEO settings > Authority');
  });
});
