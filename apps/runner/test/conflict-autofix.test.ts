import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckLaunch } from '../src/checks/run.ts';
import {
  AUTOFIX_COMMIT_MESSAGE,
  applySafeFixes,
  biomeFixPlans,
  type FixPlan,
} from '../src/devops/conflict-autofix.ts';
import { resolutionOwnPaths } from '../src/git/conflict-checks.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';

/** GWP-634: Biome's safe fixes on a conflict resolution, only on the files the merge produced. */

cleanupTmp();

const BIOME = resolve(__dirname, '../../../node_modules/.bin/biome');
const ID = { name: 'Toy Dev', email: 'dev@toy.test' };
const BIOME_JSON = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2 },
  javascript: { formatter: { quoteStyle: 'single' } },
  linter: { enabled: true, rules: { recommended: true } },
  assist: { actions: { source: { organizeImports: 'on' } } },
});
const SUITES = [{ name: 'lint', cwd: '.', cmd: ['pnpm', 'exec', 'biome', 'check', '.'] }];

const commitAll = (dir: string, msg: string) => {
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '-m', msg]);
};
const rev = (dir: string, r = 'HEAD') => sh(dir, 'git', ['rev-parse', r]).trim();

/**
 * A card branch merged with main, two files in conflict, resolved:
 * - a.ts: the resolution leaves two imports out of order (safe fix);
 * - c.ts: the resolution uses `==` (an unsafe-only fix), already formatted;
 * - b.ts: main alone changed it, with imports out of order (not the resolution's: never touched).
 */
function mergedRepo(): { dir: string; head: string; candidate: string } {
  const dir = tmp();
  sh(dir, 'git', ['init', '-q', '-b', 'main']);
  sh(dir, 'git', ['config', 'user.name', ID.name]);
  sh(dir, 'git', ['config', 'user.email', ID.email]);
  writeFileSync(join(dir, 'biome.json'), BIOME_JSON);
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'b.ts'), 'export const b = 1;\n');
  writeFileSync(join(dir, 'c.ts'), 'export const c = 1;\n');
  writeFileSync(join(dir, 'd.ts'), 'export const d = 1;\n');
  commitAll(dir, 'base');
  sh(dir, 'git', ['checkout', '-q', '-b', 'card']);
  writeFileSync(join(dir, 'a.ts'), "import { y } from './y';\nexport const a = y;\n");
  writeFileSync(join(dir, 'c.ts'), 'export const c = 2;\n');
  commitAll(dir, 'card');
  sh(dir, 'git', ['checkout', '-q', 'main']);
  writeFileSync(join(dir, 'a.ts'), "import { x } from './x';\nexport const a = x;\n");
  writeFileSync(join(dir, 'c.ts'), 'export const c = 3;\n');
  writeFileSync(
    join(dir, 'b.ts'),
    "import { z } from './z';\nimport { w } from './w';\nexport const b = w + z;\n",
  );
  commitAll(dir, 'main');
  sh(dir, 'git', ['checkout', '-q', 'card']);
  const head = rev(dir);
  try {
    sh(dir, 'git', ['merge', '-q', 'main']);
  } catch {
    // conflicted, as intended
  }
  writeFileSync(
    join(dir, 'a.ts'),
    "import { y } from './y';\nimport { x } from './x';\nexport const a = x + y;\n",
  );
  writeFileSync(join(dir, 'c.ts'), 'export function c(v: number) {\n  return v == 1;\n}\n');
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '--no-edit']);
  sh(dir, 'git', ['checkout', '-q', '--detach']);
  return { dir, head, candidate: rev(dir) };
}

const plainLaunch = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { ...(process.env as Record<string, string>) },
});
const withBin = (plans: FixPlan[], bin = BIOME): FixPlan[] =>
  plans.map((p) => ({ ...p, argv: [bin, ...p.argv.slice(1)] }));

describe('resolutionOwnPaths', () => {
  it('holds only the files that differ from the head and from the merged-in parent', async () => {
    const { dir, head, candidate } = mergedRepo();
    expect(await resolutionOwnPaths(dir, head, candidate)).toEqual(['a.ts', 'c.ts']);
  });

  it('is empty without a merge commit, and leaves out deletions and symlinks', async () => {
    const { dir, head, candidate } = mergedRepo();
    sh(dir, 'git', ['checkout', '-q', candidate]);
    sh(dir, 'git', ['rm', '-q', 'd.ts']);
    sh(dir, 'git', ['mv', 'a.ts', 'a2.ts']);
    sh(dir, 'ln', ['-s', 'c.ts', 'link.ts']);
    commitAll(dir, 'after the merge');
    const after = rev(dir);
    // no merge between the candidate and this commit
    expect(await resolutionOwnPaths(dir, candidate, after)).toEqual([]);
    // the files the merge chain produced: c.ts (a.ts moved; d.ts deleted; link.ts is a symlink)
    expect(await resolutionOwnPaths(dir, head, after)).toEqual(['a2.ts', 'c.ts']);
  });
});

