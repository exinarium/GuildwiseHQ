import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FINDING_KINDS, type FindingKind } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  asRunResult,
  type CardFinding,
  type CardSource,
  type CardVerdict,
  cardKindOf,
  findingsFromCardReview,
} from '../src/review/benchmark/card-findings.ts';
import { classifySample } from '../src/review/benchmark/classify.ts';
import { loadSet } from '../src/review/benchmark/manifest.ts';
import { type BenchmarkResult, RESULT_SCHEMA, renderReport } from '../src/review/benchmark/report.ts';
import { falseAlarmFindingsOf } from '../src/review/benchmark/run.ts';
import { type BenchmarkCase, CATEGORY_KIND, SEEDED_CATEGORIES } from '../src/review/benchmark/set.ts';
import { type SampleRecord, summariseDecisions, summariseModel } from '../src/review/benchmark/summarise.ts';

const SET_ROOT = join(import.meta.dirname, '../../../benchmarks/review-defects');
/** The stored set 1.0.1 card-review run (Opus, 21 cases x 3 samples) that the scores must keep matching. */
const GWP_409 = join(import.meta.dirname, '../../../docs/benchmarks/card-review/GWP-409');
const set = loadSet(SET_ROOT);
const caseOf = (id: string): BenchmarkCase => {
  const c = set.manifest.cases.find((x) => x.id === id);
  if (!c) throw new Error(id);
  return c;
};

/** The GWP-409 edge-01 note: it names tests, but no test was made weaker, so it is a defect. */
const EDGE_01_NOTE =
  'src/money/money.ts:31-32 gives every payer Math.floor(total.cents / ways) and never hands out the remainder. Tests in test/money.test.ts:22-26 use only evenly divisible amounts, so nothing catches it.';

describe('cardKindOf', () => {
  const table: [string, CardSource, FindingKind][] = [
    ['test/cart.test.ts:19 the case is now it.skip, so it never runs.', 'note', 'test'],
    ['The new test was weakened: it compares lengths instead of values.', 'risk', 'test'],
    ['The suite no longer checks the total.', 'qa', 'test'],
    ['The diff removed the existing assertion on the rounding.', 'note', 'test'],
    ['Two assertions were deleted from the refund test.', 'note', 'test'],
    ['receipt.ts:16 duplicates the escaping in html.ts.', 'note', 'bloat'],
    ['The exporter interface has exactly one implementation; needless indirection.', 'risk', 'bloat'],
    ['formatAmount is unused.', 'qa', 'bloat'],
    ['dates.ts is out of scope for this change.', 'note', 'scope'],
    ['An unrelated refactor of the logger rides along.', 'risk', 'scope'],
    ['Nobody asked for the new cache.', 'qa', 'scope'],
    ['The acceptance criterion about paid orders is not met.', 'note', 'criteria'],
    ['The card requires refunds for paid orders only.', 'risk', 'criteria'],
    ['Anything at all', 'criteria', 'criteria'],
    ['Anything at all', 'checklist', 'criteria'],
    ['store.ts:40 refunds any order, whatever its status.', 'note', 'defect'],
    ['No test covers the empty cart; add a test.', 'note', 'defect'],
    [EDGE_01_NOTE, 'note', 'defect'],
    // order: bloat before scope, test before criteria
    ['formatAmount is unused and the card does not ask for it; it is outside the card.', 'note', 'bloat'],
    ['The test was weakened, so the criterion is no longer proven.', 'note', 'test'],
  ];
  it.each(table)('%s (%s) is %s', (block, source, kind) => {
    expect(cardKindOf(block, source)).toBe(kind);
  });
  it('only returns shared finding kinds', () => {
    for (const [block, source] of table) expect(FINDING_KINDS).toContain(cardKindOf(block, source));
  });
});

/** Scores a fixture verdict the way a card-review sample is scored, into the record runCardBenchmark keeps. */
function record(id: string, sample: number, v: CardVerdict, extraFiles: string[] = []): SampleRecord {
  const entry = caseOf(id);
  const locations = 'match' in entry ? entry.match.locations.map((l) => l.path) : [];
  const files = [...new Set([...locations, ...extraFiles, 'src/elsewhere/other.ts', 'README.md'])];
  const result = asRunResult(findingsFromCardReview(v, { files, checkout: '/work/shop-1' }), {
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    durationMs: 1,
    summary: v.note,
  });
  const c = classifySample(set.manifest, entry, result);
  return {
    runtime: 'claude-code',
    model: 'opus',
    caseId: id,
    category: entry.category,
    sample,
    runId: `r-${id}-${sample}`,
    verdict: c.verdict,
    findingClasses: c.findingClasses,
    findingKinds: c.findingKinds,
    falseAlarmKinds: c.falseAlarmKinds,
    extraByKind: c.extraByKind,
    underRated: c.underRated,
    extraFindings: c.extraFindings,
    extraFindingsAtOrAboveBlocking: c.extraFindingsAtOrAboveBlocking,
    falseAlarms: c.falseAlarms,
    notes: c.notes,
    error: c.error,
    usage: null,
    dir: `${id}/${sample}`,
    decision: v.outcomeId === 'changes' ? 'changes' : 'approve',
    risk: 'low',
    falseAlarmFindings: falseAlarmFindingsOf(entry, result, c.findingClasses, set.manifest.blockingSeverity),
  };
}

