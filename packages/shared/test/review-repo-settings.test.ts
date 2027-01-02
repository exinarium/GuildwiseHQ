import { describe, expect, it } from 'vitest';
import { applyFindingsCap, FINDING_KINDS, type FindingKind } from '../src/review/findings.ts';
import { REVIEWER_MODEL } from '../src/review/pr-review.ts';
import {
  applyRepoFindingsPolicy,
  effectivePrReviewRepoSettings,
  mergeBranchOf,
  PR_REVIEW_REPO_SETTINGS_DEFAULT,
  PR_REVIEW_REPO_SETTINGS_TODAY,
  type PrReviewRepoSettings,
  PrReviewRepoSettingsSchema,
  prBranchMatches,
  prReviewRepoSettingsProblem,
  repoKindLimit,
  reviewerModelFor,
  SetPrReviewRepoSettingsRequestSchema,
} from '../src/review/repo-settings.ts';
import { checkedList, DEFAULT_CHECKED, renderReviewSummary } from '../src/review/summary.ts';

const with_ = (patch: Record<string, unknown>) => ({ ...PR_REVIEW_REPO_SETTINGS_TODAY, ...patch });

function problem(value: unknown): string {
  const r = SetPrReviewRepoSettingsRequestSchema.safeParse({ settings: value });
  if (r.success) return '';
  return prReviewRepoSettingsProblem(r.error);
}

describe('PrReviewRepoSettingsSchema', () => {
  it('accepts the today and default values', () => {
    expect(PrReviewRepoSettingsSchema.safeParse(PR_REVIEW_REPO_SETTINGS_TODAY).success).toBe(true);
    expect(PrReviewRepoSettingsSchema.safeParse(PR_REVIEW_REPO_SETTINGS_DEFAULT).success).toBe(true);
    expect(SetPrReviewRepoSettingsRequestSchema.safeParse({ settings: null }).success).toBe(true);
  });

  it('accepts a full value', () => {
    const v = with_({
      triggers: { pullRequest: true, merge: true, schedule: true, manual: false },
      scheduleCron: '0 7 * * *',
      pullRequestBranches: ['main', 'release/1.2'],
      mergeBranch: 'main',
      postedKinds: ['defect', 'test'],
      capPerKind: { defect: 3, test: 0, bloat: null },
      model: 'opus',
      effort: 'xhigh',
    });
    expect(PrReviewRepoSettingsSchema.safeParse(v).success).toBe(true);
  });

  it.each([
    [
      'unknown kind in postedKinds',
      { postedKinds: ['defect', 'style'] },
      /postedKinds\.1: unknown finding kind "style"; use one of defect, criteria, scope, bloat, test/,
    ],
    [
      'unknown kind in capPerKind',
      { capPerKind: { style: 1 } },
      /capPerKind.*unknown finding kind|capPerKind/,
    ],
    ['negative cap', { capPerKind: { bloat: -1 } }, /capPerKind\.bloat: the cap cannot be negative/],
    ['cap over the maximum', { capPerKind: { bloat: 6 } }, /capPerKind\.bloat: the cap is at most 5/],
    ['fractional cap', { capPerKind: { bloat: 1.5 } }, /capPerKind\.bloat: the cap must be a whole number/],
    ['unknown model', { model: 'gpt-x' }, /model: unknown model "gpt-x"; use one of haiku, sonnet, opus/],
    [
      'effort not offered for the model',
      { model: 'sonnet', effort: 'xhigh' },
      /effort: effort "xhigh" is not offered for this model; use one of low, medium, high/,
    ],
    [
      'effort on a model without effort',
      { model: 'haiku', effort: 'low' },
      /effort: this model has no effort setting/,
    ],
    [
      'schedule on without a cron',
      { triggers: { pullRequest: true, merge: false, schedule: true, manual: true } },
      /scheduleCron: choose a schedule/,
    ],
    [
      'a cron that is not offered',
      { scheduleCron: '1 2 3 4 5' },
      /scheduleCron: choose one of the offered schedules/,
    ],
    ['an unsafe branch name', { pullRequestBranches: ['main', 'bad..name'] }, /pullRequestBranches/],
    ['duplicate kinds', { postedKinds: ['defect', 'defect'] }, /postedKinds: name each kind once/],
    ['an unknown field', { extra: true }, /extra|Unrecognized/i],
  ])('refuses %s', (_name, patch, message) => {
    expect(problem(with_(patch))).toMatch(message);
  });

  it('checks effort against the effective model (null model = sonnet)', () => {
    expect(problem(with_({ model: null, effort: 'high' }))).toBe('');
    expect(problem(with_({ model: null, effort: 'xhigh' }))).toMatch(/not offered/);
  });
});

