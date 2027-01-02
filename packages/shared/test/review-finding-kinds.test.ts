import { describe, expect, it } from 'vitest';
import {
  criteriaFromItems,
  findingLabel,
  parseCriteriaFromMarkdown,
  parseCriteriaList,
  type ReviewAssessment,
  renderReviewBody,
} from '../src/review/assessment.ts';
import { applyFindingsCap, type FindingKind, kindCap, normaliseKind } from '../src/review/findings.ts';
import { groupKind, type MergeInput, mergeFindings } from '../src/review/merge.ts';
import { ReviewerOutputSchema } from '../src/review/pr-review.ts';

type Sev = 'high' | 'medium' | 'low';
const f = (title: string, severity: Sev, kind?: FindingKind) => ({
  title,
  severity,
  ...(kind ? { kind } : {}),
});

describe('kinds', () => {
  it('normaliseKind keeps known kinds and makes anything else a defect', () => {
    expect(normaliseKind('scope')).toBe('scope');
    expect(normaliseKind(' Bloat ')).toBe('bloat');
    expect(normaliseKind('tests')).toBe('test');
    expect(normaliseKind('style')).toBe('defect');
    expect(normaliseKind(undefined)).toBe('defect');
  });

  it('kindCap: defects keep findingsCap, other kinds at most 2', () => {
    expect(kindCap('defect', 300)).toBe(3);
    expect(kindCap('scope', 300)).toBe(2);
    expect(kindCap('scope', 50)).toBe(1);
    expect(kindCap('defect', null)).toBe(5);
    expect(kindCap('test', null)).toBe(2);
  });

  it('old reviewer output without a kind still parses (the cap and the projections read it as defect)', () => {
    const out = ReviewerOutputSchema.parse({
      summary: 's',
      findings: [{ path: 'a.ts', line: 1, severity: 'high', title: 't', body: 'b' }],
    });
    expect(out.findings[0]?.kind ?? 'defect').toBe('defect');
    expect(applyFindingsCap(out.findings, 10).ordered[0]?.disposition).toBe('posted');
  });
});

describe('applyFindingsCap per kind', () => {
  it('many high scope findings do not crowd out low defects', () => {
    const list = [
      ...Array.from({ length: 10 }, (_, i) => f(`scope ${i}`, 'high', 'scope')),
      f('d1', 'low', 'defect'),
      f('d2', 'low'),
      f('d3', 'low', 'defect'),
    ];
    const { cap, ordered, heldBackCount } = applyFindingsCap(list, 300);
    expect(cap).toBe(3);
    const posted = ordered.filter((o) => o.disposition === 'posted').map((o) => o.title);
    expect(posted).toEqual(['scope 0', 'scope 1', 'd1', 'd2', 'd3']);
    expect(heldBackCount).toBe(8);
    // the rank stays the global position
    expect(ordered.map((o) => o.rank)).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
  });

  it('defects beyond the defect cap are held back', () => {
    const list = Array.from({ length: 4 }, (_, i) => f(`d${i}`, 'medium'));
    const { ordered } = applyFindingsCap(list, 100);
    expect(ordered.filter((o) => o.disposition === 'posted')).toHaveLength(1);
  });
});

describe('merge kinds', () => {
  const row = (id: string, reviewer: 'first' | 'second', kind?: FindingKind): MergeInput => ({
    id,
    reviewer,
    idx: 0,
    path: 'a.ts',
    line: 10,
    severity: 'medium',
    anchored: true,
    title: 'null check missing here',
    body: 'b',
    ...(kind ? { kind } : {}),
  });

  it('a scope and a defect on the same line merge as a defect', () => {
    const merged = mergeFindings([[row('a', 'first', 'scope')], [row('b', 'second', 'defect')]]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.kind).toBe('defect');
  });

  it('groupKind: missing kind is defect', () => {
    expect(groupKind([{ kind: 'bloat' }, {}])).toBe('defect');
    expect(groupKind([{ kind: 'bloat' }, { kind: 'test' }])).toBe('test');
  });
});