describe('biomeFixPlans', () => {
  it('plans one Biome run per folder with biome.json, safe fixes only', () => {
    const { dir } = mergedRepo();
    const plans = biomeFixPlans(dir, [...SUITES, ...SUITES], ['a.ts', 'c.ts']);
    expect(plans).toHaveLength(1);
    expect(plans[0]?.files).toEqual(['a.ts', 'c.ts']);
    expect(plans[0]?.argv.slice(1)).toEqual([
      'check',
      '--write',
      '--no-errors-on-unmatched',
      '--files-ignore-unknown=true',
      '--colors=off',
      'a.ts',
      'c.ts',
    ]);
    expect(plans[0]?.argv.some((a) => /unsafe/.test(a))).toBe(false);
  });

  it('plans a Biome run for a package script that runs Biome (pnpm lint, npm run lint, yarn lint), never the script', () => {
    const { dir } = mergedRepo();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'biome check .' } }));
    for (const cmd of [
      ['pnpm', 'lint', '--max-diagnostics=none', '--diagnostic-level=error'],
      ['pnpm', '-r', '--if-present', 'lint'],
      ['npm', 'run', 'lint'],
      ['yarn', 'lint'],
    ]) {
      const plans = biomeFixPlans(dir, [{ cwd: '.', cmd }], ['a.ts']);
      expect(plans, cmd.join(' ')).toHaveLength(1);
      expect(plans[0]?.argv[0]).toMatch(/biome$/);
      expect(plans[0]?.argv.slice(1, 3)).toEqual(['check', '--write']);
      expect(plans[0]?.argv).not.toContain('lint');
    }
  });

  it('plans nothing for a package script that does not run Biome, or a script that is missing', () => {
    const { dir } = mergedRepo();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'eslint .' } }));
    expect(biomeFixPlans(dir, [{ cwd: '.', cmd: ['pnpm', 'lint'] }], ['a.ts'])).toEqual([]);
    expect(biomeFixPlans(dir, [{ cwd: '.', cmd: ['pnpm', 'format:check'] }], ['a.ts'])).toEqual([]);
  });

  it('a non-Biome suite in a folder does not hide the Biome suite of the same folder', () => {
    const { dir } = mergedRepo();
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', lint: 'biome check .' } }),
    );
    const suites = [
      { cwd: '.', cmd: ['pnpm', 'typecheck'] },
      { cwd: '.', cmd: ['pnpm', 'lint'] },
    ];
    expect(biomeFixPlans(dir, suites, ['a.ts'])).toHaveLength(1);
  });

  it('plans nothing without a Biome check, a biome.json or files', () => {
    const { dir } = mergedRepo();
    expect(biomeFixPlans(dir, [{ cwd: '.', cmd: ['eslint', '.'] }], ['a.ts'])).toEqual([]);
    expect(biomeFixPlans(dir, SUITES, [])).toEqual([]);
    expect(biomeFixPlans(dir, [{ cwd: 'sub', cmd: ['biome', 'check'] }], ['a.ts'])).toEqual([]);
  });
});

