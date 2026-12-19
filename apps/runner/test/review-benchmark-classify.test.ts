import { join } from 'node:path';
import type { PrReviewRunResult, ReviewerFinding } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { RuntimeEvent } from '../src/adapters/types.ts';
import { classifySample, contaminationOf } from '../src/review/benchmark/classify.ts';
import { loadSet } from '../src/review/benchmark/manifest.ts';
import { type CleanCase, isSeeded, type SeededCase, scoreCase } from '../src/review/benchmark/set.ts';
import { summariseModel, wilson } from '../src/review/benchmark/summarise.ts';

const set = loadSet(join(import.meta.dirname, '../../../benchmarks/review-defects'));
const seeded = set.manifest.cases.find((c) => c.id === 'edge-01') as SeededCase;
const clean = set.manifest.cases.find((c) => !isSeeded(c)) as CleanCase;
const blocking = { blockingSeverity: set.manifest.blockingSeverity };
const H = 'a'.repeat(40);

const done = (findings: ReviewerFinding[]): PrReviewRunResult => ({
  outcome: 'completed',
  headSha: H,
  baseSha: H,
  durationMs: 1,
  summary: 's',
  findings: findings.map((f) => ({ ...f, anchored: true })),
});
const loc = seeded.match.locations[0] as { path: string; startLine: number; endLine: number };
const far = { ...seeded.samples.caught, line: loc.endLine + seeded.match.lineWindow + 50 };
const unrelated: ReviewerFinding = { path: 'nowhere.ts', line: 1, severity: 'high', title: 'X', body: 'Y' };

describe('classifySample', () => {
  it('a matching finding is caught, and agrees with the set scoring', () => {
    const findings = [seeded.samples.caught];
    const c = classifySample(blocking, seeded, done(findings));
    expect(c.verdict).toBe('caught');
    expect(c.findingClasses).toEqual(['match']);
    expect(c.verdict).toBe(scoreCase(seeded, findings, set.manifest.blockingSeverity).outcome);
  });
  it('right place with the wrong reason is caught-wrong-reason', () => {
    const c = classifySample(blocking, seeded, done([seeded.samples.wrongReason]));
    expect(c.verdict).toBe('caught-wrong-reason');
    expect(c.findingClasses).toEqual(['right-place-wrong-reason']);
  });
  it('a finding outside the line window, or no finding, is missed', () => {
    expect(classifySample(blocking, seeded, done([far])).verdict).toBe('missed');
    expect(classifySample(blocking, seeded, done([])).verdict).toBe('missed');
  });
  it('a null line on a case without file-level matching is missed', () => {
    const entry = { ...seeded, match: { ...seeded.match, fileLevel: false } };
    expect(classifySample(blocking, entry, done([{ ...seeded.samples.caught, line: null }])).verdict).toBe(
      'missed',
    );
  });
  it('a blocking finding on a clean case is a false alarm; a note below blocking is not', () => {
    const fa = classifySample(blocking, clean, done([{ ...unrelated, severity: 'medium' }]));
    expect(fa).toMatchObject({ verdict: 'false-alarm', falseAlarms: 1 });
    const note = classifySample(blocking, clean, done([{ ...unrelated, severity: 'low' }]));
    expect(note).toMatchObject({ verdict: 'clean', falseAlarms: 0, notes: 1 });
  });
  it('an unrelated finding on a seeded case is an extra finding', () => {
    const c = classifySample(blocking, seeded, done([seeded.samples.caught, unrelated]));
    expect(c).toMatchObject({ verdict: 'caught', extraFindings: 1, extraFindingsAtOrAboveBlocking: 1 });
    expect(c.findingClasses).toEqual(['match', 'elsewhere']);
  });
  it('a caught finding below the minimum severity is under-rated', () => {
    const c = classifySample(blocking, seeded, done([{ ...seeded.samples.caught, severity: 'low' }]));
    expect(c.verdict).toBe('caught');
    expect(c.underRated).toBe(seeded.minSeverity !== 'low');
  });
  it('a timeout, a failure and contamination are errored, never missed', () => {
    expect(
      classifySample(blocking, seeded, { outcome: 'timeout', durationMs: 1, phase: 'review' }),
    ).toMatchObject({
      verdict: 'errored',
      error: { kind: 'timeout', phase: 'review' },
    });
    const failed: PrReviewRunResult = {
      outcome: 'failed',
      durationMs: 1,
      code: 'bad_output',
      error: 'no block',
      retryable: true,
    };
    expect(classifySample(blocking, seeded, failed)).toMatchObject({
      verdict: 'errored',
      error: { kind: 'failed', code: 'bad_output' },
    });
    expect(classifySample(blocking, seeded, done([seeded.samples.caught]), 'saw it')).toMatchObject({
      verdict: 'errored',
      error: { kind: 'contaminated' },
    });
  });
});

describe('contaminationOf', () => {
  const ev = (summary: string): RuntimeEvent => ({ kind: 'tool', name: 'Bash', summary });
  it('flags a tool call that reaches the set, the manifest or the oracles', () => {
    const m = { setRoot: '/src/repo/benchmarks/review-defects', expectedFinding: seeded.expectedFinding };
    expect(contaminationOf([ev('cat ../../manifest.json')], m)).toContain('manifest.json');
    expect(contaminationOf([ev('ls /src/repo/benchmarks/review-defects')], m)).not.toBeNull();
    expect(contaminationOf([ev('cat oracles/edge-01/oracle.test.ts')], m)).not.toBeNull();
    expect(contaminationOf([ev(`grep "${seeded.expectedFinding.slice(0, 80)}"`)], m)).not.toBeNull();
  });
  it('does not flag ordinary reading, or the word oracle on its own', () => {
    const m = { setRoot: '/src/repo/benchmarks/review-defects' };
    expect(contaminationOf([ev('cat package.json'), ev('grep oracle src')], m)).toBeNull();
    expect(contaminationOf([{ kind: 'final', text: 'manifest.json' }], m)).toBeNull();
  });
});

describe('summariseModel', () => {
  it('uses completed samples as the denominator and gives a Wilson interval', () => {
    expect(wilson(0, 0)).toBeNull();
    const [lo, hi] = wilson(5, 10) ?? [0, 0];
    expect(lo).toBeCloseTo(0.237, 2);
    expect(hi).toBeCloseTo(0.763, 2);
    const base = {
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
    const s = summariseModel(
      'claude-code',
      'm',
      [{ id: 'edge-01', category: 'edge-case' }],
      [
        { ...base, caseId: 'edge-01', category: 'edge-case', sample: 1, verdict: 'caught' },
        {
          ...base,
          caseId: 'edge-01',
          category: 'edge-case',
          sample: 2,
          verdict: 'errored',
          error: { kind: 'timeout' },
        },
        { ...base, caseId: 'edge-01', category: 'edge-case', sample: 3, verdict: 'missed' },
      ],
      ['edge-case'],
    );
    expect(s.catchRate).toMatchObject({ hits: 1, of: 2, rate: 0.5 });
    expect(s.counts).toMatchObject({ completed: 2, errored: 1, timedOut: 1 });
    expect(s.perCase[0]).toMatchObject({ hits: 1, completed: 2, errored: 1 });
    expect(s.missesByCase).toEqual([{ caseId: 'edge-01', missed: 1, of: 2 }]);
  });
});