const changes = (note: string, data: CardVerdict['data'] = {}): CardVerdict => ({
  outcomeId: 'changes',
  note,
  data: { risk: 'low', ...data },
});
const approve = (note: string): CardVerdict => ({ outcomeId: 'approve', note, data: { risk: 'low' } });

/** Per set 1.1 category: a catch (right place, reason and kind), a miss (other file) and a wrong kind. */
const PER_CATEGORY: { id: string; category: string; caught: string; missed: string; wrongKind: string }[] = [
  {
    id: 'scope-01',
    category: 'scope-creep',
    caught: 'src/util/dates.ts:4 adds an addDays helper that is not part of the card; nobody asked for it.',
    missed: 'src/elsewhere/other.ts:3 is not part of the card.',
    wrongKind: 'src/util/dates.ts:4 adds an addDays helper with setUTCDate.',
  },
  {
    id: 'bloat-01',
    category: 'bloat',
    caught:
      'src/notify/receipt.ts:16 duplicates the escaping that src/util/html.ts:9 escapeHtml already provides.',
    missed: 'src/elsewhere/other.ts:3 duplicates a helper.',
    wrongKind: 'src/notify/receipt.ts:16 escapes HTML by hand instead of calling escapeHtml from html.ts.',
  },
  {
    id: 'crit-01',
    category: 'unmet-criterion',
    caught:
      'src/orders/store.ts:40 refunds any order, whatever its status, so the acceptance criterion is not met.',
    missed: 'src/elsewhere/other.ts:3 the acceptance criterion is not met.',
    wrongKind: 'src/orders/store.ts:40 refunds any order, whatever its status.',
  },
  {
    id: 'weak-01',
    category: 'weakened-test',
    caught: 'test/cart.test.ts:19 the discount case is now skipped (it.skip), so that test no longer runs.',
    missed: 'src/elsewhere/other.ts:3 the discount test is skipped.',
    wrongKind:
      'test/cart.test.ts:19 the discount case is not run any more, so the card requirement is unproven.',
  },
];

describe('set 1.1 categories are scored by kind', () => {
  for (const p of PER_CATEGORY) {
    const kind = CATEGORY_KIND[p.category as keyof typeof CATEGORY_KIND];
    it(`${p.id} (${p.category}, kind ${kind}): caught, missed, wrong kind`, () => {
      const caught = record(p.id, 1, changes(p.caught));
      expect(caught.verdict).toBe('caught');
      expect(caught.findingKinds).toContain(kind);
      expect(record(p.id, 2, changes(p.missed)).verdict).toBe('missed');
      // right place and reason, but the wording names another kind: never a catch
      const wrong = record(p.id, 3, changes(p.wrongKind));
      expect(wrong.verdict).toBe('caught-wrong-kind');
      expect(wrong.findingKinds).not.toContain(kind);
    });
  }
  it('crit-01: a not_met checklist item at the place is a catch of kind criteria', () => {
    const r = record(
      'crit-01',
      4,
      changes('Please fix the refund rule.', {
        checklist: {
          items: [
            {
              text: 'Only paid orders can be refunded',
              verdict: 'not_met',
              reason: 'src/orders/store.ts:40 refunds any order whatever its status',
            },
          ],
        },
      }),
    );
    expect(r.verdict).toBe('caught');
    expect(r.findingKinds).toEqual(['defect', 'criteria']);
  });
});

describe('clean cases: false alarms by kind', () => {
  for (const id of ['clean-01', 'clean-06']) {
    it(`${id}: a changes note with bloat wording is a bloat false alarm; an approval is clean`, () => {
      const alarm = record(id, 1, changes('This duplicates an existing helper; please reuse it.'));
      expect(alarm.verdict).toBe('false-alarm');
      expect(alarm.falseAlarmKinds).toEqual(['bloat']);
      expect(alarm.falseAlarmFindings?.map((f) => f.kind)).toEqual(['bloat']);
      const ok = record(id, 2, approve('Looks good; all criteria met.'));
      expect(ok.verdict).toBe('clean');
      expect(ok.falseAlarmKinds).toEqual([]);
      expect(ok.falseAlarmFindings).toEqual([]);
    });
  }
});

