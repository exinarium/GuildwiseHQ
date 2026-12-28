import { describe, expect, it } from 'vitest';
import {
  type InvolvementKind,
  type InvolvementLevel,
  OPERATOR_EMPTY_TEXT,
  type OperatorGateInput,
  type OperatorKind,
  operatorGate,
  renderOperatorSection,
  type SwitchValue,
} from '../src/index.ts';

const base = (over: Partial<OperatorGateInput> = {}): OperatorGateInput => ({
  kind: 'draft_ready',
  level: 'check_ins',
  switchOf: () => 'ada',
  reservedKey: null,
  reservedDelegated: false,
  hardNever: false,
  classMode: 'decide',
  needsJudgment: false,
  ...over,
});

describe('operatorGate', () => {
  it('hard-never and undelegated reserved keys are the owner at every level', () => {
    for (const level of ['hands_on', 'check_ins', 'hands_off'] as InvolvementLevel[]) {
      expect(operatorGate(base({ level, hardNever: true })).do).toBe('desk');
      expect(operatorGate(base({ level, reservedKey: 'working_branch' })).do).toBe('desk');
    }
  });

  it('a reserved key the level delegates does not stop Ada', () => {
    expect(operatorGate(base({ reservedKey: 'finalize_merge', reservedDelegated: true })).do).toBe('act');
  });

  it('the backlog triage runs at every level (it gates each item itself), after hard-never and reserved', () => {
    for (const level of ['hands_on', 'check_ins', 'hands_off'] as InvolvementLevel[])
      expect(operatorGate(base({ kind: 'release_backlog', level })).do).toBe('act');
    expect(operatorGate(base({ kind: 'release_backlog', hardNever: true })).do).toBe('desk');
  });

  it('the reasons the owner reads name the CEO by the configured name, Ada by default', () => {
    expect(operatorGate(base({ kind: 'stuck', level: 'hands_on', ceoName: 'Cora' }))).toEqual({
      do: 'report',
      why: 'you are at Hands-on: Cora waits for you',
    });
    expect(operatorGate(base({ kind: 'stuck', classMode: 'never', ceoName: 'Cora' }))).toEqual({
      do: 'report',
      why: 'your setting for this action keeps it from Cora',
    });
    expect(operatorGate(base({ kind: 'ci_red', classMode: 'recommend', ceoName: 'Cora' }))).toEqual({
      do: 'report',
      why: 'your setting for this action keeps it from Cora',
    });
    expect(operatorGate(base({ kind: 'stuck', level: 'hands_on' }))).toMatchObject({
      why: 'you are at Hands-on: Ada waits for you',
    });
  });

  it('Hands-on gets no new action', () => {
    const kinds: OperatorKind[] = ['stuck', 'environment', 'ci_red', 'pin_lag', 'draft_ready'];
    for (const kind of kinds) expect(operatorGate(base({ kind, level: 'hands_on' })).do).toBe('report');
  });

  it('an environment problem set to Ask me is the owner, set to Ada it is acted on', () => {
    const sw = (v: SwitchValue) => (k: InvolvementKind) => (k === 'environment_problem' ? v : 'ada');
    const i = base({ kind: 'environment', switchKind: 'environment_problem' });
    expect(operatorGate({ ...i, switchOf: sw('owner') }).do).toBe('desk');
    expect(operatorGate({ ...i, switchOf: sw('ada') }).do).toBe('act');
  });

  it('CI and pins are never a desk item at Hands-off or Check-ins', () => {
    for (const level of ['check_ins', 'hands_off'] as InvolvementLevel[])
      for (const kind of ['ci_red', 'pin_lag'] as OperatorKind[])
        for (const classMode of ['decide', 'recommend', 'never'] as const) {
          const v = operatorGate(base({ kind, level, classMode }));
          expect(v.do).not.toBe('desk');
          expect(v.do).toBe(classMode === 'decide' ? 'act' : 'report');
        }
  });

  it('other kinds: never is reported, recommend still goes through the action, judgment wakes Ada', () => {
    expect(operatorGate(base({ classMode: 'never' })).do).toBe('report');
    expect(operatorGate(base({ classMode: 'recommend' })).do).toBe('act');
    expect(operatorGate(base({ kind: 'stuck', needsJudgment: true })).do).toBe('wake');
    expect(operatorGate(base({ kind: 'stuck' })).do).toBe('act');
  });

  it('the stop-loss switch set to Ask me leaves the wake out', () => {
    const v = operatorGate(
      base({
        kind: 'stuck',
        needsJudgment: true,
        switchKind: 'budget_extension',
        switchOf: () => 'owner',
      }),
    );
    expect(v.do).toBe('desk');
  });
});

describe('renderOperatorSection', () => {
  it('says so when there is nothing', () => {
    expect(renderOperatorSection([])).toBe(`## What I did\n${OPERATOR_EMPTY_TEXT}`);
  });

  it('lists each outcome with its link and reason', () => {
    const at = '2026-12-22T10:00:00.000Z';
    const text = renderOperatorSection([
      {
        key: 'a',
        kind: 'ci_red',
        at,
        saw: 'CI on Staging has failed (commit a1b2c3d)',
        did: 'filed a fix card',
        outcome: 'acted',
        link: { kind: 'card', id: 'x', label: 'PAW-61' },
        why: 'one fix card per failing streak',
      },
      {
        key: 'b',
        kind: 'stuck',
        at,
        saw: 'PAW-38 waits',
        did: '',
        outcome: 'left_for_owner',
        why: 'reserved',
      },
      {
        key: 'c',
        kind: 'release_backlog',
        at,
        saw: 'release 1.4 went out',
        did: 'Listed only.',
        outcome: 'reported',
      },
    ]);
    expect(text).toContain(
      '- Saw: CI on Staging has failed (commit a1b2c3d). Did: filed a fix card (PAW-61). Why: one fix card per failing streak',
    );
    expect(text).toContain('- Left for you: PAW-38 waits. Why: reserved');
    expect(text).toContain('- Saw: release 1.4 went out. Listed only.');
  });
});
