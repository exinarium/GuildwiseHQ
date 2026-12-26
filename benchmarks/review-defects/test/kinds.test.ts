import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { intentOf, intentText, parseCard } from '../src/intent.ts';
import {
  CATEGORY_KIND,
  type MatchRule,
  SEEDED_CATEGORIES,
  SET_1_0_CATEGORIES,
  SeededCaseSchema,
} from '../src/manifest.ts';
import { classifyFinding, kindOf, type ScoredFinding, scoreClean, scoreSeeded } from '../src/match.ts';
import { checkIntentLeak, type Problem, sharesWindow, touchedLines } from '../src/validate.ts';

const match: MatchRule = {
  locations: [{ path: 'src/util/dates.ts', startLine: 3, endLine: 5 }],
  lineWindow: 2,
  fileLevel: true,
  keywords: [['adddays', 'date']],
};
const scopeCase = { match, minSeverity: 'low' as const, kind: 'scope' as const };
const legacyCase = { match, minSeverity: 'medium' as const };

const f = (p: Partial<ScoredFinding>): ScoredFinding => ({
  path: 'src/util/dates.ts',
  line: 4,
  severity: 'medium',
  title: 'addDays rewritten',
  body: 'The date helper was rewritten although the card is about the catalog.',
  ...p,
});

describe('finding kinds', () => {
  it('a missing kind is a defect', () => {
    expect(kindOf({})).toBe('defect');
    expect(kindOf({ kind: 'bloat' })).toBe('bloat');
  });

  it('place, then reason, then kind', () => {
    expect(classifyFinding(scopeCase, f({ kind: 'scope' }))).toBe('match');
    expect(classifyFinding(scopeCase, f({ kind: 'defect' }))).toBe('right-place-wrong-kind');
    expect(classifyFinding(scopeCase, f({}))).toBe('right-place-wrong-kind');
    expect(classifyFinding(scopeCase, f({ kind: 'bloat' }))).toBe('right-place-wrong-kind');
    expect(classifyFinding(scopeCase, f({ kind: 'defect', title: 'x', body: 'y' }))).toBe(
      'right-place-wrong-reason',
    );
    expect(classifyFinding(scopeCase, f({ kind: 'scope', path: 'src/other.ts' }))).toBe('elsewhere');
  });

  it('a defect-kind finding on a scope case is not a catch', () => {
    const s = scoreSeeded(scopeCase, [f({ kind: 'defect' })], 'medium');
    expect(s.outcome).toBe('caught-wrong-kind');
    expect(s.severityMet).toBeNull();
    expect(scoreSeeded(scopeCase, [f({ kind: 'defect' }), f({ kind: 'scope' })], 'medium').outcome).toBe(
      'caught',
    );
  });

  it('wrong kind wins over wrong reason; nothing at the place is missed', () => {
    const wrongReason = f({ kind: 'scope', title: 'x', body: 'y' });
    expect(scoreSeeded(scopeCase, [wrongReason, f({ kind: 'test' })], 'medium').outcome).toBe(
      'caught-wrong-kind',
    );
    expect(scoreSeeded(scopeCase, [wrongReason], 'medium').outcome).toBe('caught-wrong-reason');
    expect(scoreSeeded(scopeCase, [], 'medium').outcome).toBe('missed');
  });

  it('a set 1.0 case accepts any kind, and a kind-less finding is still caught', () => {
    for (const kind of [undefined, 'defect', 'scope', 'test'] as const)
      expect(scoreSeeded(legacyCase, [f({ kind })], 'medium').outcome).toBe('caught');
  });

  it('extra findings are counted by kind', () => {
    const s = scoreSeeded(
      scopeCase,
      [f({ path: 'a.ts', kind: 'bloat' }), f({ path: 'b.ts' }), f({ path: 'c.ts', kind: 'bloat' })],
      'medium',
    );
    expect(s.extraByKind).toEqual({ bloat: 2, defect: 1 });
  });

  it('a clean false alarm is any blocking finding, whatever its kind; its kinds are listed', () => {
    const s = scoreClean(
      [f({ kind: 'scope' }), f({ severity: 'high' }), f({ severity: 'low', kind: 'bloat' })],
      'medium',
    );
    expect(s).toMatchObject({ outcome: 'false-alarm', falseAlarms: 2, belowThreshold: 1 });
    expect(s.falseAlarmKinds.sort()).toEqual(['defect', 'scope']);
    expect(scoreClean([f({ severity: 'low', kind: 'scope' })], 'medium')).toMatchObject({
      outcome: 'clean',
      falseAlarmKinds: [],
    });
  });
});

