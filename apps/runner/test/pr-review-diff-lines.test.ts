import { describe, expect, it } from 'vitest';
import { BASELINE_PROMPT } from '../src/review/benchmark/baseline-prompt.ts';
import { promptFingerprint, SAMPLE_DIFF } from '../src/review/benchmark/fingerprint.ts';
import { anchoredLines, numberDiffForReviewer, walkDiff } from '../src/review/diff-lines.ts';
import { renderReviewerInstructions, renderReviewerPrompt } from '../src/review/instructions.ts';
import { buildReviewRequest } from '../src/review/review-poster.ts';
import { PRODUCTION_RENDERERS } from '../src/review/run.ts';
import { FIXTURE } from './review-diff-fixture.ts';

const numbersShown = (numbered: string): Map<string, number[]> => {
  const out = new Map<string, number[]>();
  let path = '';
  for (const l of numbered.split('\n')) {
    if (l.startsWith('+++ ')) path = l.slice(4).replace(/^b\//, '');
    const m = /^ {0,5}(\d+) \| /.exec(l);
    if (m) out.set(path, [...(out.get(path) ?? []), Number(m[1])]);
  }
  return out;
};

describe('walkDiff and the numbered diff', () => {
  it('counts each hunk from its header, and reads `+++ x` inside a hunk as an added line', () => {
    const rows = walkDiff(FIXTURE);
    const cart = rows.filter((r) => r.path === 'src/cart.ts' && r.newLine !== null).map((r) => r.newLine);
    expect(cart).toEqual([52, 53, 54, 55, 56, 57, 58, 59, 60, 135, 136, 137, 138]);
    const plus = rows.find((r) => r.text === '++++ x');
    expect(plus).toMatchObject({ type: 'add', path: 'src/cart.ts', newLine: 136 });
    expect(rows.filter((r) => r.type === 'meta')).toHaveLength(1);
    expect(rows.filter((r) => r.path === null && r.newLine !== null)).toHaveLength(0);
  });

  it('anchoredLines keeps every new-file line of the fixture and nothing of the deleted file', () => {
    const a = anchoredLines(FIXTURE);
    expect([...(a.get('src/cart.ts') ?? [])]).toEqual([
      52, 53, 54, 55, 56, 57, 58, 59, 60, 135, 136, 137, 138,
    ]);
    expect([...(a.get('src/new.ts') ?? [])]).toEqual([1, 2, 3]);
    expect(a.has('src/old.ts')).toBe(false);
    expect(a.has('x')).toBe(false);
    expect(a.size).toBe(2);
  });

  it('puts the new-file number before each added and context line, a blank column before removed ones', () => {
    const n = numberDiffForReviewer(FIXTURE);
    const lines = n.split('\n');
    expect(lines).toHaveLength(FIXTURE.split('\n').length);
    expect(n).toContain('@@ -40,6 +52,9 @@ export function setQuantity(');
    expect(n).toContain('    52 |  export function setQuantity(');
    expect(n).toContain("    54 | +  if (!line) throw new Error('unknown sku');");
    expect(n).toContain('    55 | +  if (quantity <= 0) {');
    expect(n).toContain('       | -  if (!line) return;');
    expect(n).toContain('   136 | ++++ x');
    expect(n).toContain('       | \\ No newline at end of file');
    expect(n).toContain('       | -gone');
    // header lines are unchanged
    for (const h of [
      'diff --git a/src/cart.ts b/src/cart.ts',
      '--- a/src/cart.ts',
      '+++ b/src/cart.ts',
      '+++ /dev/null',
    ])
      expect(lines).toContain(h);
    // the numbers shown are exactly the anchors
    const shown = numbersShown(n);
    const a = anchoredLines(FIXTURE);
    for (const [path, set] of a) expect(shown.get(path)).toEqual([...set]);
    expect(shown.has('/dev/null')).toBe(false);
  });

  it('removing the number column gives the raw diff back', () => {
    const back = numberDiffForReviewer(FIXTURE)
      .split('\n')
      .map((l) => (/^[ \d]{6} \| /.test(l) ? l.slice(9) : l))
      .join('\n');
    expect(back).toBe(FIXTURE);
  });
});

describe('the prompt and its fingerprint', () => {
  it('the current prompt explains the number column and the line rule with an example', () => {
    const p = renderReviewerPrompt({ diffPath: '/s/pr.diff', title: 't', changedFiles: 1 });
    expect(p).toContain('starts with its line number in the new version of the file, then `|`');
    expect(p).toContain('positions in the diff, never lines of the source file');
    const i = renderReviewerInstructions();
    expect(i).toContain('@@ -40,6 +52,9 @@');
    expect(i).toContain('It is never the position of the line inside the diff file');
    expect(i).toContain('has `line` 56');
  });

  it('the current instructions say when to use criteria and when defect, with an example of each', () => {
    const i = renderReviewerInstructions();
    expect(i).toContain('`criteria` when an acceptance criterion');
    expect(i).toContain('not met or not shown to be met');
    expect(i).toContain('the change refuses 0 with an error → `criteria`');
    expect(i).toContain('`defect` when the code is wrong whatever the criteria say');
    expect(i).toContain('a loop skips the last item');
    expect(i).toContain('report it once, not also as a `defect`');
  });

  it('the production renderers number the diff; the baseline renderers do not', () => {
    expect(PRODUCTION_RENDERERS.formatDiff).toBe(numberDiffForReviewer);
    expect(BASELINE_PROMPT.renderers.formatDiff).toBeUndefined();
  });

  it('the diff format is in the current combined hash; the baseline hash is the pinned one', () => {
    const current = promptFingerprint();
    expect(current.combinedHash).not.toMatch(/^sha256:7097f744/);
    expect(promptFingerprint(BASELINE_PROMPT.renderers).combinedHash).toBe(BASELINE_PROMPT.combinedHash);
    const raw = promptFingerprint({ ...PRODUCTION_RENDERERS, formatDiff: undefined });
    expect(raw.promptHash).toBe(current.promptHash);
    expect(raw.combinedHash).not.toBe(current.combinedHash);
    expect(promptFingerprint({ ...PRODUCTION_RENDERERS, formatDiff: (d) => `${d}x` }).combinedHash).not.toBe(
      current.combinedHash,
    );
    expect(numberDiffForReviewer(SAMPLE_DIFF)).toContain('    52 | ');
  });
});

describe('inline comments on the host', () => {
  it('a finding without a line goes to the body; one with a line is posted on the right side at that line', () => {
    const r = buildReviewRequest(
      'h'.repeat(40),
      [
        { path: 'src/cart.ts', line: 136, severity: 'high', title: 'Anchored', body: 'b' },
        { path: 'src/cart.ts', severity: 'high', title: 'No line', body: 'b' },
      ] as never,
      'Summary',
    );
    expect(r.comments).toHaveLength(1);
    expect(r.comments[0]).toMatchObject({ path: 'src/cart.ts', line: 136, side: 'RIGHT' });
    expect(r.body).toContain('No line');
    expect(r.body).not.toContain('Anchored');
  });
});
