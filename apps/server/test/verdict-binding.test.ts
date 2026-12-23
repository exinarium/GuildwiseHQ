import {
  getBuiltinWorkflow,
  isClassicVerdictWorkflow,
  VERDICT_HEAD_MISSING,
  type WorkflowDefinition,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { approvalCarry } from '../src/commands/owner-approval-carry.ts';
import {
  mergeReviewedSha,
  verdictHeadMissing,
  verdictHeadProblem,
  verdictKindOf,
  verdictSha,
} from '../src/commands/shifts.ts';
import {
  landingCheck,
  landingLapseEvents,
  reviewCarry,
  testCarry,
  testerCommitCarry,
  UNREVIEWED_REASON,
  verdictLapse,
} from '../src/commands/verdict-binding.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const E2E = ['e2e/**'];
const diffOf = (paths: string[], over: Record<string, unknown> = {}) => ({ from: A, to: B, paths, ...over });
const review = (paths: string[], over: Record<string, unknown> = {}) =>
  reviewCarry({ reviewedSha: A, headSha: B, e2eGlobs: E2E, diff: diffOf(paths, over) });
const test = (paths: string[], over: Record<string, unknown> = {}) =>
  testCarry({ testedSha: A, headSha: B, e2eGlobs: E2E, diff: diffOf(paths, over) });

describe('verdictLapse: a verdict counts only for the commit it was given for', () => {
  it('holds while the head is the reviewed and tested commit', () => {
    expect(verdictLapse({ head_sha: A, reviewed_sha: A, tested_sha: A })).toBeNull();
  });

  it('lapses the review when the head moved from the reviewed commit', () => {
    expect(verdictLapse({ head_sha: B, reviewed_sha: A, tested_sha: B })).toEqual({
      verdict: 'review',
      boundSha: A,
      actualSha: B,
    });
  });

  it('lapses the test pass when the head moved from the tested commit', () => {
    expect(verdictLapse({ head_sha: B, reviewed_sha: B, tested_sha: A })).toEqual({
      verdict: 'test',
      boundSha: A,
      actualSha: B,
    });
  });

  it('reports the review first when both lapsed', () => {
    expect(verdictLapse({ head_sha: C, reviewed_sha: A, tested_sha: B })?.verdict).toBe('review');
  });

  it('ignores cards without a tracked head (older workflows) and without verdicts', () => {
    expect(verdictLapse({ head_sha: null, reviewed_sha: A, tested_sha: A })).toBeNull();
    expect(verdictLapse({ head_sha: B, reviewed_sha: null, tested_sha: null })).toBeNull();
  });
});

describe('reviewCarry: the review follows the changed paths', () => {
  it.each([
    [['e2e/login.spec.ts']],
    [['apps/server/test/a.test.ts']],
    [['docs/a.md', 'CHANGELOG.md']],
    [['apps/web/src/whats-new/entries/x.md']],
  ])('keeps the review when only %j changed', (paths) => {
    expect(review(paths)).toEqual({ kept: true, from: A, paths });
  });

  it('keeps it over a rewrite that changed no file (a sign-off)', () => {
    expect(review([])).toEqual({ kept: true, from: A, paths: [] });
  });

  it.each([
    ['product code', ['apps/server/src/index.ts']],
    ['a code file under docs/', ['docs/evil.ts']],
    ['a config file under docs/', ['docs/conf.py']],
    ['a base merge bringing code in', ['docs/a.md', 'apps/web/src/App.tsx']],
    ['a rename of a code file into docs (both sides listed)', ['src/a.ts', 'docs/a.md']],
  ])('lapses the review on %s and names the code', (_n, paths) => {
    const r = review(paths);
    expect(r.kept).toBe(false);
    expect(r.kept ? [] : r.codePaths).toEqual(paths.filter((p) => !p.endsWith('.md')));
  });

  it.each([
    ['no diff (an older runner)', undefined, 'update the runner'],
    [
      'a diff error (a force-push dropped the commit)',
      diffOf([], { error: 'commit not in this clone' }),
      'not in this clone',
    ],
    ['a diff of other commits', { from: C, to: B, paths: [] }, 'other commits'],
    ['a truncated diff', diffOf(['docs/a.md'], { truncated: true }), 'paths changed'],
  ])('fails closed on %s', (_n, diff, reason) => {
    const r = reviewCarry({ reviewedSha: A, headSha: B, e2eGlobs: E2E, diff });
    expect(r.kept).toBe(false);
    expect(r.kept ? '' : r.reason).toContain(reason);
  });
});

describe("testCarry: the test pass carries only docs, changelog and what's-new", () => {
  it('keeps the test pass over docs and the changelog', () => {
    expect(test(['docs/a.md', 'CHANGELOG.md']).kept).toBe(true);
  });

  it.each([[['e2e/a.spec.ts']], [['apps/server/test/a.test.ts']], [['src/a.ts']]])(
    'lapses the test pass when %j changed',
    (paths) => {
      const r = test(paths);
      expect(r.kept).toBe(false);
      expect(r.kept ? [] : r.codePaths).toEqual(paths);
    },
  );
});

describe('owner approval (GWP-79 exception) stays narrow', () => {
  const carry = (paths: string[]) =>
    approvalCarry({ approvedSha: A, headSha: B, e2eGlobs: E2E, diff: diffOf(paths) });

  it('survives test-only, doc-only and changelog-only moves', () => {
    expect(carry(['e2e/a.spec.ts']).kept).toBe(true);
    expect(carry(['docs/a.md']).kept).toBe(true);
    expect(carry(['CHANGELOG.md']).kept).toBe(true);
  });

  it('lapses on a code file under docs/ and on a renamed code file', () => {
    expect(carry(['docs/a.ts']).kept).toBe(false);
    expect(carry(['src/a.ts', 'docs/a.md']).kept).toBe(false);
  });
});

describe('a verdict is for the head the reviewer read', () => {
  const card = (over: Record<string, unknown> = {}) => ({
    head_sha: A,
    stage: 'review',
    reviewed_sha: null,
    ...over,
  });

  it('names the commit the review shift started at', () => {
    expect(verdictSha(card({ head_sha: B }), { start_sha: A })).toBe(A);
    expect(verdictSha(card(), { start_sha: null })).toBe(A);
  });

  it('refuses a review verdict when the head moved during the review', () => {
    expect(verdictHeadProblem(card(), { start_sha: A }, B)).toContain('moved during the review');
  });

  it('accepts a review verdict for the commit read; a missing head is not its comparison (verdictHeadMissing refuses it)', () => {
    expect(verdictHeadProblem(card(), { start_sha: A }, A)).toBeNull();
    expect(verdictHeadProblem(card(), { start_sha: A }, undefined)).toBeNull();
    expect(verdictHeadMissing({ ref: 'GWP-1', ...card() }, 'review', undefined)).toContain(
      VERDICT_HEAD_MISSING,
    );
  });

  it('refuses a test pass when the review is for another commit than the tests started at', () => {
    expect(
      verdictHeadProblem(card({ stage: 'test', reviewed_sha: A, head_sha: B }), { start_sha: B }, B),
    ).toContain('changed after the review');
    expect(
      verdictHeadProblem(card({ stage: 'test', reviewed_sha: B, head_sha: B }), { start_sha: B }, C),
    ).toBeNull();
  });

  it('does not check cards of the older workflows', () => {
    expect(verdictHeadProblem(card({ head_sha: null }), { start_sha: A }, B)).toBeNull();
  });
});

describe('verdictKindOf: which reports are review or test verdicts', () => {
  const lean = getBuiltinWorkflow('code', 6) as WorkflowDefinition;
  const classic = getBuiltinWorkflow('code', 5) as WorkflowDefinition;
  const research = getBuiltinWorkflow('research') as WorkflowDefinition;

  it('names every review stage outcome a review verdict, approvals and change requests alike (lean and classic)', () => {
    for (const stage of ['pre_review', 'review', 'merge_review']) {
      expect(verdictKindOf(lean, stage, 'StageCompleted')).toBe('review');
      expect(verdictKindOf(lean, stage, 'ChangesRequested')).toBe('review');
    }
    expect(verdictKindOf(classic, 'review', 'ReviewApproved')).toBe('review');
    expect(verdictKindOf(classic, 'review', 'ChangesRequested')).toBe('review');
  });

  it('names a test pass or failure a test verdict (lean and classic)', () => {
    for (const def of [lean, classic]) {
      expect(verdictKindOf(def, 'test', 'TestPassed')).toBe('test');
      expect(verdictKindOf(def, 'test', 'TestFailed')).toBe('test');
    }
  });

  it('leaves builder, architect, docs, finalize and planning reports alone', () => {
    const reports: [string, string][] = [
      ['build', 'StageCompleted'],
      ['investigate', 'StageCompleted'],
      ['docs', 'StageCompleted'],
      ['finalize', 'CardFinalized'],
      ['planning', 'StageCompleted'],
      ['spec', 'CardSpecified'],
    ];
    for (const [stage, event] of reports) {
      expect(verdictKindOf(lean, stage, event)).toBeNull();
      expect(verdictKindOf(classic, stage, event)).toBeNull();
    }
  });

  it('has no verdicts on a workflow without review or test outcomes', () => {
    expect(verdictKindOf(research, 'review', 'StageCompleted')).toBeNull();
    expect(verdictKindOf(research, 'test', 'StageCompleted')).toBeNull();
  });

  it('covers every built-in code version, classic (v1 to v5) and lean (v6 and later)', () => {
    for (let v = 1; v <= 9; v++) {
      const def = getBuiltinWorkflow('code', v) as WorkflowDefinition;
      expect(isClassicVerdictWorkflow(def)).toBe(v <= 5);
      expect(verdictKindOf(def, 'review', 'ReviewApproved')).toBe('review');
      expect(verdictKindOf(def, 'test', 'TestPassed')).toBe('test');
    }
  });
});

describe('verdictHeadMissing: no head, no verdict', () => {
  const card = { ref: 'GWP-7', stage: 'review' };

  it('refuses a review or test verdict without a head, naming the card, the verdict and the missing commit', () => {
    for (const reported of [undefined, '', 'not-a-sha']) {
      const review = verdictHeadMissing(card, 'review', reported);
      expect(review).toMatch(
        /^verdict_head_missing: the review verdict for GWP-7 arrived without the head commit/,
      );
      expect(review).toContain('stays in review');
      expect(verdictHeadMissing({ ...card, stage: 'test' }, 'test', reported)).toMatch(
        /^verdict_head_missing: the test verdict for GWP-7 arrived without the head commit/,
      );
    }
  });

  it('accepts a verdict that names a commit, and every report that is no verdict', () => {
    expect(verdictHeadMissing(card, 'review', A)).toBeNull();
    expect(verdictHeadMissing(card, 'test', 'abc1234')).toBeNull();
    expect(verdictHeadMissing(card, null, undefined)).toBeNull();
  });
});

describe("testerCommitCarry: the passing tester's own commit keeps the test pass", () => {
  const carry = (paths: string[], testedHeadSha: string | null, over: Record<string, unknown> = {}) =>
    testerCommitCarry(test(paths, over), {
      testedHeadSha,
      headSha: B,
      diff: diffOf(paths, over),
      e2eGlobs: E2E,
    });

  it('keeps the pass at exactly the reported head when only tests and docs changed', () => {
    expect(carry(['e2e/x.spec.ts', 'docs/a.md'], B)).toEqual({
      kept: true,
      from: A,
      paths: ['e2e/x.spec.ts', 'docs/a.md'],
    });
  });

  it('lapses a spec change at another head than the tester reported', () => {
    expect(carry(['e2e/x.spec.ts'], C)).toMatchObject({ kept: false, codePaths: ['e2e/x.spec.ts'] });
    expect(carry(['e2e/x.spec.ts'], null)).toMatchObject({ kept: false });
  });

  it('lapses a code change even at the reported head', () => {
    expect(carry(['e2e/x.spec.ts', 'src/a.ts'], B)).toMatchObject({ kept: false });
  });

  it('fails closed on an unreadable or truncated diff', () => {
    expect(carry(['e2e/x.spec.ts'], B, { error: 'bad object' })).toMatchObject({ kept: false });
    expect(carry(['e2e/x.spec.ts'], B, { truncated: true })).toMatchObject({ kept: false });
  });
});

describe('landingCheck: what a landing gate may land', () => {
  const lean = [
    { head_sha: A, reviewed_sha: A, tested_sha: A },
    { head_sha: B, reviewed_sha: A, tested_sha: B },
    { head_sha: B, reviewed_sha: B, tested_sha: A },
    { head_sha: null, reviewed_sha: A, tested_sha: null },
    { head_sha: null, reviewed_sha: null, tested_sha: null },
    { head_sha: A, reviewed_sha: null, tested_sha: null },
  ];

  it('no binding (no verdicts, investigation-only): the same decision as verdictLapse, nothing more', () => {
    for (const card of lean) {
      const lapse = verdictLapse(card);
      expect(landingCheck(card, 'none')).toEqual(lapse ? { kind: 'lapsed', lapse } : { kind: 'ok' });
    }
  });

  it('lean team: verdictLapse first, and no expected commit of its own', () => {
    for (const card of lean.filter((c) => !(c.head_sha && !c.reviewed_sha))) {
      const lapse = verdictLapse(card);
      expect(landingCheck(card, 'lean')).toEqual(lapse ? { kind: 'lapsed', lapse } : { kind: 'ok' });
    }
  });

  it('lean team: a head with no reviewed commit (lapsed review, hand-moved card) is sent back as unreviewed', () => {
    expect(landingCheck({ head_sha: A, reviewed_sha: null, tested_sha: null }, 'lean')).toEqual({
      kind: 'lapsed',
      lapse: { verdict: 'review', boundSha: A, actualSha: A },
      unreviewed: true,
    });
    expect(landingCheck({ head_sha: A, reviewed_sha: null, tested_sha: A }, 'lean')).toEqual({
      kind: 'lapsed',
      lapse: { verdict: 'review', boundSha: A, actualSha: A },
      unreviewed: true,
    });
  });

  it('lean team: a head that was reviewed and tested lands, with no head nothing changes', () => {
    expect(landingCheck({ head_sha: A, reviewed_sha: A, tested_sha: A }, 'lean')).toEqual({ kind: 'ok' });
    expect(landingCheck({ head_sha: A, reviewed_sha: A, tested_sha: null }, 'lean')).toEqual({ kind: 'ok' });
    expect(landingCheck({ head_sha: null, reviewed_sha: null, tested_sha: null }, 'lean')).toEqual({
      kind: 'ok',
    });
  });

  it('classic with a head: lands only the head while the verdicts hold', () => {
    expect(landingCheck({ head_sha: A, reviewed_sha: A, tested_sha: A }, 'classic')).toEqual({
      kind: 'ok',
      expectedSha: A,
    });
  });

  it('classic with a head: a moved head lapses as in lean', () => {
    expect(landingCheck({ head_sha: B, reviewed_sha: A, tested_sha: A }, 'classic')).toEqual({
      kind: 'lapsed',
      lapse: { verdict: 'review', boundSha: A, actualSha: B },
    });
    expect(landingCheck({ head_sha: B, reviewed_sha: B, tested_sha: A }, 'classic')).toEqual({
      kind: 'lapsed',
      lapse: { verdict: 'test', boundSha: A, actualSha: B },
    });
  });

  it('classic with a head: a review that recorded no commit fails closed', () => {
    expect(landingCheck({ head_sha: A, reviewed_sha: null, tested_sha: A }, 'classic')).toEqual({
      kind: 'lapsed',
      lapse: { verdict: 'review', boundSha: A, actualSha: A },
      unbound: true,
    });
  });

  it('classic with no head yet: lands only the reviewed commit', () => {
    expect(landingCheck({ head_sha: null, reviewed_sha: A, tested_sha: A }, 'classic')).toEqual({
      kind: 'ok',
      expectedSha: A,
    });
    expect(landingCheck({ head_sha: null, reviewed_sha: A, tested_sha: null }, 'classic')).toEqual({
      kind: 'ok',
      expectedSha: A,
    });
  });

  it('classic with no head yet: tests at another commit than the review lapse the review', () => {
    expect(landingCheck({ head_sha: null, reviewed_sha: A, tested_sha: B }, 'classic')).toEqual({
      kind: 'lapsed',
      lapse: { verdict: 'review', boundSha: A, actualSha: B },
    });
  });

  it('classic with no head yet: no review commit fails closed', () => {
    expect(landingCheck({ head_sha: null, reviewed_sha: null, tested_sha: B }, 'classic')).toEqual({
      kind: 'lapsed',
      lapse: { verdict: 'review', boundSha: B, actualSha: B },
      unbound: true,
    });
    expect(landingCheck({ head_sha: null, reviewed_sha: null, tested_sha: null }, 'classic')).toEqual({
      kind: 'unbound',
    });
  });
});

describe('landingLapseEvents: a lean card nobody reviewed at its head', () => {
  const card = {
    id: '00000000-0000-4000-8000-000000000001',
    ref: 'GWP-1',
    stage: 'finalize',
    org_id: '00000000-0000-4000-8000-000000000002',
    project_id: '00000000-0000-4000-8000-000000000003',
    head_sha: A,
    reviewed_sha: null,
  };

  it('goes back to Build with EvidenceLapsed and says why in the thread', async () => {
    const check = landingCheck(card, 'lean');
    if (check.kind !== 'lapsed') throw new Error('expected a lapse');
    // a review lapse never reads the database (only a test lapse looks up its retry stage)
    const events = await landingLapseEvents(null as never, card, check);
    expect(events.map((e) => e.event.type)).toEqual(['EvidenceLapsed', 'ThreadMessagePosted']);
    expect(events[0]?.event.payload).toMatchObject({
      verdict: 'review',
      expectedSha: A,
      actualSha: A,
      reason: UNREVIEWED_REASON,
    });
    const body = (events[1]?.event.payload as { body: string }).body;
    expect(body).toContain('has no review approval for its current commit');
    expect(body).toContain(A.slice(0, 10));
    expect(body).toContain('moved past it by hand');
    expect(body).not.toContain('recorded no commit');
  });

  it('a classic unbound review keeps its own wording', async () => {
    const check = landingCheck({ ...card, tested_sha: A }, 'classic');
    if (check.kind !== 'lapsed') throw new Error('expected a lapse');
    const events = await landingLapseEvents(null as never, card, check);
    expect((events[1]?.event.payload as { body: string }).body).toContain('recorded no commit');
  });
});

describe('mergeReviewedSha: a merge review approval records the resolved merge it read', () => {
  const card = { stage: 'merge_review', head_sha: B };

  it('success at merge_review: the commit the shift started at', () => {
    expect(mergeReviewedSha(card, { start_sha: B }, 'success')).toEqual({ reviewedSha: B });
    expect(mergeReviewedSha(card, { start_sha: null }, 'success')).toEqual({ reviewedSha: B });
  });

  it('a send-back or any other stage records nothing', () => {
    expect(mergeReviewedSha(card, { start_sha: B }, 'failure')).toEqual({});
    for (const stage of ['review', 'pre_review', 'test', 'build', 'finalize'])
      expect(mergeReviewedSha({ ...card, stage }, { start_sha: B }, 'success')).toEqual({});
    expect(
      mergeReviewedSha({ stage: 'merge_review', head_sha: null }, { start_sha: null }, 'success'),
    ).toEqual({});
  });
});
