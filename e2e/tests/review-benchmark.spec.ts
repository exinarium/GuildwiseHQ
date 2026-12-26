import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ROOT } from '../support/env.ts';

// The seeded-defect review benchmark from a source checkout: `review-benchmark run` targets the PR-review path (the
// default) or the card Review stage. Dry runs only: nothing here calls a model.

test.describe.configure({ timeout: 180_000 });

function benchmark(args: string[], env: Record<string, string | undefined> = {}) {
  const base = { ...process.env };
  delete base.CI;
  const r = spawnSync(
    join(ROOT, 'node_modules/.bin/tsx'),
    [join(ROOT, 'apps/runner/src/cli.ts'), 'review-benchmark', 'run', ...args],
    { cwd: ROOT, env: { ...base, ...env }, encoding: 'utf8', timeout: 120_000 },
  );
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const HASH = /sha256:[0-9a-f]{64}/;

test('default target: the PR-review path with the current prompt, as before', async () => {
  const r = benchmark(['--model', 'opus', '--samples', '1', '--dry-run']);
  expect(r.code, r.out).toBe(0);
  expect(r.out).toMatch(/^Set seeded-defect-review-benchmark \S+ \(sha256:[0-9a-f]{64}\)$/m);
  expect(r.out).toMatch(new RegExp(`^Prompt current, hash ${HASH.source}$`, 'm'));
  expect(r.out).not.toContain('Target: card-review');
  expect(r.out).toMatch(/× 1 model × 1 samples? = \d+ review calls \(timeout 10 min each\)/);
});

test('--target pr-review prints the same plan as the default', async () => {
  const dflt = benchmark(['--model', 'opus', '--samples', '1', '--dry-run']);
  const pr = benchmark(['--target', 'pr-review', '--model', 'opus', '--samples', '1', '--dry-run']);
  expect(pr.code, pr.out).toBe(0);
  const plan = (s: string) => s.split('\n').filter((l) => /^(Set|Prompt|Models|\d+ cases)/.test(l));
  expect(plan(pr.out)).toEqual(plan(dflt.out));
});

test('--target card-review names the target, the card prompt hash and the card shift limit', async () => {
  const card = benchmark([
    '--target',
    'card-review',
    '--model',
    'opus',
    '--cases',
    'edge-01',
    '--samples',
    '1',
    '--dry-run',
  ]);
  expect(card.code, card.out).toBe(0);
  expect(card.out).toMatch(/^Target: card-review$/m);
  const cardHash = card.out.match(new RegExp(`^Prompt hash (${HASH.source})$`, 'm'))?.[1];
  expect(cardHash, card.out).toBeTruthy();
  expect(card.out).toMatch(/^Models: claude-code\/opus$/m);
  expect(card.out).toMatch(/^1 cases × 1 model × 1 samples? = 1 review calls \(timeout 60 min each\)$/m);
  // the card prompt is not the PR-review prompt
  const pr = benchmark(['--model', 'opus', '--samples', '1', '--dry-run']);
  const prHash = pr.out.match(new RegExp(`^Prompt current, hash (${HASH.source})$`, 'm'))?.[1];
  expect(prHash).toBeTruthy();
  expect(cardHash).not.toBe(prHash);
  // the same set is used for both targets
  const setLine = (s: string) => s.split('\n').find((l) => l.startsWith('Set '));
  expect(setLine(card.out)).toBe(setLine(pr.out));
});

test('refusals: unknown target, baseline prompt on the card target, CI set, no model', async () => {
  const bogus = benchmark(['--target', 'bogus', '--model', 'opus', '--dry-run']);
  expect(bogus.code).not.toBe(0);
  expect(bogus.out).toContain('--target must be pr-review or card-review');

  const baseline = benchmark([
    '--target',
    'card-review',
    '--prompt',
    'baseline',
    '--model',
    'opus',
    '--dry-run',
  ]);
  expect(baseline.code).not.toBe(0);
  expect(baseline.out).toContain(
    '--prompt baseline is a PR-review prompt; the card-review target has no baseline',
  );

  const ci = benchmark(['--target', 'card-review', '--model', 'opus', '--dry-run'], { CI: '1' });
  expect(ci.code).not.toBe(0);
  expect(ci.out).toContain('the review benchmark never runs in CI (CI is set)');

  const noModel = benchmark(['--target', 'card-review', '--dry-run']);
  expect(noModel.code).not.toBe(0);
  expect(noModel.out).toContain('name the reviewer model(s) with --model');
});
