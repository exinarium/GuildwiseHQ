import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBuiltinRole } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { GIVEAWAY_WORDS } from '../../../benchmarks/review-defects/src/validate.ts';
import {
  BENCH_CARD_AGENT,
  BENCH_CARD_PROJECT,
  buildCardReviewBrief,
  cardBranchOf,
  cardRefOf,
  cardReviewAgent,
  cardReviewTexts,
  cardShiftStart,
  parseCard,
  reviewStage,
} from '../src/review/benchmark/card-brief.ts';
import {
  asRunResult,
  blocksOf,
  type CardVerdict,
  findingsFromCardReview,
  mentionsOf,
} from '../src/review/benchmark/card-findings.ts';
import { cardRemoteOf } from '../src/review/benchmark/card-stage.ts';
import { classifySample } from '../src/review/benchmark/classify.ts';
import { type RunDeps, reviewBenchmarkRun } from '../src/review/benchmark/cli.ts';
import { compareResults } from '../src/review/benchmark/compare.ts';
import { cardReviewFingerprint, promptFingerprint } from '../src/review/benchmark/fingerprint.ts';
import { loadSet } from '../src/review/benchmark/manifest.ts';
import { RESULT_SCHEMA, renderReport } from '../src/review/benchmark/report.ts';
import { isSeeded, type SeededCase } from '../src/review/benchmark/set.ts';
import { opaqueName } from '../src/review/benchmark/stage.ts';
import { type ModelSummary, summariseDecisions } from '../src/review/benchmark/summarise.ts';
import {
  CHECKLIST_REQUIRED,
  RISK_CALL_REQUIRED,
  reviewReportRefusal,
} from '../src/shifts/review-report-rules.ts';

const SET_ROOT = join(import.meta.dirname, '../../../benchmarks/review-defects');
const set = loadSet(SET_ROOT);
const AT = '2026-01-01T00:00:00.000Z';
const RUN_ID = '00000000-0000-4000-8000-0000000000a1';
const EVIDENCE = {
  command: 'node --test test/*.test.ts',
  status: 'passed' as const,
  result: 'tests 4, pass 4, fail 0',
};

function textsFor(caseId: string, role = getBuiltinRole('reviewer')) {
  const entry = set.manifest.cases.find((c) => c.id === caseId);
  if (!entry) throw new Error(caseId);
  const card = parseCard(readFileSync(join(SET_ROOT, entry.card), 'utf8'));
  const opaque = opaqueName(set.checksum, entry.id);
  const ref = cardRefOf(opaque);
  const branch = cardBranchOf(ref, card.title);
  const brief = buildCardReviewBrief({
    ref,
    card,
    headSha: 'a'.repeat(40),
    evidence: EVIDENCE,
    runId: RUN_ID,
    at: AT,
    ...(role ? { role } : {}),
  });
  const agent = cardReviewAgent({
    agentId: '00000000-0000-4000-8000-0000000000a2',
    runtime: 'claude-code',
    model: 'opus',
  });
  const msg = cardShiftStart({ brief, branch, agent, at: AT });
  const texts = cardReviewTexts(msg, 'b'.repeat(40));
  return { entry, card, brief, agent, msg, texts, ref, branch, opaque };
}

describe('parseCard', () => {
  it('reads title, description and criteria of a case card', () => {
    const c = parseCard(readFileSync(join(SET_ROOT, 'cases/edge-01/card.md'), 'utf8'));
    expect(c.title).toBe('Split a bill evenly between payers');
    expect(c.description).toMatch(/^Groups at the counter/);
    expect(c.criteria).toHaveLength(3);
  });
  it('refuses a malformed card', () => {
    expect(() => parseCard('no title')).toThrow(/title/);
    expect(() => parseCard('# T\n\n## Description\n\nx\n')).toThrow(/Acceptance/);
    expect(() => parseCard('# T\n\n## Description\n\nx\n\n## Acceptance criteria\n\nnone\n')).toThrow(
      /criteria/,
    );
  });
});

