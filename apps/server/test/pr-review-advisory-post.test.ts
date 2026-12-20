import {
  PrReviewPostPayloadSchema,
  prReviewMarker,
  type ReviewAssessment,
  reviewFindingMarker,
  reviewHeadMarker,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  type AdvisoryFinding,
  buildAdvisoryPost,
  buildCommitRangePost,
  repeatsOfEarlier,
} from '../src/review/advisory-post.ts';
import { manualReviewAction } from '../src/review/manual-action.ts';

const HEAD = 'a'.repeat(40);
const SINCE = 'c'.repeat(40);
const ROUND = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const ID = (n: number) => `019e3f6a-7b1c-7a2d-8c3e-0123456789f${n}`;
const spec = {
  projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
  projectRepoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d4',
  remoteUrlNormalized: 'github.com/acme/toy',
  prNumber: 9,
  baseRef: 'main',
};
const f = (n: number, over: Partial<AdvisoryFinding> = {}): AdvisoryFinding => ({
  findingId: ID(n),
  path: `src/f${n}.ts`,
  line: n,
  anchored: true,
  severity: 'medium',
  title: `Finding ${n}`,
  body: `Body ${n}`,
  kind: 'defect',
  secondOpinion: false,
  secondOpinionReason: null,
  disposition: 'posted',
  ...over,
});
const round = { roundId: ROUND, summary: 'Adds an export.', headSha: HEAD, baseSha: 'b'.repeat(40) };

describe('the advisory post of a round', () => {
  it('posts only posted findings, with the summary, head marker and per-finding markers', () => {
    const p = buildAdvisoryPost(round, spec, [
      f(1, { secondOpinion: true, secondOpinionReason: 'Touches sign-in or access control.' }),
      f(2, { disposition: 'held_back' }),
      f(3, { kind: 'test', anchored: false }),
    ]);
    expect(PrReviewPostPayloadSchema.safeParse(p).success).toBe(true);
    expect(p.findings.map((x) => x.findingId)).toEqual([ID(1), ID(3)]);
    expect(p.headMarker).toBe(reviewHeadMarker(HEAD));
    expect(p.summary.startsWith('**What this change does:** Adds an export.')).toBe(true);
    expect(p.summary).toContain('Touches sign-in or access control.');
    expect(p.summary.endsWith(`${prReviewMarker(ROUND)}\n${reviewHeadMarker(HEAD)}`)).toBe(true);
    expect(p.summary).not.toContain('Finding 2');
    expect(p.findings[0]?.finding).toMatchObject({ line: 1, title: '[medium · defect] Finding 1' });
    expect(p.findings[0]?.finding.body).toContain(
      '_Worth a second look: Touches sign-in or access control._',
    );
    expect(p.findings[0]?.finding.body).toContain(reviewFindingMarker(ID(1)));
    expect(p.findings[1]?.finding.line).toBeUndefined();
    expect(p.findings[1]?.finding.body).toMatch(/^Line 3, outside the changed lines\./);
  });

  it('a follow-up lists the closed findings and marks only the inline ones fixed', () => {
    const p = buildAdvisoryPost(round, spec, [], {
      sinceSha: SINCE,
      rewritten: false,
      stillOpen: 1,
      closed: [
        { findingId: ID(5), path: 'a.ts', line: 2, title: 'Null deref', commentId: 77, note: 'Guarded.' },
        {
          findingId: ID(6),
          path: 'b.ts',
          line: null,
          title: 'Missing test',
          commentId: null,
          note: 'Added.',
        },
      ],
    });
    expect(p.summary).toContain('2 earlier findings closed, 1 still open.');
    expect(p.summary).toContain('~~Missing test~~');
    expect(p.fixed).toEqual([{ findingId: ID(5), commentId: 77, sha: HEAD, note: 'Guarded.' }]);
  });

  it('posts the intent assessment after the counts and before the kind groups, the markers last', () => {
    const assessment: ReviewAssessment = {
      goal: 'criteria',
      workItem: 'card',
      criteria: [{ id: 'C1', text: 'Exports the report', status: 'met', evidence: 'src/report.ts' }],
      files: [{ path: 'src/extra.ts', role: 'unrelated', reason: 'Not part of the report' }],
      leaner: { note: 'The helper repeats an existing one.', linesSaved: 12 },
      tests: [{ behaviour: 'CSV export', covered: false, evidence: '' }],
    };
    const findings = [f(1, { kind: 'scope' })];
    const p = buildAdvisoryPost({ ...round, assessment }, spec, findings);
    const s = p.summary;
    expect(s).toContain('**Checked:** intent, criteria, defects, scope, bloat, tests.');
    for (const h of ['### Does it do what was asked?', '### Scope', '### Leaner version', '### Tests'])
      expect(s).toContain(`\n${h}\n`);
    expect(s).toContain('- Met: C1 Exports the report (src/report.ts)');
    expect(s.indexOf('**Findings by kind:**')).toBeLessThan(s.indexOf('### Does it do what was asked?'));
    expect(s.indexOf('\n### Tests\n')).toBeLessThan(s.indexOf('\n#### Scope\n'));
    expect(s.endsWith(`${prReviewMarker(ROUND)}\n${reviewHeadMarker(HEAD)}`)).toBe(true);

    // no criteria: intent is checked, criteria is not listed
    const noCriteria = buildAdvisoryPost(
      { ...round, assessment: { ...assessment, goal: 'description', criteria: [] } },
      spec,
      findings,
    ).summary;
    expect(noCriteria).toContain('**Checked:** intent, defects, scope, bloat, tests.');

    // without an assessment the body is as before
    const plain = buildAdvisoryPost(round, spec, findings).summary;
    expect(buildAdvisoryPost({ ...round, assessment: null }, spec, findings).summary).toBe(plain);
    expect(plain).toContain('**Checked:** defects, scope, bloat, tests.');
    expect(plain).not.toContain('Does it do what was asked?');
  });

  it('a long assessment is cut, but the markers stay last', () => {
    const assessment: ReviewAssessment = {
      goal: 'description',
      workItem: null,
      criteria: [],
      files: Array.from({ length: 300 }, (_, i) => ({
        path: `src/${'x'.repeat(400)}${i}.ts`,
        role: 'unrelated' as const,
        reason: 'r'.repeat(200),
      })),
      leaner: null,
      tests: [],
    };
    const many = Array.from({ length: 9 }, (_, i) => f(i + 1, { anchored: false, body: 'b'.repeat(9000) }));
    const s = buildAdvisoryPost({ ...round, assessment }, spec, many).summary;
    expect(s.length).toBeLessThanOrEqual(60_000);
    expect(s.endsWith(`${prReviewMarker(ROUND)}\n${reviewHeadMarker(HEAD)}`)).toBe(true);
  });

  it('a new finding repeating an earlier open one is recognised (never posted twice)', () => {
    const repeats = repeatsOfEarlier(
      [
        { findingId: ID(1), path: 'a.ts', line: 12, title: 'Null check missing on user' },
        { findingId: ID(2), path: 'a.ts', line: 80, title: 'Other thing' },
      ],
      [{ findingId: ID(9), path: 'a.ts', line: 10, title: 'Missing null check for user' }],
    );
    expect([...repeats]).toEqual([[ID(1), ID(9)]]);
  });
});

