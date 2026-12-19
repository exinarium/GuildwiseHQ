import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { reviewBenchmarkCompare } from '../src/review/benchmark/cli.ts';
import { compareResults, NotComparableError } from '../src/review/benchmark/compare.ts';
import { rate } from '../src/review/benchmark/summarise.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterEach(() => cleanupTmp());

function result(o: {
  version?: string;
  checksum?: string;
  promptHash?: string;
  caught: number;
  falseAlarms: number;
  edge01: number;
}) {
  return {
    schema: 'review-benchmark-result/1',
    meta: {
      set: { version: o.version ?? '1.0.0', checksum: o.checksum ?? 'sha256:a' },
      prompt: {
        promptHash: o.promptHash ?? 'sha256:p',
        instructionsHash: 'sha256:i',
        combinedHash: 'sha256:c',
      },
      samples: 3,
    },
    models: [
      {
        runtime: 'claude-code',
        model: 'sonnet',
        catchRate: rate(o.caught, 100),
        byCategory: { 'edge-case': rate(o.edge01, 3) },
        falseAlarm: rate(o.falseAlarms, 100),
        caughtWrongReason: 2,
        extraFindings: { total: 5 },
        perCase: [
          { caseId: 'edge-01', hits: o.edge01, completed: 3, errored: 0 },
          { caseId: 'edge-02', hits: 1, completed: 3, errored: 0 },
        ],
      },
    ],
    samples: [],
  };
}

describe('compare mode', () => {
  it('shows deltas and per-case changes for the same version', () => {
    const c = compareResults(
      result({ caught: 60, falseAlarms: 10, edge01: 3 }),
      result({ caught: 50, falseAlarms: 20, edge01: 1 }),
    );
    expect(c.comparable).toBe(true);
    const m = c.models[0];
    expect(m?.catchRate.pp).toBe(-10);
    expect(m?.falseAlarm.pp).toBe(10);
    expect(m?.caseChanges).toEqual([{ caseId: 'edge-01', a: '3/3', b: '1/3' }]);
    expect(m?.exceedsThreshold).toBe(false);
  });

  it('flags a move above the threshold (16 pp) but not at it (15 pp)', () => {
    const at = compareResults(
      result({ caught: 60, falseAlarms: 0, edge01: 1 }),
      result({ caught: 45, falseAlarms: 0, edge01: 1 }),
    );
    expect(at.models[0]?.exceedsThreshold).toBe(false);
    const over = compareResults(
      result({ caught: 60, falseAlarms: 0, edge01: 1 }),
      result({ caught: 44, falseAlarms: 0, edge01: 1 }),
    );
    expect(over.models[0]?.exceedsThreshold).toBe(true);
  });

  it('refuses a different set version, checksum or prompt hash, and warns with force', () => {
    const a = result({ caught: 50, falseAlarms: 0, edge01: 1 });
    for (const b of [
      result({ caught: 50, falseAlarms: 0, edge01: 1, version: '1.1.0' }),
      result({ caught: 50, falseAlarms: 0, edge01: 1, checksum: 'sha256:b' }),
      result({ caught: 50, falseAlarms: 0, edge01: 1, promptHash: 'sha256:q' }),
    ])
      expect(() => compareResults(a, b)).toThrow(NotComparableError);
    const forced = compareResults(a, result({ caught: 50, falseAlarms: 0, edge01: 1, version: '1.1.0' }), {
      force: true,
    });
    expect(forced.comparable).toBe(false);
    expect(forced.mismatches[0]).toContain('set version');
  });

  it('the command exits 2 when refused and writes compare.md with a banner when forced', () => {
    const dir = tmp();
    const fa = join(dir, 'a.json');
    const fb = join(dir, 'b.json');
    writeFileSync(fa, JSON.stringify(result({ caught: 50, falseAlarms: 0, edge01: 1 })));
    writeFileSync(
      fb,
      JSON.stringify(result({ caught: 50, falseAlarms: 0, edge01: 1, promptHash: 'sha256:q' })),
    );
    const lines: string[] = [];
    expect(reviewBenchmarkCompare(fa, fb, {}, (l) => lines.push(l))).toBe(2);
    expect(lines.join('\n')).toContain('Refused');
    const out = join(dir, 'cmp');
    expect(reviewBenchmarkCompare(fa, fb, { force: true, out }, () => undefined)).toBe(0);
    expect(readFileSync(join(out, 'compare.md'), 'utf8')).toContain('WARNING: NOT COMPARABLE');
    expect(existsSync(join(out, 'compare.json'))).toBe(true);
  });
});