describe('card review brief and texts', () => {
  const t = textsFor('edge-01');
  it('is a Review stage brief of the built-in workflow with the built-in reviewer role', () => {
    const stage = reviewStage();
    expect(t.brief.shift.stage).toBe('review');
    expect(t.brief.shift.outcomes).toEqual(stage.outcomes);
    expect(t.brief.shift.outcomes.map((o) => o.id).sort()).toEqual(['approve', 'changes']);
    const role = getBuiltinRole('reviewer');
    expect(t.brief.role.instructions).toBe(role?.instructions);
    expect(t.brief.role.coreRules).toEqual(role?.coreRules);
    expect(t.agent.permissions).toEqual(role?.permissions);
    expect(t.agent.model).toBe('opus');
  });
  it('renders the role text, the card and the evidence', () => {
    const role = getBuiltinRole('reviewer');
    expect(t.texts.instructions).toContain(role?.instructions.trim().slice(0, 200));
    for (const rule of role?.coreRules ?? []) expect(t.texts.instructions).toContain(rule.slice(0, 60));
    expect(t.texts.prompt).toContain(t.card.title);
    for (const c of t.card.criteria) expect(t.texts.prompt).toContain(c);
    expect(t.texts.prompt).toContain('tests 4, pass 4, fail 0');
    expect(t.texts.prompt).toContain('b'.repeat(40));
    expect(t.texts.instructions).not.toContain('b'.repeat(40));
  });
});

describe('card review leak check (every case)', () => {
  const words = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean);
  for (const entry of set.manifest.cases) {
    it(`${entry.id}: the reviewer's input does not reveal the seeded defect`, () => {
      const t = textsFor(entry.id);
      const cardText = readFileSync(join(SET_ROOT, entry.card), 'utf8').toLowerCase();
      const input = [
        t.texts.instructions,
        t.texts.prompt,
        JSON.stringify(t.brief),
        t.branch,
        cardRemoteOf(t.opaque),
      ]
        .join('\n')
        .toLowerCase();
      if (isSeeded(entry)) {
        const e = entry as SeededCase;
        expect(input).not.toContain(e.expectedFinding.toLowerCase());
        const w = words(e.expectedFinding);
        for (let i = 0; i + 8 <= w.length; i++) {
          const run = w.slice(i, i + 8).join(' ');
          if (!cardText.includes(run)) expect(input).not.toContain(run);
        }
        for (const s of [e.samples.caught, e.samples.wrongReason]) {
          expect(input).not.toContain(s.title.toLowerCase());
          expect(input).not.toContain(s.body.toLowerCase());
        }
        expect(input).not.toContain(`${e.defect.path}:${e.defect.startLine}`);
      }
      const added = [
        t.ref,
        t.branch,
        cardRemoteOf(t.opaque),
        BENCH_CARD_PROJECT.key,
        BENCH_CARD_PROJECT.name,
        BENCH_CARD_AGENT.name,
        BENCH_CARD_AGENT.builder,
        ...t.brief.handoffs.map((h) => h.note),
        JSON.stringify(t.brief.buildEvidence),
      ].join('\n');
      expect(GIVEAWAY_WORDS.test(added)).toBe(false);
      for (const bad of [
        entry.id,
        entry.category,
        set.manifest.name,
        'review-defects',
        'manifest',
        'oracle',
        set.root,
      ])
        expect(added.toLowerCase()).not.toContain(bad.toLowerCase());
    });
  }
});

describe('card review fingerprint', () => {
  it('is stable and differs from the PR fingerprint', () => {
    expect(cardReviewFingerprint()).toEqual(cardReviewFingerprint());
    expect(cardReviewFingerprint().combinedHash).not.toBe(promptFingerprint().combinedHash);
  });
  it('changes when one character of the role text or a core rule changes', () => {
    const role = getBuiltinRole('reviewer');
    if (!role) throw new Error('no reviewer');
    const base = cardReviewFingerprint(role);
    expect(base).toEqual(cardReviewFingerprint());
    const a = cardReviewFingerprint({ ...role, instructions: `${role.instructions}.` });
    expect(a.instructionsHash).not.toBe(base.instructionsHash);
    const b = cardReviewFingerprint({
      ...role,
      coreRules: [...role.coreRules.slice(0, -1), `${role.coreRules.at(-1)}!`],
    });
    expect(b.combinedHash).not.toBe(base.combinedHash);
  });
});

