import { describe, expect, it } from 'vitest';
import {
  busiestLine,
  CheckEvidenceSchema,
  DESK_SUBKIND,
  DESK_SUBKIND_LEVEL,
  ENVIRONMENT_DESK_SUBKINDS,
  environmentProblemOf,
  finalLoad,
  type MachineLoad,
  MachineLoadSchema,
  machineLoadLine,
  overloadedText,
  overloadedTimeout,
  passedAfterOverload,
} from '../src/index.ts';

/** GWP-744: the machine load at a handoff check timeout. */

const load: MachineLoad = {
  at: '2026-12-26T08:00:00.000Z',
  load1: 112,
  load5: 98.4,
  load15: 60,
  cores: 16,
  threshold: 24,
  overloaded: true,
  busiest: [
    { label: 'GWP-739 tester', cardRef: 'GWP-739', role: 'tester', cpuPct: 85.2, procs: 112 },
    { label: 'GWP-734 builder', cardRef: 'GWP-734', role: 'builder', cpuPct: 4, procs: 1 },
    { label: 'other', cpuPct: 3, procs: 30 },
  ],
};
const row = {
  name: 'typecheck',
  command: 'pnpm typecheck',
  status: 'timeout' as const,
};

describe('the machine load schema', () => {
  it('CheckEvidence accepts a load and leaves it out for older runners', () => {
    const withLoad = CheckEvidenceSchema.parse({
      ...row,
      load: { first: load, retry: load, waitedMs: 1000 },
    });
    expect(withLoad.load?.retry?.load1).toBe(112);
    expect(CheckEvidenceSchema.parse(row).load).toBeUndefined();
    expect(MachineLoadSchema.parse({ ...load, busiest: undefined }).busiest).toEqual([]);
    expect(() => MachineLoadSchema.parse({ ...load, cores: 0 })).toThrow();
  });
});

describe('the plain-words helpers', () => {
  it('machineLoadLine and busiestLine', () => {
    expect(machineLoadLine(load)).toBe('load 112 on 16 cores (5 min: 98)');
    expect(machineLoadLine({ ...load, load1: 1.25, load5: 0.5, cores: 1 })).toBe(
      'load 1.3 on 1 core (5 min: 0.5)',
    );
    expect(busiestLine(load)).toBe(
      'GWP-739 tester (85%, 112 processes), GWP-734 builder (4%), other (3%, 30 processes)',
    );
    expect(busiestLine({ ...load, busiest: [] })).toBe('');
  });

  it('overloadedText', () => {
    expect(overloadedText(load)).toBe(
      'The machine was overloaded: load 112 on 16 cores (5 min: 98). Busiest shifts: GWP-739 tester (85%, 112 processes), GWP-734 builder (4%), other (3%, 30 processes).',
    );
    expect(overloadedText({ ...load, busiest: [] })).toBe(
      'The machine was overloaded: load 112 on 16 cores (5 min: 98).',
    );
  });

  it('the last timeout decides: overloadedTimeout, finalLoad, passedAfterOverload', () => {
    const calm = { ...load, overloaded: false };
    expect(overloadedTimeout({ status: 'timeout', load: { first: load } })).toBe(true);
    expect(overloadedTimeout({ status: 'timeout', load: { first: load, retry: calm } })).toBe(false);
    expect(overloadedTimeout({ status: 'timeout', load: { first: calm, retry: load } })).toBe(true);
    expect(overloadedTimeout({ status: 'timeout' })).toBe(false);
    expect(overloadedTimeout({ status: 'passed', load: { first: load } })).toBe(false);
    expect(finalLoad({ load: { first: load, retry: calm } })).toBe(calm);
    expect(passedAfterOverload({ status: 'passed', load: { first: load } })).toBe(true);
    expect(passedAfterOverload({ status: 'passed', load: { first: calm } })).toBe(false);
  });
});

describe('the overloaded environment problem', () => {
  it('a question about an overloaded machine gets one key per workstation', () => {
    const a = environmentProblemOf(
      'typecheck timed out because the machine was overloaded: load 112 on 16 cores',
      'ws1',
    );
    expect(a).toEqual({
      key: 'env:ws1:machine:overloaded',
      target: 'machine',
      signature: 'machine_overloaded',
    });
    expect(environmentProblemOf('The machine was overloaded again (lint)', 'ws1')?.key).toBe(a?.key);
  });

  it('an older text keeps its key', () => {
    expect(environmentProblemOf('connection refused on 127.0.0.1:5433', 'ws1')?.key).toBe(
      'env:ws1:127.0.0.1:5433:conn_refused',
    );
  });

  it('the Desk subkind is an environment notice', () => {
    expect(DESK_SUBKIND.machineOverloaded).toBe('machine_overloaded');
    expect(ENVIRONMENT_DESK_SUBKINDS.has('machine_overloaded')).toBe(true);
    expect(DESK_SUBKIND_LEVEL.machine_overloaded).toBe('notice');
  });
});