describe('the advisory post of a merged commit range without a pull request', () => {
  const { prNumber: _pr, ...rangeSpec } = spec;
  it('is a commit comment on the merged commit with the same summary and no inline comments', () => {
    const findings = [
      f(1, { kind: 'scope' }),
      f(2, { secondOpinion: true, secondOpinionReason: 'Changes a database migration.' }),
    ];
    const p = buildCommitRangePost(round, rangeSpec, findings);
    expect(PrReviewPostPayloadSchema.safeParse(p).success).toBe(true);
    expect(p.target).toEqual({ kind: 'commit', sha: HEAD });
    expect(p.spec.prNumber).toBe(0);
    expect(p.findings).toEqual([]);
    expect(p.fixed).toBeUndefined();
    expect(p.headMarker).toBe(reviewHeadMarker(HEAD));
    // the same renderer as the pull request review
    expect(p.summary).toBe(buildAdvisoryPost(round, spec, findings).summary);
    expect(p.summary.indexOf('Changes a database migration.')).toBeLessThan(p.summary.indexOf('Finding 1'));
  });
  it('a post without a pull request number is refused unless it targets a commit', () => {
    const p = buildCommitRangePost(round, rangeSpec, []);
    const { target: _t, ...noTarget } = p;
    expect(PrReviewPostPayloadSchema.safeParse(noTarget).success).toBe(false);
    expect(
      PrReviewPostPayloadSchema.safeParse({
        ...p,
        fixed: [{ findingId: ID(1), commentId: 1, sha: HEAD, note: 'x' }],
      }).success,
    ).toBe(false);
  });
});

describe('reviewing a reviewed pull request again', () => {
  it('offers review_again unless a round is running', () => {
    const base = { reviewState: 'reviewed' as const, closed: false, prOnly: true };
    expect(manualReviewAction({ ...base, lastRun: { id: ROUND, state: 'posted' } })).toEqual({
      kind: 'review_again',
      previousRunId: null,
    });
    expect(manualReviewAction({ ...base, lastRun: { id: ROUND, state: 'unchanged' } })).toMatchObject({
      kind: 'review_again',
    });
    expect(manualReviewAction({ ...base, lastRun: { id: ROUND, state: 'running' } })).toEqual({
      refused: 'running',
    });
    expect(manualReviewAction({ ...base, closed: true, lastRun: null })).toEqual({ refused: 'closed' });
  });
});
