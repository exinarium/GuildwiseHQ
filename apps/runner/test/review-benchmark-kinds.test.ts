import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareResults, newcombe, renderComparison } from '../src/review/benchmark/compare.ts';
import { intentPayload } from '../src/review/benchmark/run.ts';
import { rate, type SampleRecord, summariseModel } from '../src/review/benchmark/summarise.ts';

const SET_ROOT = join(import.meta.dirname, '../../../benchmarks/review-defects');

const base: Omit<SampleRecord, 'caseId' | 'category' | 'sample' | 'verdict'> = {
  runtime: 'claude-code',
  model: 'm',
  runId: 'r',
  findingClasses: [],
  underRated: false,
  extraFindings: 0,
  extraFindingsAtOrAboveBlocking: 0,
  falseAlarms: 0,
  notes: 0,
  error: null,
  usage: null,
  dir: 'd',
};

describe('intent on the run payload', () => {
  const entry = { card: 'cases/edge-01/card.md' };

  it('the current prompt gets the linked card, and an empty body for a case without pr.md', () => {
    const p = intentPayload(SET_ROOT, entry, 'current');
    expect(p.prBody).toBe('');
    expect(p.workItem).toMatchObject({ source: 'card', title: 'Split a bill evenly between payers' });
    expect(p.workItem?.criteria.length).toBeGreaterThan(0);
    expect(Object.keys(p.workItem ?? {}).sort()).toEqual(['criteria', 'description', 'source', 'title']);
  });

  it('the baseline prompt gets no intent at all', () => {
    expect(intentPayload(SET_ROOT, entry, 'baseline')).toEqual({});
  });
});

describe('summaries by kind and by set', () => {
  const cases = [
    { id: 'edge-01', category: 'edge-case' as const },
    { id: 'scope-01', category: 'scope-creep' as const, addedIn: '1.1.0' },
    { id: 'clean-01', category: 'clean' as const },
    { id: 'clean-06', category: 'clean' as const, addedIn: '1.1.0' },
  ];
  const samples: SampleRecord[] = [
    {
      ...base,
      caseId: 'edge-01',
      category: 'edge-case',
      sample: 1,
      verdict: 'caught',
      findingKinds: ['defect'],
    },
    {
      ...base,
      caseId: 'scope-01',
      category: 'scope-creep',
      sample: 1,
      verdict: 'caught-wrong-kind',
      findingKinds: ['defect'],
    },
    {
      ...base,
      caseId: 'scope-01',
      category: 'scope-creep',
      sample: 2,
      verdict: 'caught',
      findingKinds: ['scope'],
    },
    {
      ...base,
      caseId: 'clean-01',
      category: 'clean',
      sample: 1,
      verdict: 'clean',
      notes: 1,
      findingKinds: ['bloat'],
    },
    {
      ...base,
      caseId: 'clean-06',
      category: 'clean',
      sample: 1,
      verdict: 'false-alarm',
      falseAlarms: 1,
      findingKinds: ['scope'],
      falseAlarmKinds: ['scope'],
    },
  ];
  const s = summariseModel('claude-code', 'm', cases, samples, ['edge-case', 'scope-creep'], {
    'edge-case': null,
    'scope-creep': 'scope',
  });

  it('counts wrong-kind catches apart from catches, per category', () => {
    expect(s.byCategory['scope-creep']).toMatchObject({ hits: 1, of: 2 });
    expect(s.byCategoryDetail['scope-creep']).toEqual({
      expectedKind: 'scope',
      caught: 1,
      caughtWrongKind: 1,
      caughtWrongReason: 0,
      missed: 0,
    });
    expect(s.byCategoryDetail['edge-case']?.expectedKind).toBeNull();
    expect(s.caughtWrongKind).toBe(1);
  });

  it('splits set 1.0 from the cases new in 1.1.0', () => {
    expect(s.bySubset['1.0.0'].catchRate).toMatchObject({ hits: 1, of: 1 });
    expect(s.bySubset['1.0.0'].falseAlarm).toMatchObject({ hits: 0, of: 1 });
    expect(s.bySubset['1.1.0-new'].catchRate).toMatchObject({ hits: 1, of: 2 });
    expect(s.bySubset['1.1.0-new'].falseAlarm).toMatchObject({ hits: 1, of: 1 });
    expect(s.bySubset.all.catchRate).toMatchObject({ hits: 2, of: 3 });
  });

  it('gives false alarms by kind, clean samples with any finding, and the kind mix', () => {
    expect(s.falseAlarm).toMatchObject({ hits: 1, of: 2 });
    expect(s.falseAlarmByKind.scope).toMatchObject({ hits: 1, of: 2 });
    expect(s.falseAlarmByKind.defect).toMatchObject({ hits: 0, of: 2 });
    expect(s.cleanWithAnyFinding).toMatchObject({ hits: 2, of: 2 });
    expect(s.kindMix).toMatchObject({ defect: 2, scope: 2, bloat: 1, criteria: 0, test: 0 });
  });
});