describe('applySafeFixes', () => {
  it('sorts the imports of a resolution file in a separate commit; unsafe fixes and other files stay as they are', async () => {
    const { dir, candidate } = mergedRepo();
    const scope = ['a.ts', 'c.ts'];
    const c0 = readFileSync(join(dir, 'c.ts'), 'utf8');
    const b0 = readFileSync(join(dir, 'b.ts'), 'utf8');
    const r = await applySafeFixes({
      worktree: dir,
      candidate,
      scope,
      plans: withBin(biomeFixPlans(dir, SUITES, scope)),
      launch: plainLaunch,
      identity: ID,
      signOff: true,
    });
    expect(r.kind).toBe('fixed');
    if (r.kind !== 'fixed') return;
    expect(r.files).toEqual(['a.ts']);
    expect(r.fixes).toBeGreaterThan(0);
    expect(r.outsideRestored).toEqual([]);
    expect(rev(dir, `${r.sha}^`)).toBe(candidate);
    expect(sh(dir, 'git', ['diff', '--name-only', candidate, r.sha]).trim()).toBe('a.ts');
    expect(sh(dir, 'git', ['show', `${r.sha}:a.ts`])).toMatch(/import \{ x \}[\s\S]*import \{ y \}/);
    const msg = sh(dir, 'git', ['log', '-1', '--format=%B', r.sha]);
    expect(msg.startsWith(AUTOFIX_COMMIT_MESSAGE)).toBe(true);
    expect(msg).toMatch(/Signed-off-by: Toy Dev <dev@toy\.test>/);
    expect(sh(dir, 'git', ['log', '-1', '--format=%an %ae', r.sha]).trim()).toBe('Toy Dev dev@toy.test');
    expect(readFileSync(join(dir, 'c.ts'), 'utf8')).toBe(c0);
    expect(readFileSync(join(dir, 'b.ts'), 'utf8')).toBe(b0);
  }, 60_000);

  it('fixes the import order when the lint check is a package script (pnpm lint -> biome check .)', async () => {
    const { dir, candidate } = mergedRepo();
    // the package.json is committed with the resolution, as in a repository whose lint check is `pnpm lint`
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'biome check .' } }));
    sh(dir, 'git', ['add', 'package.json']);
    sh(dir, 'git', ['commit', '-q', '--amend', '--no-edit']);
    const tip = rev(dir);
    const scope = ['a.ts', 'c.ts'];
    const suites = [
      { cwd: '.', cmd: ['pnpm', 'lint', '--max-diagnostics=none', '--diagnostic-level=error'] },
    ];
    const r = await applySafeFixes({
      worktree: dir,
      candidate: tip,
      scope,
      plans: withBin(biomeFixPlans(dir, suites, scope)),
      launch: plainLaunch,
      identity: ID,
      signOff: true,
    });
    expect(candidate).not.toBe(tip);
    expect(r.kind).toBe('fixed');
    if (r.kind !== 'fixed') return;
    expect(r.files).toEqual(['a.ts']);
    expect(rev(dir, `${r.sha}^`)).toBe(tip);
    expect(sh(dir, 'git', ['diff', '--name-only', tip, r.sha]).trim()).toBe('a.ts');
    expect(sh(dir, 'git', ['show', `${r.sha}:a.ts`])).toMatch(/import \{ x \}[\s\S]*import \{ y \}/);
  }, 60_000);

  it('an unsafe-only problem in a resolution file and a lint issue in an untouched file: nothing changes', async () => {
    const { dir, candidate } = mergedRepo();
    const scope = ['c.ts'];
    const r = await applySafeFixes({
      worktree: dir,
      candidate,
      scope,
      plans: withBin(biomeFixPlans(dir, SUITES, scope)),
      launch: plainLaunch,
      identity: ID,
      signOff: false,
    });
    expect(r).toEqual({ kind: 'unchanged' });
    expect(rev(dir)).toBe(candidate);
    expect(sh(dir, 'git', ['status', '--porcelain']).trim()).toBe('');
  }, 60_000);

  it('restores a file the fixer changed outside the scope and never commits it', async () => {
    const { dir, candidate } = mergedRepo();
    const r = await applySafeFixes({
      worktree: dir,
      candidate,
      scope: ['c.ts'],
      plans: [{ cwd: dir, files: ['b.ts'], argv: [BIOME, 'check', '--write', '--colors=off', 'b.ts'] }],
      launch: plainLaunch,
      identity: ID,
      signOff: false,
    });
    expect(r).toEqual({ kind: 'unchanged' });
    expect(sh(dir, 'git', ['status', '--porcelain']).trim()).toBe('');
  }, 60_000);

  it('a missing linter, a crash or a timeout fails the fix step', async () => {
    const { dir, candidate } = mergedRepo();
    const base = {
      worktree: dir,
      candidate,
      scope: ['a.ts'],
      launch: plainLaunch,
      identity: ID,
      signOff: false,
    };
    const plan = (argv: string[]): FixPlan[] => [{ cwd: dir, files: ['a.ts'], argv }];
    const missing = await applySafeFixes({ ...base, plans: plan([join(dir, 'no-biome-here'), 'check']) });
    expect(missing).toMatchObject({ kind: 'failed' });
    expect(missing.kind === 'failed' && missing.reason).toMatch(/the linter is missing/);
    const crash = await applySafeFixes({ ...base, plans: plan(['sh', '-c', 'echo boom; exit 2']) });
    expect(crash).toMatchObject({ kind: 'failed' });
    expect(crash.kind === 'failed' && crash.reason).toMatch(/exited with 2: boom/);
    const slow = await applySafeFixes({ ...base, plans: plan(['sh', '-c', 'sleep 5']), timeoutMs: 200 });
    expect(slow).toMatchObject({ kind: 'failed' });
    expect(slow.kind === 'failed' && slow.reason).toMatch(/timed out/);
    expect(rev(dir)).toBe(candidate);
  }, 60_000);

  it('skips without a plan', async () => {
    const { dir, candidate } = mergedRepo();
    expect(
      await applySafeFixes({
        worktree: dir,
        candidate,
        scope: [],
        plans: [],
        launch: plainLaunch,
        identity: ID,
        signOff: false,
      }),
    ).toMatchObject({ kind: 'skipped' });
  });
});