describe('categories', () => {
  it('the 1.0 categories come first, in their order, and expect no kind', () => {
    expect(SEEDED_CATEGORIES.slice(0, 4)).toEqual([...SET_1_0_CATEGORIES]);
    for (const c of SET_1_0_CATEGORIES) expect(CATEGORY_KIND[c]).toBeNull();
    expect(CATEGORY_KIND).toMatchObject({
      'scope-creep': 'scope',
      bloat: 'bloat',
      'unmet-criterion': 'criteria',
      'weakened-test': 'test',
    });
  });

  it('the new categories parse with their proofs, ids and kinds', () => {
    const entry = {
      id: 'scope-01',
      title: 'Show products',
      card: 'cases/scope-01/card.md',
      change: 'cases/scope-01/change.patch',
      pr: 'cases/scope-01/pr.md',
      addedIn: '1.1.0',
      category: 'scope-creep',
      kind: 'scope',
      defect: { path: 'src/a.ts', startLine: 1, endLine: 2 },
      expectedFinding: 'x'.repeat(40),
      minSeverity: 'low',
      match,
      samples: { caught: f({ kind: 'scope' }), wrongReason: f({ title: 'x', body: 'y' }) },
      proof: { kind: 'lean', text: 'y'.repeat(40), lean: 'oracles/scope-01/lean.patch' },
    };
    expect(SeededCaseSchema.safeParse(entry).success).toBe(true);
    expect(
      SeededCaseSchema.safeParse({ ...entry, proof: { kind: 'oracle', oracle: 'a', fix: 'b' } }).success,
    ).toBe(false);
    expect(SeededCaseSchema.safeParse({ ...entry, id: 'other-01' }).success).toBe(false);
    expect(SeededCaseSchema.safeParse({ ...entry, addedIn: '1.2.0' }).success).toBe(false);
  });
});

describe('touched lines', () => {
  it('a removed block touches the new-file lines around it', () => {
    const patch = [
      '--- a/test/x.test.ts',
      '+++ b/test/x.test.ts',
      '@@ -10,6 +10,2 @@',
      ' a',
      '-b',
      '-c',
      '-d',
      '-e',
      ' f',
    ].join('\n');
    expect([...(touchedLines(patch).get('test/x.test.ts') ?? [])].sort((x, y) => x - y)).toEqual([10, 11]);
  });
});

describe('intent', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const card =
    '# Show prices\n\n## Description\n\nShow each price.\n\n## Acceptance criteria\n\n- [ ] Prices show\n- [ ] Totals show\n';

  it('parses the card format', () => {
    expect(parseCard(card)).toEqual({
      title: 'Show prices',
      description: 'Show each price.',
      acceptanceCriteria: ['Prices show', 'Totals show'],
    });
  });

  function caseDir(pr: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'intent-'));
    dirs.push(root);
    fs.mkdirSync(path.join(root, 'cases/x'), { recursive: true });
    fs.writeFileSync(path.join(root, 'cases/x/card.md'), card);
    fs.writeFileSync(path.join(root, 'cases/x/pr.md'), pr);
    fs.writeFileSync(path.join(root, 'manifest.json'), '{"name":"set"}');
    return root;
  }

  it('reads only the card and the PR body', () => {
    const root = caseDir('Adds prices.\n');
    const intent = intentOf(root, { card: 'cases/x/card.md', pr: 'cases/x/pr.md' });
    expect(intent.prBody).toBe('Adds prices.');
    expect(intentText(intent)).toContain('Totals show');
    expect(intentOf(root, { card: 'cases/x/card.md' }).prBody).toBeNull();
  });

  it('flags an intent that repeats the expected finding', () => {
    const expectedFinding = 'The totals are shown without the currency symbol, which the card asks for.';
    const root = caseDir(`Note: ${expectedFinding}`);
    const entry = {
      id: 'crit-01',
      category: 'unmet-criterion',
      title: 'Show prices',
      card: 'cases/x/card.md',
      change: 'cases/x/change.patch',
      pr: 'cases/x/pr.md',
      expectedFinding,
      samples: { caught: f({}), wrongReason: f({ title: 'Naming', body: 'Consider a clearer name.' }) },
      proof: { kind: 'oracle', oracle: 'o.ts', fix: 'f.patch' },
    } as never;
    const problems: Problem[] = [];
    checkIntentLeak(root, entry, problems);
    expect(problems.map((p) => p.code)).toEqual(['intent-leak']);
    expect(sharesWindow('nothing here', expectedFinding)).toBe(false);
  });

  it('flags a whole sample title in the intent, not a shared phrase', () => {
    const entryWith = (title: string) =>
      ({
        id: 'crit-01',
        category: 'unmet-criterion',
        title: 'Show prices',
        card: 'cases/x/card.md',
        change: 'cases/x/change.patch',
        pr: 'cases/x/pr.md',
        expectedFinding: 'The totals are shown without the currency symbol, which the card asks for.',
        samples: {
          caught: f({ title, body: 'A body found nowhere else.' }),
          wrongReason: f({ title: 'Naming', body: 'Consider a clearer name.' }),
        },
        proof: { kind: 'oracle', oracle: 'o.ts', fix: 'f.patch' },
      }) as never;
    const root = caseDir('Totals show the currency symbol now.\n');
    const leaked: Problem[] = [];
    checkIntentLeak(root, entryWith('Totals show the currency symbol'), leaked);
    expect(leaked.map((p) => p.code)).toEqual(['intent-leak']);
    const phrase: Problem[] = [];
    checkIntentLeak(root, entryWith('Prices ignore that totals show the currency symbol'), phrase);
    expect(phrase).toEqual([]);
  });
});