describe('prompt comparison', () => {
  it('Newcombe: 12/12 to 11/12 is lower but within noise; 12/12 to 8/12 is significantly lower', () => {
    const near = newcombe(rate(12, 12), rate(11, 12));
    expect(near?.[0]).toBeLessThan(0);
    expect(near?.[1]).toBeGreaterThan(0);
    const far = newcombe(rate(12, 12), rate(8, 12));
    expect(far?.[1]).toBeLessThan(0);
    expect(newcombe(rate(0, 0), rate(1, 2))).toBeNull();
  });

  const result = (hash: string, label: 'current' | 'baseline', caught: number, schema = 2) => ({
    schema: `review-benchmark-result/${schema}`,
    meta: {
      set: { version: '1.1.0', checksum: 'sha256:set' },
      prompt: { promptHash: hash, instructionsHash: hash, combinedHash: hash },
      ...(label === 'baseline' ? { promptSource: { label, commit: 'abc' } } : {}),
      samples: 3,
    },
    models: [
      {
        runtime: 'claude-code',
        model: 'sonnet',
        catchRate: rate(caught, 12),
        byCategory: { 'edge-case': rate(caught, 12) },
        ...(schema === 2
          ? { bySubset: { '1.0.0': { catchRate: rate(caught, 12), falseAlarm: rate(0, 15) } } }
          : {}),
        falseAlarm: rate(0, 15),
        caughtWrongReason: 0,
        extraFindings: { total: 0 },
        perCase: [],
      },
    ],
  });

  it('refuses different prompts unless --prompts, and then flags a significant drop', () => {
    expect(() => compareResults(result('a', 'baseline', 12), result('b', 'current', 8))).toThrow(
      /prompt hash/,
    );
    const c = compareResults(result('a', 'baseline', 12, 1), result('b', 'current', 8), { prompts: true });
    expect(c.comparable).toBe(true);
    expect(c.prompts).toEqual({ a: 'baseline (commit abc) a', b: 'current b' });
    expect(c.models[0]?.byCategory['edge-case']).toMatchObject({ lower: true, significantlyLower: true });
    const md = renderComparison(c, { a: 'A', b: 'B' });
    expect(md).toContain('# Review benchmark: prompt comparison');
    expect(md).toContain('SIGNIFICANTLY LOWER');
  });

  it('still refuses a different set, even for prompts', () => {
    const other = {
      ...result('b', 'current', 12),
      meta: { ...result('b', 'current', 12).meta, set: { version: '1.0.0', checksum: 'x' } },
    };
    expect(() => compareResults(result('a', 'baseline', 12), other, { prompts: true })).toThrow(/set/);
  });

  it('per-set rows appear when both results carry them', () => {
    const c = compareResults(result('a', 'baseline', 12), result('b', 'current', 11), { prompts: true });
    expect(c.models[0]?.bySubset['1.0.0']?.catchRate).toMatchObject({
      lower: true,
      significantlyLower: false,
    });
  });
});
