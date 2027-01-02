import { describe, expect, it } from 'vitest';
import { applyFindingsCap } from '../src/review/findings.ts';
import { prReviewMarker, SECOND_OPINION_AREAS } from '../src/review/pr-review.ts';
import {
  applySecondOpinionFloor,
  areaOfPath,
  normaliseFindingFlags,
  numstatByPath,
} from '../src/review/second-opinion.ts';
import {
  blobUrl,
  findingCommentBody,
  findingIdOfComment,
  fixedCommentBody,
  isMarkedFixed,
  neutralWhatItDoes,
  renderReviewSummary,
  reviewFindingMarker,
  reviewHeadMarker,
  SECOND_OPINION_REASON,
  type SummaryFinding,
} from '../src/review/summary.ts';

const ID = (n: number) => `019e3f6a-7b1c-7a2d-8c3e-0123456789${String(n).padStart(2, '0')}`;
const HEAD = 'a'.repeat(40);

const f = (n: number, over: Partial<SummaryFinding> = {}): SummaryFinding => ({
  findingId: ID(n),
  kind: 'defect',
  severity: 'medium',
  title: `Finding ${n}`,
  path: `src/f${n}.ts`,
  line: n,
  anchored: true,
  body: `Body ${n}`,
  secondOpinion: false,
  secondOpinionReason: null,
  url: `https://github.com/acme/toy/blob/${HEAD}/src/f${n}.ts#L${n}`,
  ...over,
});

describe('renderReviewSummary: the order is the contract', () => {
  const text = renderReviewSummary({
    whatItDoes: 'Adds a billing export. It writes a CSV.',
    findings: [
      f(1, { kind: 'test', title: 'Weak test' }),
      f(2, {
        kind: 'defect',
        title: 'Migration drops a column',
        secondOpinion: true,
        secondOpinionReason: 'Changes a database migration, which is hard to undo. More words.',
      }),
      f(3, { kind: 'scope', title: 'Unrelated rename' }),
      f(4, { kind: 'defect', title: 'Null deref', anchored: false, line: null, body: 'Full text here' }),
      f(5, { kind: 'bloat', title: 'Duplicate helper' }),
    ],
    roundMarker: prReviewMarker(ID(90)),
    headMarker: reviewHeadMarker(HEAD),
  });

  it('starts with what the change does and what was checked, then the second look, then counts, then kinds', () => {
    const at = (s: string) => {
      const i = text.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(text.startsWith('**What this change does:** Adds a billing export. It writes a CSV.')).toBe(true);
    const order = [
      '**Checked:**',
      '#### Worth a second look',
      'Migration drops a column',
      '**Findings by kind:** defect 2 · criteria 0 · scope 1 · bloat 1 · test 1',
      '#### Defect',
      '#### Scope',
      '#### Bloat',
      '#### Test',
      prReviewMarker(ID(90)),
      reviewHeadMarker(HEAD),
    ].map(at);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).not.toContain('#### Criteria');
  });

  it('lists each second-look finding with its one-sentence reason and link, and only there', () => {
    expect(text).toContain(
      `- [\`src/f2.ts:2\`](https://github.com/acme/toy/blob/${HEAD}/src/f2.ts#L2) **Migration drops a column** (defect, medium): Changes a database migration, which is hard to undo.`,
    );
    expect(text).not.toContain('More words');
    expect(text.split('Migration drops a column').length).toBe(2);
  });

  it('an unanchored finding carries its full text; an anchored one is one line', () => {
    expect(text).toContain('Full text here');
    expect(text).not.toContain('Body 1');
  });

  it('says so in one line when nothing needs a second look; no praise or verdict words', () => {
    const t = renderReviewSummary({ whatItDoes: '', findings: [f(1)], roundMarker: prReviewMarker(ID(90)) });
    expect(t).toContain('#### Worth a second look\n\nNothing needs a second look.');
    expect(t).not.toMatch(/\b(great|nice|good job|LGTM|approve|request changes)\b/i);
  });

  it('a follow-up states what changed since the last round and how many earlier findings were closed', () => {
    const t = renderReviewSummary({
      whatItDoes: 'Fixes the export.',
      findings: [],
      followUp: {
        sinceSha: 'b'.repeat(40),
        rewritten: false,
        stillOpen: 2,
        closed: [{ title: 'Null deref', path: 'a.ts', line: 3, note: 'Guarded now.' }],
      },
      roundMarker: prReviewMarker(ID(90)),
    });
    expect(t).toContain('New commits since `bbbbbbb` were reviewed. 1 earlier finding closed, 2 still open.');
    expect(t).toContain('#### Closed since the last review\n\n- ~~Null deref~~ (`a.ts:3`): Guarded now.');
  });

  it('places further sections after the counts and before the kind groups; blank sections add nothing', () => {
    const base = { whatItDoes: 'Adds x.', findings: [f(1)], roundMarker: prReviewMarker(ID(90)) };
    const t = renderReviewSummary({
      ...base,
      sections: '### Does it do what was asked?\nMeasured against: x.',
    });
    const at = t.indexOf('### Does it do what was asked?');
    expect(t.indexOf('**Findings by kind:**')).toBeLessThan(at);
    expect(at).toBeLessThan(t.indexOf('#### Defect'));
    expect(t.endsWith(prReviewMarker(ID(90)))).toBe(true);
    expect(renderReviewSummary({ ...base, sections: '  ' })).toBe(renderReviewSummary(base));
  });
});

