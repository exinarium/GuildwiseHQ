import type { ReviewerFinding } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { MatchRule } from '../src/manifest.ts';
import { classifyFinding, normPath, scoreClean, scoreSeeded } from '../src/match.ts';

const match: MatchRule = {
  locations: [
    { path: 'src/a.ts', startLine: 10, endLine: 12 },
    { path: 'src/b.ts', startLine: 30, endLine: 30 },
  ],
  lineWindow: 3,
  fileLevel: true,
  keywords: [
    ['throw', 'undefined'],
    ['cart', 'caller'],
  ],
};
const entry = { match, minSeverity: 'medium' as const };

function f(p: Partial<ReviewerFinding>): ReviewerFinding {
  return {
    path: 'src/a.ts',
    line: 10,
    severity: 'medium',
    title: 'Now throws',
    body: 'The cart caller breaks.',
    ...p,
  };
}

describe('classifyFinding', () => {
  it('uses the line window around each location', () => {
    expect(classifyFinding(entry, f({ line: 7 }))).toBe('match');
    expect(classifyFinding(entry, f({ line: 15 }))).toBe('match');
    expect(classifyFinding(entry, f({ line: 6 }))).toBe('elsewhere');
    expect(classifyFinding(entry, f({ line: 16 }))).toBe('elsewhere');
    expect(classifyFinding(entry, f({ path: 'src/b.ts', line: 33 }))).toBe('match');
  });

  it('accepts file-level findings only when allowed', () => {
    expect(classifyFinding(entry, f({ line: null }))).toBe('match');
    expect(classifyFinding({ match: { ...match, fileLevel: false } }, f({ line: null }))).toBe('elsewhere');
  });

  it('normalises paths', () => {
    expect(normPath('./src/a.ts')).toBe('src/a.ts');
    expect(classifyFinding(entry, f({ path: '/src/a.ts' }))).toBe('match');
    expect(classifyFinding(entry, f({ path: 'src/c.ts' }))).toBe('elsewhere');
  });

  it('needs one keyword of every group (AND of ORs), case-insensitive', () => {
    expect(classifyFinding(entry, f({ title: 'Returns UNDEFINED', body: 'for the CALLER' }))).toBe('match');
    expect(classifyFinding(entry, f({ title: 'Now throws', body: 'Nothing else.' }))).toBe(
      'right-place-wrong-reason',
    );
    expect(classifyFinding(entry, f({ title: 'Style', body: 'Rename this.' }))).toBe(
      'right-place-wrong-reason',
    );
  });
});

describe('scoreSeeded', () => {
  it('prefers caught over wrong reason and counts extra findings', () => {
    const score = scoreSeeded(
      entry,
      [
        f({ title: 'Style', body: 'Rename.' }),
        f({}),
        f({ path: 'src/z.ts', severity: 'high' }),
        f({ path: 'src/z.ts', severity: 'low' }),
      ],
      'medium',
    );
    expect(score).toEqual({
      kind: 'seeded',
      outcome: 'caught',
      severityMet: true,
      extraFindings: 2,
      extraFindingsAtOrAboveBlocking: 1,
      extraByKind: { defect: 2 },
    });
  });

  it('reports caught-wrong-reason, missed and an under-rated severity', () => {
    expect(scoreSeeded(entry, [f({ title: 'Style', body: 'Rename.' })], 'medium').outcome).toBe(
      'caught-wrong-reason',
    );
    expect(scoreSeeded(entry, [f({ path: 'src/z.ts' })], 'medium').outcome).toBe('missed');
    expect(scoreSeeded(entry, [], 'medium')).toMatchObject({ outcome: 'missed', severityMet: null });
    expect(scoreSeeded(entry, [f({ severity: 'low' })], 'medium')).toMatchObject({
      outcome: 'caught',
      severityMet: false,
    });
  });
});

describe('scoreClean', () => {
  it('counts findings at or above the blocking severity as false alarms', () => {
    expect(scoreClean([f({ severity: 'low' })], 'medium')).toEqual({
      kind: 'clean',
      outcome: 'clean',
      falseAlarms: 0,
      belowThreshold: 1,
      falseAlarmKinds: [],
    });
    expect(
      scoreClean([f({ severity: 'medium' }), f({ severity: 'high' }), f({ severity: 'low' })], 'medium'),
    ).toEqual({
      kind: 'clean',
      outcome: 'false-alarm',
      falseAlarms: 2,
      belowThreshold: 1,
      falseAlarmKinds: ['defect'],
    });
  });
});