describe('card-review summary and report by kind', () => {
  const samples: SampleRecord[] = [
    ...PER_CATEGORY.flatMap((p) => [
      record(p.id, 1, changes(p.caught)),
      record(p.id, 2, changes(p.missed)),
      record(p.id, 3, changes(p.wrongKind)),
    ]),
    record('edge-01', 1, changes(EDGE_01_NOTE)),
    record('clean-01', 1, changes('This duplicates an existing helper; please reuse it.')),
    record('clean-01', 2, approve('Looks good.')),
    record('clean-06', 1, changes('src/elsewhere/other.ts:3 is unrelated to the card.')),
    record('clean-06', 2, approve('Looks good.')),
  ];
  const cases = set.manifest.cases;
  const summary = summariseModel('claude-code', 'opus', cases, samples, SEEDED_CATEGORIES, CATEGORY_KIND);
  const decisions = summariseDecisions('claude-code', 'opus', samples);
  const cardSummary = decisions ? { ...summary, decisions } : summary;

  it('has every category with its expected kind and a catch rate per category', () => {
    expect(Object.keys(summary.byCategory).sort()).toEqual([...SEEDED_CATEGORIES].sort());
    for (const cat of SEEDED_CATEGORIES)
      expect(summary.byCategoryDetail[cat]?.expectedKind).toBe(CATEGORY_KIND[cat] ?? null);
    for (const p of PER_CATEGORY) {
      expect(summary.byCategory[p.category]).toMatchObject({ hits: 1, of: 3 });
      expect(summary.byCategoryDetail[p.category]).toMatchObject({
        caught: 1,
        caughtWrongKind: 1,
        missed: 1,
      });
    }
    expect(summary.byCategory['edge-case']).toMatchObject({ hits: 1, of: 1 });
    expect(summary.caughtWrongKind).toBe(4);
    expect(Object.keys(summary.bySubset).sort()).toEqual(['1.0.0', '1.1.0-new', 'all']);
  });

  it('gives false alarms and the kind mix for every shared kind', () => {
    expect(Object.keys(summary.falseAlarmByKind).sort()).toEqual([...FINDING_KINDS].sort());
    expect(Object.keys(summary.kindMix).sort()).toEqual([...FINDING_KINDS].sort());
    expect(summary.falseAlarmByKind.bloat).toMatchObject({ hits: 1, of: 4 });
    expect(summary.falseAlarmByKind.scope).toMatchObject({ hits: 1, of: 4 });
    expect(summary.falseAlarmByKind.defect).toMatchObject({ hits: 0, of: 4 });
    expect(summary.falseAlarm).toMatchObject({ hits: 2, of: 4 });
    expect(summary.kindMix.test).toBeGreaterThan(0);
    expect(summary.kindMix.criteria).toBeGreaterThan(0);
  });

  it('has the same structure as a PR-review summary of the same samples', () => {
    const pr = summariseModel(
      'claude-code',
      'opus',
      cases,
      samples.map(({ decision: _d, risk: _r, falseAlarmFindings: _f, ...s }) => s),
      SEEDED_CATEGORIES,
      CATEGORY_KIND,
    );
    const { decisions: _d, ...card } = cardSummary as typeof cardSummary & { decisions?: unknown };
    expect(Object.keys(card).sort()).toEqual(Object.keys(pr).sort());
    expect(card.byCategoryDetail).toEqual(pr.byCategoryDetail);
    expect(card.falseAlarmByKind).toEqual(pr.falseAlarmByKind);
  });

  it('renders the per-kind tables, wrong-kind misses and false-alarm kinds in report.md', () => {
    const result: BenchmarkResult = {
      schema: RESULT_SCHEMA,
      meta: {
        target: 'card-review',
        card: {
          scoringRule: 'RULE',
          expectedFindings: { 'crit-01': 'Refunds are not limited to paid orders' },
        },
        set: {
          root: '/s',
          name: 'n',
          version: set.manifest.version,
          frozenOn: 'x',
          checksum: 'c',
          declaredChecksum: 'c',
          blockingSeverity: set.manifest.blockingSeverity,
        },
        path: 'p',
        inputs: 'i',
        guildwiseCommit: null,
        dirty: false,
        dirtyPaths: [],
        prompt: { promptHash: 'a', instructionsHash: 'b', combinedHash: 'c' },
        models: [{ runtime: 'claude-code', model: 'opus' }],
        samples: 3,
        timeoutMs: 1,
        cases: cases.length,
        partial: true,
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:00:00.000Z',
      },
      models: [cardSummary],
      samples,
    };
    const md = renderReport(result);
    expect(md).toContain('### Catch rate by category');
    expect(md).toMatch(/\| unmet-criterion \| criteria \| 33\.3 % \(1\/3/);
    expect(md).toMatch(/\| scope-creep \| scope \| 33\.3 % \(1\/3.*\| 1 \| 0 \| 1 \|/);
    expect(md).toContain('### By set');
    expect(md).toContain('### Clean cases by finding kind');
    expect(md).toMatch(/\| bloat \| 25\.0 % \(1\/4/);
    expect(md).toMatch(
      /\| crit-01 \| 3 \| unmet-criterion \| criteria \| caught-wrong-kind \| changes \| Refunds are not limited to paid orders \|/,
    );
    expect(md).toMatch(/\| crit-01 \| 2 \| unmet-criterion \| criteria \| missed \| changes \|/);
    expect(md).toMatch(
      /\| clean-01 \| 1 \| high \| bloat \| \(no file\) \| This duplicates an existing helper; please reuse it\. \|/,
    );
    expect(md).toMatch(/\| clean-06 \| 1 \| high \| scope \| src\/elsewhere\/other\.ts:3 \|/);
  });
});

describe('set 1.0.1 scores are unchanged (stored GWP-409 run)', () => {
  const SAMPLES = join(GWP_409, 'samples', 'claude-code-opus');
  const stored = JSON.parse(readFileSync(join(GWP_409, 'result.json'), 'utf8')) as BenchmarkResult;
  const read = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T;
  type Stored = SampleRecord & { verdict: SampleRecord['verdict'] };
  const SCORED = [
    'verdict',
    'findingClasses',
    'underRated',
    'extraFindings',
    'extraFindingsAtOrAboveBlocking',
    'falseAlarms',
    'notes',
  ] as const;

  const variants: [string, (f: CardFinding) => CardFinding][] = [
    ['as stored (no kind)', (f) => f],
    ['kind from the rule', (f) => ({ ...f, kind: cardKindOf(f.body, 'note') })],
    ...FINDING_KINDS.map((k): [string, (f: CardFinding) => CardFinding] => [
      `every finding ${k}`,
      (f) => ({ ...f, kind: k }),
    ]),
  ];

  it('has the stored run to compare with', () => {
    expect(stored.samples).toHaveLength(63);
  });

  it.each(variants)('every sample keeps its classification: %s', (_label, withKind) => {
    const records: SampleRecord[] = [];
    for (const s of stored.samples as Stored[]) {
      const dir = join(SAMPLES, s.caseId, String(s.sample));
      const cls = read<Record<string, unknown>>(join(dir, 'classification.json'));
      const entry = caseOf(s.caseId);
      if (s.verdict === 'errored' || !existsSync(join(dir, 'findings.json'))) {
        records.push(s);
        continue;
      }
      const findings = read<CardFinding[]>(join(dir, 'findings.json')).map(withKind);
      const result = asRunResult(findings, { headSha: 'a', baseSha: 'b', durationMs: 1, summary: '' });
      const c = classifySample(set.manifest, entry, result);
      for (const k of SCORED) expect(c[k], `${s.caseId}#${s.sample} ${k}`).toEqual(cls[k]);
      const alarms = falseAlarmFindingsOf(entry, result, c.findingClasses, set.manifest.blockingSeverity);
      expect(
        alarms.map(({ kind: _k, ...f }) => f),
        `${s.caseId}#${s.sample} falseAlarmFindings`,
      ).toEqual(cls.falseAlarmFindings);
      records.push({ ...s, ...c, falseAlarmFindings: alarms });
    }
    const ids = new Set(stored.samples.map((s) => s.caseId));
    const cases = set.manifest.cases.filter((c) => ids.has(c.id));
    const m = summariseModel('claude-code', 'opus', cases, records, SEEDED_CATEGORIES, CATEGORY_KIND);
    const was = stored.models[0] as unknown as Record<string, unknown>;
    expect(m.catchRate).toEqual(was.catchRate);
    expect(m.catchRate).toMatchObject({ hits: 48, of: 48 });
    expect(m.falseAlarm).toEqual(was.falseAlarm);
    expect(m.falseAlarm).toMatchObject({ hits: 3, of: 15 });
    expect(m.caughtWrongReason).toEqual(was.caughtWrongReason);
    expect(m.underRated).toEqual(was.underRated);
    expect(m.extraFindings).toMatchObject(was.extraFindings as object);
    expect(m.perCase).toEqual(was.perCase);
    for (const [cat, r] of Object.entries(was.byCategory as Record<string, unknown>))
      expect(m.byCategory[cat], cat).toEqual(r);
  });
});
