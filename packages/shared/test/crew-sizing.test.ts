import { describe, expect, it } from 'vitest';
import {
  belowMinimum,
  CAN_WORK_AT_ONCE,
  crewCapacity,
  crewMinimum,
  crewPreset,
  presetRoles,
  proposeCrew,
  raiseToProposal,
  TAKE_TURNS,
} from '../src/crews/index.ts';
import { BUILT_WITH_OPTIONS, workflowForPlan } from '../src/projects/plan-catalogue.ts';
import { BUSINESS_PREPARE_ROLE } from '../src/workflows/business.ts';

const code = workflowForPlan(null)!;
const keys = (rs: { roleKey: string }[]) => rs.map((r) => r.roleKey);
const count = (rs: { roleKey: string; count: number }[], k: string) =>
  rs.find((r) => r.roleKey === k)?.count ?? 0;

describe('crewMinimum and proposeCrew for every workflow in the catalogue', () => {
  for (const o of BUILT_WITH_OPTIONS) {
    const wf = workflowForPlan(o.id)!;
    for (const docs of [false, true]) {
      for (const n of [1, 2, 5]) {
        it(`${o.id} docs=${docs} first cards=${n}: every needed role >= 1 with a reason, never below the minimum`, () => {
          const min = crewMinimum({ workflow: wf, docs });
          const prop = proposeCrew({ workflow: wf, docs, parallelFirstCards: n });
          expect(min.length).toBeGreaterThan(0);
          expect(keys(min)).toContain('ba');
          expect(keys(min)).not.toContain('devops');
          for (const r of prop) {
            expect(r.count).toBeGreaterThanOrEqual(1);
            expect(r.reason.trim().length).toBeGreaterThan(0);
          }
          expect(belowMinimum(prop, min)).toEqual([]);
        });
      }
    }
  }
});

describe('the standard code workflow', () => {
  it('has a planner, a pre-reviewer, a separate reviewer and a tester; no writer with docs off', () => {
    const min = crewMinimum({ workflow: code, docs: false });
    expect(keys(min)).toEqual([
      'ba',
      'planner',
      'architect',
      'builder',
      'pre_reviewer',
      'reviewer',
      'tester',
    ]);
  });

  it('adds a writer only when docs are on', () => {
    expect(keys(crewMinimum({ workflow: code, docs: true }))).toContain('writer');
    expect(keys(crewMinimum({ workflow: code, docs: false }))).not.toContain('writer');
  });

  it('gives 1 builder for one first card and 2 for two or five, each with its reason', () => {
    const one = proposeCrew({ workflow: code, docs: false, parallelFirstCards: 1 });
    const two = proposeCrew({ workflow: code, docs: false, parallelFirstCards: 2 });
    const five = proposeCrew({ workflow: code, docs: false, parallelFirstCards: 5 });
    expect(count(one, 'builder')).toBe(1);
    expect(one.find((r) => r.roleKey === 'builder')!.reason).toBe('Builds one card at a time.');
    expect(count(two, 'builder')).toBe(2);
    expect(two.find((r) => r.roleKey === 'builder')!.reason).toBe(
      'Your 2 first cards can be built side by side.',
    );
    expect(count(five, 'builder')).toBe(2);
    expect(five.find((r) => r.roleKey === 'builder')!.reason).toBe(
      'Your 5 first cards can be built side by side.',
    );
  });
});

describe('the no-code workflows', () => {
  it('research: ba, researcher, checker and two researchers with 2+ first questions', () => {
    const wf = workflowForPlan('no-code-research')!;
    expect(keys(crewMinimum({ workflow: wf, docs: false }))).toEqual(['ba', 'researcher', 'checker']);
    expect(count(proposeCrew({ workflow: wf, docs: false, parallelFirstCards: 5 }), 'researcher')).toBe(2);
  });

  it('feed: ba, scout, curator', () => {
    const wf = workflowForPlan('no-code-feed')!;
    expect(keys(crewMinimum({ workflow: wf, docs: false }))).toEqual(['ba', 'scout', 'curator']);
  });

  it('office: ba and the prepare role', () => {
    const wf = workflowForPlan('no-code-office')!;
    expect(keys(crewMinimum({ workflow: wf, docs: false }))).toContain(BUSINESS_PREPARE_ROLE.enquiry);
    expect(keys(crewMinimum({ workflow: wf, docs: false }))[0]).toBe('ba');
  });
});

describe('raiseToProposal', () => {
  const proposal = proposeCrew({ workflow: code, docs: false, parallelFirstCards: 1 });

  it('raises a proposal below the minimum back to it', () => {
    const out = raiseToProposal([{ roleKey: 'builder', count: 0, reason: 'none' }], proposal);
    expect(count(out, 'builder')).toBe(1);
    expect(belowMinimum(out, crewMinimum({ workflow: code, docs: false }))).toEqual([]);
  });

  it('keeps a higher count with its reason, caps at 5, drops unknown roles and DevOps', () => {
    const out = raiseToProposal(
      [
        { roleKey: 'reviewer', count: 9, reason: 'Many changes.' },
        { roleKey: 'not_a_role', count: 2, reason: 'x' },
        { roleKey: 'devops', count: 1, reason: 'x' },
      ],
      proposal,
    );
    expect(out.find((r) => r.roleKey === 'reviewer')).toEqual({
      roleKey: 'reviewer',
      count: 5,
      reason: 'Many changes.',
    });
    expect(keys(out)).not.toContain('not_a_role');
    expect(keys(out)).not.toContain('devops');
  });

  it('without Ada roles gives the proposal', () => {
    expect(raiseToProposal(undefined, proposal)).toEqual(proposal);
  });
});

describe('presetRoles', () => {
  it('turns the Full crew into counts with two builders', () => {
    const roles = presetRoles(crewPreset('full'));
    expect(count(roles, 'builder')).toBe(2);
    expect(count(roles, 'ba')).toBe(1);
    expect(roles.every((r) => r.reason.length > 0)).toBe(true);
  });
});

describe('crewCapacity and its words', () => {
  it('fits when the team is within the seats and the computer', () => {
    expect(crewCapacity(3, { state: 'known', seats: 5, label: 'x' }, 4)).toEqual({
      state: 'fits',
      atOnce: 4,
      team: 3,
    });
  });
  it('takes turns when the team is bigger', () => {
    expect(crewCapacity(8, { state: 'known', seats: 5, label: 'x' }, null)).toEqual({
      state: 'turns',
      atOnce: 5,
      team: 8,
    });
    expect(TAKE_TURNS(8)).toBe(
      'Your team has 8 people, so they take turns. It is slower, not more expensive.',
    );
  });
  it('is unknown when neither limit is known', () => {
    expect(crewCapacity(8, { state: 'unknown' }, null).state).toBe('unknown');
  });
  it('uses the computer limit alone when the seats are not known', () => {
    expect(crewCapacity(3, { state: 'unknown' }, 2)).toEqual({ state: 'turns', atOnce: 2, team: 3 });
  });
  it('says how many can work at once in plain words', () => {
    expect(CAN_WORK_AT_ONCE(3, 'Studio PC')).toBe(
      '3 people can work at the same time on Studio PC and your AI plan.',
    );
  });
});