describe('branches and model helpers', () => {
  it('prBranchMatches', () => {
    expect(prBranchMatches('any', 'feature', 'main')).toBe(true);
    expect(prBranchMatches('default', 'main', 'main')).toBe(true);
    expect(prBranchMatches('default', 'development', 'main')).toBe(false);
    expect(prBranchMatches(['release', 'main'], 'release', 'development')).toBe(true);
    expect(prBranchMatches(['release'], 'main', 'main')).toBe(false);
  });

  it('mergeBranchOf', () => {
    expect(mergeBranchOf('default', 'development')).toBe('development');
    expect(mergeBranchOf('main', 'development')).toBe('main');
  });

  it('effective settings: null is today', () => {
    expect(effectivePrReviewRepoSettings(null)).toEqual(PR_REVIEW_REPO_SETTINGS_TODAY);
  });

  it('reviewerModelFor overrides the first reviewer only', () => {
    const s = with_({ model: 'opus', effort: 'high' }) as PrReviewRepoSettings;
    expect(reviewerModelFor('first', s)).toEqual({ runtime: 'claude-code', model: 'opus', effort: 'high' });
    expect(reviewerModelFor('second', s)).toEqual(REVIEWER_MODEL.second);
    expect(reviewerModelFor('first', null)).toEqual(REVIEWER_MODEL.first);
    expect(reviewerModelFor('first', PR_REVIEW_REPO_SETTINGS_TODAY)).toEqual(REVIEWER_MODEL.first);
  });
});

type Sev = 'high' | 'medium' | 'low';
const fd = (kind: FindingKind, severity: Sev = 'medium', secondOpinion = false) => ({
  kind,
  severity,
  secondOpinion,
});
const posted = (r: { ordered: Array<{ kind?: FindingKind; disposition: string }> }, kind: FindingKind) =>
  r.ordered.filter((o) => (o.kind ?? 'defect') === kind && o.disposition === 'posted').length;