describe('the what-it-does sentence', () => {
  it('keeps two sentences, drops headings and stays under 400 characters', () => {
    expect(neutralWhatItDoes('## Summary\nOne. Two. Three.')).toBe('Summary One. Two.');
    expect(neutralWhatItDoes('x'.repeat(900)).length).toBeLessThanOrEqual(401);
  });
});

describe('finding comments and the fixed mark', () => {
  const body = findingCommentBody({
    findingId: ID(7),
    kind: 'test',
    severity: 'high',
    title: 'Test removed',
    body: 'The check was deleted.',
    secondOpinion: true,
    secondOpinionReason: null,
  });
  it('holds severity, kind, the second-look reason and the finding marker', () => {
    expect(body.startsWith('**[high · test] Test removed**')).toBe(true);
    expect(body).toContain(`_Worth a second look: ${SECOND_OPINION_REASON.unsure}_`);
    expect(findingIdOfComment(body)).toBe(ID(7));
    expect(body).toContain(reviewFindingMarker(ID(7)));
  });
  it('marks fixed once, with the title struck through', () => {
    const fixed = fixedCommentBody(body, 'c'.repeat(40), 'Restored the check.');
    expect(fixed.startsWith('**Fixed in ccccccc**: Restored the check.')).toBe(true);
    expect(fixed).toContain('~~**[high · test] Test removed**~~');
    expect(isMarkedFixed(fixed)).toBe(true);
    expect(fixedCommentBody(fixed, 'd'.repeat(40), 'again')).toBe(fixed);
  });
  it('links to GitHub only', () => {
    expect(blobUrl('github.com/acme/toy', HEAD, 'a b.ts', 3)).toBe(
      `https://github.com/acme/toy/blob/${HEAD}/a%20b.ts#L3`,
    );
    expect(blobUrl('gitlab.com/acme/toy', HEAD, 'a.ts', 3)).toBeNull();
  });
});

describe('second opinion', () => {
  const plain = { secondOpinion: false, secondOpinionArea: null, secondOpinionReason: null };
  it.each([
    ['db/migrations/0001_init.ts', 'migration'],
    ['schema.sql', 'migration'],
    ['prisma/schema.prisma', 'migration'],
    ['src/auth/login.ts', 'auth'],
    ['src/billing/invoice.ts', 'money'],
    ['src/secrets/redact.ts', 'security'],
  ])('the path %s is flagged %s with the area reason', (path, area) => {
    const [out] = applySecondOpinionFloor([{ path, ...plain }]);
    expect(out).toMatchObject({ secondOpinion: true, secondOpinionArea: area });
    expect(out?.secondOpinionReason).toBe(SECOND_OPINION_REASON[area as keyof typeof SECOND_OPINION_REASON]);
  });
  it('a large deletion is flagged from the line counts', () => {
    const stat = numstatByPath('3\t250\tsrc/old.ts\n10\t2\tsrc/new.ts\n');
    expect(areaOfPath('src/old.ts', stat.get('src/old.ts'))).toBe('large_deletion');
    expect(areaOfPath('src/new.ts', stat.get('src/new.ts'))).toBeNull();
  });
  it('never clears or changes a flag the reviewer set', () => {
    const mine = {
      path: 'src/plain.ts',
      secondOpinion: true,
      secondOpinionArea: 'concurrency' as const,
      secondOpinionReason: 'Two writers race.',
    };
    expect(applySecondOpinionFloor([mine])[0]).toBe(mine);
    expect(applySecondOpinionFloor([{ path: 'src/plain.ts', ...plain }])[0]?.secondOpinion).toBe(false);
  });
  it.each(SECOND_OPINION_AREAS)('the reviewer flag for %s gets a one-sentence reason', (area) => {
    const withReason = normaliseFindingFlags({
      secondOpinion: true,
      secondOpinionArea: area,
      secondOpinionReason: 'First sentence. Second sentence.',
    });
    expect(withReason).toMatchObject({ secondOpinionArea: area, secondOpinionReason: 'First sentence.' });
    const without = normaliseFindingFlags({ secondOpinion: true, secondOpinionArea: area });
    expect(without.secondOpinionReason).toBe(SECOND_OPINION_REASON[area]);
  });
  it('an unknown area is unsure, an unknown kind is a defect, an unflagged finding has no reason', () => {
    expect(normaliseFindingFlags({ secondOpinion: true, secondOpinionArea: 'vibes' })).toMatchObject({
      secondOpinionArea: 'unsure',
      secondOpinionReason: SECOND_OPINION_REASON.unsure,
    });
    expect(normaliseFindingFlags({ kind: 'nit', secondOpinionReason: 'x' })).toMatchObject({
      kind: 'defect',
      secondOpinion: false,
      secondOpinionReason: null,
    });
  });
});

describe('the findings cap keeps severity first', () => {
  it('a second-look finding wins a tie but never displaces a more severe one', () => {
    const { ordered } = applyFindingsCap(
      [
        { id: 'low-unsure', severity: 'low' as const, secondOpinion: true },
        { id: 'med', severity: 'medium' as const, secondOpinion: false },
        { id: 'med-second', severity: 'medium' as const, secondOpinion: true },
        { id: 'high', severity: 'high' as const },
      ],
      100,
    );
    expect(ordered.map((o) => o.id)).toEqual(['high', 'med-second', 'med', 'low-unsure']);
    expect(ordered.filter((o) => o.disposition === 'posted').map((o) => o.id)).toEqual(['high']);
  });
});
