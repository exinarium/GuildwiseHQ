import { applyFindingsCap, type ReviewAssessment } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { buildReviewPost } from '../src/commands/pr-review-runs.ts';
import { normalisePrUrl, pickWorkItemCard, refTokens, workItemFromCard } from '../src/review/work-item.ts';

const spec = {
  projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
  projectRepoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d4',
  remoteUrlNormalized: 'github.com/acme/toy',
  prNumber: 7,
  baseRef: 'main',
};
const run = {
  runId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  summary: 'Adds GBP.',
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
};
const assessment: ReviewAssessment = {
  goal: 'criteria',
  workItem: 'card',
  criteria: [{ id: 'C1', text: 'GBP is supported', status: 'not_met', evidence: 'no £' }],
  files: [{ path: 'docs/old.md', role: 'unrelated', reason: 'drive-by rewrite' }],
  leaner: { note: 'Drop the docs rewrite.', linesSaved: 40 },
  tests: [{ behaviour: 'GBP formatting', covered: false, evidence: '' }],
};

describe('the posted review with kinds (AC6, AC7)', () => {
  it('many high scope/bloat findings do not crowd out defects: every defect up to the defect cap is posted', () => {
    const findings = [
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: 'scope' as const,
        severity: 'high' as const,
        title: `s${i}`,
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: 'bloat' as const,
        severity: 'high' as const,
        title: `b${i}`,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        kind: 'defect' as const,
        severity: 'low' as const,
        title: `d${i}`,
      })),
    ].map((f, i) => ({ ...f, path: `src/f${i}.ts`, line: null, body: 'b', anchored: false }));
    const { ordered } = applyFindingsCap(findings, 300);
    const stored = ordered.map((f, i) => ({
      ...f,
      findingId: `019e3f6a-7b1c-7a2d-8c3e-01234567${String(i).padStart(4, '0')}`,
    }));
    const post = buildReviewPost({ ...run, assessment }, spec, stored);
    const titles = post.findings.map((x) => x.finding.title);
    expect(titles.filter((t) => t.startsWith('[defect · low]'))).toEqual([
      '[defect · low] d0',
      '[defect · low] d1',
      '[defect · low] d2',
    ]);
    expect(titles.filter((t) => t.startsWith('[scope'))).toHaveLength(2);
    expect(titles.filter((t) => t.startsWith('[bloat'))).toHaveLength(2);
  });

  it('the body carries the sections, the marker stays last; no assessment keeps the old body', () => {
    const post = buildReviewPost({ ...run, assessment }, spec, []);
    expect(post.summary.startsWith('Adds GBP.\n\n### Does it do what was asked?')).toBe(true);
    expect(post.summary).toContain('- Not met: C1 GBP is supported (no £)');
    expect(post.summary).toContain('- Unrelated: `docs/old.md` (drive-by rewrite)');
    expect(post.summary).toContain('(about 40 lines could go)');
    expect(post.summary).toContain('- GBP formatting');
    expect(post.summary.endsWith(`<!-- review-run:${run.runId} -->`)).toBe(true);
    // the post payload has no event field: the poster always sends COMMENT
    expect(Object.keys(post)).not.toContain('event');

    const old = buildReviewPost(run, spec, []);
    expect(old.summary).toBe(`Adds GBP.\n\n<!-- review-run:${run.runId} -->`);
  });
});

describe('the linked card of a pull request', () => {
  const card = (
    over: Partial<{ id: string; ref: string; title: string; fields: unknown; prUrl: string | null }>,
  ) => ({
    id: 'c1',
    ref: 'GWP-12',
    title: 'Support GBP',
    fields: {},
    prUrl: null,
    ...over,
  });
  const pr = { url: 'https://GitHub.com/acme/toy/pull/7/', title: 'Add GBP', headBranch: 'feature/gbp' };

  it('matches the card whose finalize result names the pull request url first', () => {
    const cards = [
      card({ id: 'a', prUrl: 'https://github.com/acme/toy/pull/7' }),
      card({ id: 'b', ref: 'X-1' }),
    ];
    expect(pickWorkItemCard(cards, { ...pr, title: 'X-1' }).card?.id).toBe('a');
    expect(normalisePrUrl('HTTPS://GitHub.COM/acme/Toy/pull/7/')).toBe('https://github.com/acme/Toy/pull/7');
  });

  it('else a card ref or ticket key in the title or head branch; ambiguous is none', () => {
    const cards = [
      card({ id: 'a', ref: 'GWP-12' }),
      card({ id: 'b', ref: 'GWP-13', fields: { externalRef: 'DCPL-4276' } }),
    ];
    expect(pickWorkItemCard(cards, { ...pr, headBranch: 'gwp-12-gbp' }).card?.id).toBe('a');
    expect(pickWorkItemCard(cards, { ...pr, headBranch: 'pr/DCPL-4276' }).card?.id).toBe('b');
    expect(pickWorkItemCard(cards, { ...pr, title: 'GWP-12 and GWP-13' })).toEqual({
      card: null,
      ambiguous: true,
    });
    expect(pickWorkItemCard(cards, pr)).toEqual({ card: null, ambiguous: false });
    expect(refTokens('fix abc-1', 'x/ABC-1-y')).toEqual(['ABC-1']);
  });

  it('builds the work item from the card fields, never with the card ref', () => {
    const w = workItemFromCard({
      title: 'Support GBP',
      fields: {
        context: 'Shops sell in the UK.',
        requirements: 'Add GBP.',
        acceptanceCriteria: ['GBP is supported', '  ', '£ is shown '],
      },
    });
    expect(w).toEqual({
      source: 'card',
      title: 'Support GBP',
      description: 'Context:\nShops sell in the UK.\n\nRequirements:\nAdd GBP.',
      criteria: ['GBP is supported', '£ is shown'],
    });
    const many = workItemFromCard({
      title: 't',
      fields: { acceptanceCriteria: Array.from({ length: 32 }, (_, i) => `c${i} ${'x'.repeat(600)}`) },
    });
    expect(many.criteria).toHaveLength(30);
    expect(many.criteriaTotal).toBe(32);
    expect(many.criteria[0]).toHaveLength(500);
    const legacy = workItemFromCard({
      title: 't',
      fields: { acceptanceCriteria: '- [ ] GBP is supported\n- [x] £ is shown' },
    });
    expect(legacy.criteria).toEqual(['GBP is supported', '£ is shown']);
    const long = workItemFromCard({ title: 't', fields: { context: 'x'.repeat(7000) } });
    expect(long.truncated).toBe(true);
    expect(long.description).toHaveLength(6000);
  });
});