describe('criteria parsing', () => {
  it('parseCriteriaList strips checkboxes and markers', () => {
    expect(parseCriteriaList('- [ ] one\n- [x] two\n* three\n1. four').items).toEqual([
      'one',
      'two',
      'three',
      'four',
    ]);
    expect(parseCriteriaList('first\n\nsecond').items).toEqual(['first', 'second']);
  });

  it('parseCriteriaList keeps 30 and cuts long items', () => {
    const r = parseCriteriaList(
      Array.from({ length: 40 }, (_, i) => `- c${i} ${'x'.repeat(600)}`).join('\n'),
    );
    expect(r.items).toHaveLength(30);
    expect(r.total).toBe(40);
    expect(r.items[0]?.length).toBe(500);
    expect(r.items[0]?.endsWith('…')).toBe(true);
  });

  it('criteriaFromItems takes one criterion per list item', () => {
    expect(criteriaFromItems(['  GBP is supported ', '', '   ', '- [ ] £ is\n  shown', 7, 'three'])).toEqual({
      items: ['GBP is supported', '£ is shown', 'three'],
      total: 3,
    });
    const r = criteriaFromItems(Array.from({ length: 35 }, (_, i) => `c${i} ${'x'.repeat(600)}`));
    expect(r.items).toHaveLength(30);
    expect(r.total).toBe(35);
    expect(r.items[0]?.length).toBe(500);
  });

  it('parseCriteriaFromMarkdown reads only the acceptance criteria section', () => {
    const body =
      '## Why\n- not this\n\n## Acceptance criteria\n- [ ] A\n- [ ] B\n\n## Notes\n- not this either';
    expect(parseCriteriaFromMarkdown(body).items).toEqual(['A', 'B']);
    expect(parseCriteriaFromMarkdown('**Definition of done**\n- C').items).toEqual(['C']);
    expect(parseCriteriaFromMarkdown('- no heading').items).toEqual([]);
  });
});

describe('renderReviewBody', () => {
  const assessment: ReviewAssessment = {
    goal: 'criteria',
    workItem: 'card',
    criteria: [
      { id: 'C1', text: 'GBP is supported', status: 'met', evidence: 'src/currency.ts:12' },
      { id: 'C2', text: 'GBP uses £', status: 'not_met', evidence: 'formatPrice prints GBP' },
      { id: 'C3', text: 'docs', status: 'unclear', evidence: 'not assessed by the reviewer' },
    ],
    files: [
      { path: 'src/currency.ts', role: 'needed', reason: '' },
      { path: 'docs/old.md', role: 'unrelated', reason: 'rewrites a guide' },
      { path: 'test/c.test.ts', role: 'supporting', reason: 'tests' },
      { path: 'x.ts', role: 'unclassified', reason: '' },
    ],
    leaner: { note: 'Drop the docs rewrite.', linesSaved: 40 },
    tests: [
      { behaviour: 'GBP formatting', covered: false, evidence: 'no test' },
      { behaviour: 'GBP parsing', covered: true, evidence: 'test/c.test.ts:3' },
    ],
  };

  it('renders the criteria, scope, leaner and tests sections', () => {
    const body = renderReviewBody({ summary: 'Adds GBP.', assessment });
    expect(body.startsWith('Adds GBP.\n\n### Does it do what was asked?')).toBe(true);
    expect(body).toContain("Measured against: the linked card's acceptance criteria.");
    expect(body).toContain('- Met: C1 GBP is supported (src/currency.ts:12)');
    expect(body).toContain('- Not met: C2 GBP uses £ (formatPrice prints GBP)');
    expect(body).toContain('- Unclear: C3 docs');
    expect(body).toContain('1 file needed, 1 supporting, 1 unrelated (1 not classified).');
    expect(body).toContain('- Unrelated: `docs/old.md` (rewrites a guide)');
    expect(body).toContain('### Leaner version\nDrop the docs rewrite. (about 40 lines could go)');
    expect(body).toContain('- GBP formatting (no test)');
    expect(body).not.toContain('GBP parsing');
  });

  it('says so when there are no criteria', () => {
    const body = renderReviewBody({
      summary: 's',
      assessment: { ...assessment, goal: 'description', workItem: null, criteria: [] },
    });
    expect(body).toContain(
      'No acceptance criteria were given; the review used the pull request description as the goal.',
    );
  });

  it('is exactly the summary without an assessment', () => {
    expect(renderReviewBody({ summary: ' s ' })).toBe('s');
  });

  it('labels findings by kind and severity', () => {
    expect(findingLabel({ kind: 'scope', severity: 'low', title: 't' })).toBe('[scope · low] t');
    expect(findingLabel({ severity: 'high', title: 't' })).toBe('[defect · high] t');
  });
});