describe('applyRepoFindingsPolicy', () => {
  const many = [
    ...Array.from({ length: 6 }, () => fd('defect', 'high')),
    ...Array.from({ length: 6 }, () => fd('bloat')),
    ...Array.from({ length: 6 }, () => fd('test', 'low')),
  ];

  it('a kind turned off posts nothing of that kind, held as kind_off', () => {
    const s = with_({ postedKinds: ['defect', 'criteria', 'scope', 'test'] }) as PrReviewRepoSettings;
    const r = applyRepoFindingsPolicy(many, 500, s);
    expect(posted(r, 'bloat')).toBe(0);
    expect(r.ordered.filter((o) => o.kind === 'bloat').every((o) => o.heldReason === 'kind_off')).toBe(true);
    expect(posted(r, 'defect')).toBe(5);
    expect(posted(r, 'test')).toBe(2);
  });

  it('a configured cap lower than the default is respected (kind_cap)', () => {
    const s = with_({ capPerKind: { defect: 2 } }) as PrReviewRepoSettings;
    const r = applyRepoFindingsPolicy(many, 500, s);
    expect(posted(r, 'defect')).toBe(2);
    expect(
      r.ordered
        .filter((o) => o.kind === 'defect' && o.disposition === 'held_back')
        .every((o) => o.heldReason === 'kind_cap'),
    ).toBe(true);
  });

  it('a configured bloat cap of 4 is bounded by the size cap', () => {
    const s = with_({ capPerKind: { bloat: 4 } }) as PrReviewRepoSettings;
    expect(posted(applyRepoFindingsPolicy(many, 400, s), 'bloat')).toBe(4);
    expect(posted(applyRepoFindingsPolicy(many, 50, s), 'bloat')).toBe(1);
  });

  it('cap 0 posts none of the kind', () => {
    const s = with_({ capPerKind: { test: 0 } }) as PrReviewRepoSettings;
    expect(posted(applyRepoFindingsPolicy(many, 500, s), 'test')).toBe(0);
    expect(repoKindLimit('test', 500, s)).toBe(0);
  });

  it('never posts more of a kind than its limit, for every kind and size', () => {
    const s = with_({ capPerKind: { defect: 1, criteria: 3, scope: 5 } }) as PrReviewRepoSettings;
    const list = FINDING_KINDS.flatMap((k) => Array.from({ length: 7 }, () => fd(k)));
    for (const lines of [0, 50, 150, 250, 900, null]) {
      const r = applyRepoFindingsPolicy(list, lines, s);
      for (const k of FINDING_KINDS) expect(posted(r, k)).toBeLessThanOrEqual(repoKindLimit(k, lines, s));
    }
  });

  it('defects never lose a slot to another kind', () => {
    const s = with_({ capPerKind: { bloat: 5 } }) as PrReviewRepoSettings;
    const list = [
      ...Array.from({ length: 5 }, () => fd('bloat', 'high')),
      ...Array.from({ length: 5 }, () => fd('defect', 'low')),
    ];
    expect(posted(applyRepoFindingsPolicy(list, 500, s), 'defect')).toBe(5);
  });

  it('settings null and today give exactly today applyFindingsCap over generated lists', () => {
    const sevs: Sev[] = ['high', 'medium', 'low'];
    for (let seed = 1; seed <= 60; seed++) {
      let x = seed;
      const next = () => {
        x = (x * 1103515245 + 12345) % 2147483648;
        return x;
      };
      const n = next() % 25;
      const list = Array.from({ length: n }, () => {
        const kind = FINDING_KINDS[next() % FINDING_KINDS.length] as FindingKind;
        const item = { severity: sevs[next() % 3] as Sev, secondOpinion: next() % 4 === 0 };
        return next() % 5 === 0 ? item : { ...item, kind };
      });
      const lines = [null, 0, 30, 120, 260, 480, 2000][next() % 7];
      const today = applyFindingsCap(list, lines);
      for (const s of [null, PR_REVIEW_REPO_SETTINGS_TODAY]) {
        const r = applyRepoFindingsPolicy(list, lines, s);
        expect(r.cap).toBe(today.cap);
        expect(r.heldBackCount).toBe(today.heldBackCount);
        expect(r.ordered.map((o) => [o.rank, o.disposition])).toEqual(
          today.ordered.map((o) => [o.rank, o.disposition]),
        );
      }
    }
  });
});

describe('checkedList and the summary', () => {
  const base = { whatItDoes: 'Adds a thing.', findings: [], roundMarker: '<!-- review-run:x -->' };

  it('no options is today', () => {
    expect(checkedList({})).toEqual([...DEFAULT_CHECKED]);
    expect(checkedList({ base: ['intent', 'criteria', ...DEFAULT_CHECKED] })).toEqual([
      'intent',
      'criteria',
      ...DEFAULT_CHECKED,
    ]);
    expect(renderReviewSummary({ ...base, kinds: [...FINDING_KINDS] })).toBe(renderReviewSummary(base));
  });

  it('a turned-off kind leaves the checked list and the counts', () => {
    const kinds: FindingKind[] = ['defect', 'criteria', 'scope', 'test'];
    expect(checkedList({ kinds })).toEqual(['defects', 'scope', 'tests']);
    const text = renderReviewSummary({ ...base, kinds, checked: checkedList({ kinds }) });
    expect(text).toContain('**Checked:** defects, scope, tests.');
    expect(text).toContain('**Findings by kind:** defect 0 · criteria 0 · scope 0 · test 0');
    expect(text).not.toContain('bloat');
  });

  it.each([
    [{ source: 'head', truncated: false, changed: false }, 'house rules from REVIEW.md'],
    [
      { source: 'base', truncated: false, changed: false },
      'house rules from REVIEW.md (from the base branch)',
    ],
    [
      { source: 'head', truncated: true, changed: true },
      'house rules from REVIEW.md (shortened to the first 16 KB, edited in this change)',
    ],
  ] as const)('names REVIEW.md: %o', (houseRules, clause) => {
    const list = checkedList({ houseRules });
    expect(list.at(-1)).toBe(clause);
    expect(renderReviewSummary({ ...base, checked: list })).toContain(`, ${clause}.`);
  });
});