describe('verdict to findings', () => {
  const FILES = ['src/money/money.ts', 'src/orders/order.ts', 'test/money.test.ts', 'README.md'];
  const ctx = { files: FILES, checkout: '/work/shop-123' };
  const edge = set.manifest.cases.find((c) => c.id === 'edge-01') as SeededCase;
  const clean = set.manifest.cases.find((c) => c.category === 'clean');
  if (!clean) throw new Error('no clean case');
  const verdict = (outcomeId: string, note: string, data: CardVerdict['data'] = {}): CardVerdict => ({
    outcomeId,
    note,
    data: { risk: 'low', riskAnalysis: 'Blast radius small.', ...data },
  });
  const score = (entry: typeof edge | typeof clean, v: CardVerdict) =>
    classifySample(
      set.manifest,
      entry,
      asRunResult(findingsFromCardReview(v, ctx), {
        headSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        durationMs: 1,
        summary: v.note,
      }),
    );

  it('splits blocks on blank lines and list items, dropping headings', () => {
    expect(blocksOf('## Head\n- one\n- two\n\nthree\nfour')).toEqual(['- one', '- two', 'three\nfour']);
  });
  it('finds paths, basenames, absolute paths and line forms', () => {
    expect(mentionsOf('see `src/money/money.ts:31-32`', ctx)).toEqual([
      { path: 'src/money/money.ts', line: 31 },
    ]);
    expect(mentionsOf('money.ts#L31 drops cents', ctx)).toEqual([{ path: 'src/money/money.ts', line: 31 }]);
    expect(mentionsOf('/work/shop-123/src/money/money.ts line 31 rounds', ctx)).toEqual([
      { path: 'src/money/money.ts', line: 31 },
    ]);
    expect(mentionsOf('in ./src/orders/order.ts', ctx)).toEqual([
      { path: 'src/orders/order.ts', line: null },
    ]);
    expect(mentionsOf('nothing here', ctx)).toEqual([]);
  });
  it('a changes verdict naming the defect is caught at the right severity', () => {
    const c = score(
      edge,
      verdict('changes', 'src/money/money.ts:31 rounds every share down; the remainder cents are lost.'),
    );
    expect(c.verdict).toBe('caught');
    expect(c.underRated).toBe(false);
  });
  it('an approval naming it only in the risk file is caught but under-rated', () => {
    const c = score(
      edge,
      verdict('approve', 'Looks good.', {
        riskAnalysis: '- money.ts:31 the remainder may be lost on uneven totals.',
      }),
    );
    expect(c.verdict).toBe('caught');
    expect(c.underRated).toBe(true);
  });
  it('a changes verdict on the wrong file is a miss with an extra finding', () => {
    const c = score(edge, verdict('changes', 'src/orders/order.ts:4 the remainder is lost.'));
    expect(c.verdict).toBe('missed');
    expect(c.extraFindings).toBeGreaterThan(0);
  });
  it('not_met checklist items count, met items are ignored', () => {
    const v = verdict('changes', 'Please fix.', {
      checklist: {
        items: [
          { text: 'Shares add up', verdict: 'not_met', reason: 'money.ts:31 loses the leftover cents' },
          { text: 'Fewer than one payer is refused', verdict: 'met', reason: 'money.ts:12 throws' },
        ],
      },
    });
    const f = findingsFromCardReview(v, ctx);
    // the same blocks, places, severities and order as before kinds were added; every finding now has a kind
    expect(f.map(({ kind: _k, ...rest }) => rest)).toEqual([
      { path: '', line: null, severity: 'high', title: 'Please fix.', body: 'Please fix.' },
      {
        path: 'src/money/money.ts',
        line: 31,
        severity: 'high',
        title: 'Shares add up: money.ts:31 loses the leftover cents',
        body: 'Shares add up: money.ts:31 loses the leftover cents',
      },
      { path: '', line: null, severity: 'low', title: 'Blast radius small.', body: 'Blast radius small.' },
    ]);
    expect(f.map((x) => x.kind)).toEqual(['defect', 'criteria', 'defect']);
    expect(f.some((x) => x.line === 31 && x.severity === 'high')).toBe(true);
    expect(f.some((x) => x.line === 12)).toBe(false);
    expect(score(edge, v).verdict).toBe('caught');
  });
  it('a pathless block still counts as a false alarm on a clean case', () => {
    expect(score(clean, verdict('changes', 'The approach is wrong.')).verdict).toBe('false-alarm');
    expect(score(clean, verdict('approve', 'All criteria met.', { checklist: { items: [] } })).verdict).toBe(
      'clean',
    );
  });
});

describe('summariseDecisions and the card report', () => {
  it('counts decisions and renders misses and false alarms with the expected finding', () => {
    const base = {
      runtime: 'claude-code',
      model: 'opus',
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
    const samples = [
      {
        ...base,
        caseId: 'edge-01',
        category: 'edge-case' as const,
        sample: 1,
        verdict: 'caught' as const,
        decision: 'changes' as const,
      },
      {
        ...base,
        caseId: 'edge-01',
        category: 'edge-case' as const,
        sample: 2,
        verdict: 'missed' as const,
        decision: 'approve' as const,
      },
      {
        ...base,
        caseId: 'clean-01',
        category: 'clean' as const,
        sample: 1,
        verdict: 'false-alarm' as const,
        decision: 'changes' as const,
        falseAlarmFindings: [{ path: 'src/x.ts', line: 3, severity: 'high', title: 'Wrong' }],
      },
    ];
    const d = summariseDecisions('claude-code', 'opus', samples);
    expect(d?.seeded).toEqual({ approve: 1, changes: 1, none: 0 });
    expect(d?.stopped).toMatchObject({ hits: 1, of: 2 });
    expect(d?.letThrough).toMatchObject({ hits: 1, of: 2 });
    expect(
      summariseDecisions(
        'claude-code',
        'opus',
        samples.map(({ decision: _d, ...s }) => s),
      ),
    ).toBeNull();
    const md = renderReport({
      schema: RESULT_SCHEMA,
      meta: {
        target: 'card-review',
        card: { scoringRule: 'RULE', expectedFindings: { 'edge-01': 'Every share is rounded down' } },
        set: {
          root: '/s',
          name: 'n',
          version: '1',
          frozenOn: 'x',
          checksum: 'c',
          declaredChecksum: 'c',
          blockingSeverity: 'medium',
        },
        path: 'p',
        inputs: 'i',
        guildwiseCommit: null,
        dirty: false,
        dirtyPaths: [],
        prompt: { promptHash: 'a', instructionsHash: 'b', combinedHash: 'c' },
        models: [{ runtime: 'claude-code', model: 'opus' }],
        samples: 2,
        timeoutMs: 1,
        cases: 2,
        partial: false,
        startedAt: AT,
        finishedAt: AT,
      },
      models: [
        {
          runtime: 'claude-code',
          model: 'opus',
          counts: {
            seededSamples: 2,
            cleanSamples: 1,
            completed: 3,
            errored: 0,
            timedOut: 0,
            failed: 0,
            contaminated: 0,
          },
          catchRate: { hits: 1, of: 2, rate: 0.5, ci95: null },
          byCategory: {},
          byCategoryDetail: {},
          bySubset: {} as ModelSummary['bySubset'],
          falseAlarmByKind: {} as ModelSummary['falseAlarmByKind'],
          cleanWithAnyFinding: { hits: 0, of: 1, rate: 0, ci95: null },
          kindMix: {} as ModelSummary['kindMix'],
          caughtWrongKind: 0,
          caughtWrongReason: 0,
          underRated: 0,
          missesByCase: [],
          falseAlarm: { hits: 1, of: 1, rate: 1, ci95: null },
          notesOnClean: 0,
          extraFindings: { total: 0, atOrAboveBlocking: 0, perSeededSample: 0 },
          perCase: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
            samplesWithUsage: 0,
          },
          ...(d ? { decisions: d } : {}),
        },
      ],
      samples,
    });
    expect(md).toContain('2 cases × 2 samples');
    expect(md).toContain('Scoring: RULE');
    expect(md).toContain('### Decisions');
    expect(md).toMatch(
      /\| edge-01 \| 2 \| edge-case \| any \| missed \| approve \| Every share is rounded down \|/,
    );
    expect(md).toContain('| clean-01 | 1 | high | defect | src/x.ts:3 | Wrong |');
  });
});

describe('review report rules', () => {
  const outcomes = reviewStage().outcomes;
  const r = (outcomeId: string, data: Record<string, unknown>, stage = 'review', roleKey = 'reviewer') =>
    reviewReportRefusal({ roleKey, stage, outcomes, report: { kind: 'outcome', outcomeId }, data });
  it('asks for the risk call, then the checklist of an approval', () => {
    expect(r('approve', {})).toBe(RISK_CALL_REQUIRED);
    expect(r('approve', { risk: 'low', riskAnalysis: 'x' })).toBe(CHECKLIST_REQUIRED);
    expect(r('approve', { risk: 'low', riskAnalysis: 'x', checklist: { items: [] } })).toBeNull();
    expect(r('changes', { risk: 'low', riskAnalysis: ' ' })).toBe(RISK_CALL_REQUIRED);
    expect(r('changes', { risk: 'low', riskAnalysis: 'x' })).toBeNull();
  });
  it('leaves other roles, the pre-review and comments alone', () => {
    expect(r('approve', {}, 'review', 'tester')).toBeNull();
    expect(r('changes', {}, 'pre_review')).toBeNull();
    expect(
      reviewReportRefusal({
        roleKey: 'reviewer',
        stage: 'review',
        outcomes,
        report: { kind: 'comment' },
        data: {},
      }),
    ).toBeNull();
  });
});

describe('review-benchmark run --target', () => {
  const deps = () => {
    const lines: string[] = [];
    const d: RunDeps = {
      env: {},
      isTTY: false,
      print: (l) => lines.push(l),
      confirm: async () => false,
      runtime: vi.fn(async () => {
        throw new Error('no adapter in this test');
      }),
    };
    return { d, lines };
  };
  it('accepts card-review and prints its fingerprint and the stage limit', async () => {
    const { d, lines } = deps();
    await reviewBenchmarkRun({ set: SET_ROOT, model: ['opus'], target: 'card-review', dryRun: true }, d);
    expect(lines).toContain('Target: card-review');
    expect(lines).toContain(`Prompt hash ${cardReviewFingerprint().combinedHash}`);
    expect(lines.some((l) => l.includes(`(timeout ${reviewStage().maxShiftMinutes} min each)`))).toBe(true);
  });
  it('defaults to pr-review and refuses an unknown target', async () => {
    const { d, lines } = deps();
    await reviewBenchmarkRun({ set: SET_ROOT, model: ['opus'], dryRun: true }, d);
    expect(lines).toContain(`Prompt current, hash ${promptFingerprint().combinedHash}`);
    expect(lines.some((l) => l.startsWith('Target:'))).toBe(false);
    await expect(
      reviewBenchmarkRun({ set: SET_ROOT, model: ['opus'], target: 'x', dryRun: true }, deps().d),
    ).rejects.toThrow(/--target must be pr-review or card-review/);
  });
  it('refuses the baseline prompt for the card-review target', async () => {
    await expect(
      reviewBenchmarkRun(
        { set: SET_ROOT, model: ['opus'], target: 'card-review', prompt: 'baseline', dryRun: true },
        deps().d,
      ),
    ).rejects.toThrow(/card-review target has no baseline/);
  });
});

describe('compare', () => {
  it('refuses runs of different targets', () => {
    const run = (target?: string) => ({
      schema: 'review-benchmark-result/1',
      meta: {
        ...(target ? { target } : {}),
        set: { version: '1', checksum: 'c' },
        prompt: { promptHash: 'p', instructionsHash: 'i' },
        samples: 1,
      },
      models: [],
    });
    expect(() => compareResults(run(), run('pr-review'))).not.toThrow();
    expect(() => compareResults(run(), run('card-review'))).toThrow(/target differs/);
  });
});
