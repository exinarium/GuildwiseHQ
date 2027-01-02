import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isFastCheck } from '../src/checks/run.ts';
import {
  CONFLICT_FAST_RETURNS_MAX,
  classifyPreMove,
  fastReturnText,
  submodulesStepOf,
} from '../src/devops/conflict-premove.ts';
import { fillSubmodules } from '../src/git/submodule-fill.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { prepareWorktree, submoduleInstallDirs } from '../src/toolchain/prepare-worktree.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

/** GWP-164: the pieces of the conflict pre-move step (offline submodule fill, install folders, classification). */

cleanupTmp();

const spec = {
  mode: 'create' as const,
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: 'x',
  baseBranch: 'main',
  branchName: 'aom/toy-1-x',
};

/** X (the "core") and D (the "cloud") that holds X as a submodule at `core`. */
function twoRepos(): { x: TestRepo; d: TestRepo } {
  const x = makeRepo();
  const d = makeRepo();
  sh(d.clone, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', x.origin, 'core']);
  sh(d.clone, 'git', ['add', '-A']);
  sh(d.clone, 'git', ['commit', '-m', 'add core']);
  sh(d.clone, 'git', ['push', 'origin', 'main']);
  sh(d.clone, 'git', ['config', '--remove-section', 'submodule.core']);
  return { x, d };
}

async function worktreeOf(d: TestRepo): Promise<string> {
  const path = join(tmp(), 'wt');
  await ensureWorktree({ repoPath: d.clone, roots: ['/'], spec, defaultPath: path });
  return path;
}

const opts = { onlyUninitialised: true, skipLfsSmudge: true, timeoutMs: 60_000 };

describe('GWP-164: offline submodule fill', () => {
  it('fills from the registered local clone that already has the pinned commit', async () => {
    const { x, d } = twoRepos();
    const wt = await worktreeOf(d);
    const fills = await fillSubmodules(
      wt,
      {
        findRepo: async (n) => (n === x.remoteNormalized ? { localPath: x.clone } : undefined),
        offline: true,
      },
      opts,
    );
    expect(fills).toMatchObject([{ path: 'core', status: 'filled' }]);
    expect(existsSync(join(wt, 'core', 'README.md'))).toBe(true);
  });

  it('skips, without fetching, when the local clone lacks the pinned commit', async () => {
    const { x, d } = twoRepos();
    // the pinned commit exists only in origin: a fresh clone at an older state lacks it
    const stale = join(tmp(), 'stale');
    sh(tmp(), 'git', ['clone', '-q', x.origin, stale]);
    writeFileSync(join(x.clone, 'NEW.md'), 'new\n');
    sh(x.clone, 'git', ['add', '-A']);
    sh(x.clone, 'git', ['commit', '-m', 'new']);
    sh(x.clone, 'git', ['push', 'origin', 'HEAD:main']);
    sh(join(d.clone, 'core'), 'git', ['pull', '-q', 'origin', 'main']);
    sh(d.clone, 'git', ['commit', '-am', 'bump core']);
    sh(d.clone, 'git', ['push', 'origin', 'main']);
    const wt = await worktreeOf(d);
    const refsBefore = sh(stale, 'git', ['for-each-ref']);
    const fills = await fillSubmodules(
      wt,
      { findRepo: async () => ({ localPath: stale }), offline: true },
      opts,
    );
    expect(fills).toHaveLength(1);
    expect(fills[0]?.status).toBe('skipped');
    expect(fills[0]?.detail).toMatch(/^offline: the pinned commit [0-9a-f]{10} is not in the local clone/);
    expect(sh(stale, 'git', ['for-each-ref'])).toBe(refsBefore);
    expect(readdirSync(join(wt, 'core'))).toEqual([]);
  });

  it('skips, never using the url, when no local clone is registered', async () => {
    const { d } = twoRepos();
    const wt = await worktreeOf(d);
    let retried = false;
    const fills = await fillSubmodules(
      wt,
      {
        findRepo: async () => undefined,
        offline: true,
        httpsRetry: async () => {
          retried = true;
          return undefined;
        },
      },
      opts,
    );
    expect(fills).toMatchObject([
      {
        path: 'core',
        status: 'skipped',
        detail: 'offline: no local clone of this repository is registered on this workstation',
      },
    ]);
    expect(retried).toBe(false);
    expect(readdirSync(join(wt, 'core'))).toEqual([]);
  });
});

describe('GWP-164: submoduleInstallDirs', () => {
  it('a submodule the root pnpm workspace covers gets no own install (Guildwise-Cloud core/)', () => {
    const root = tmp('ws-');
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - \'apps/*\'\n  - core/packages/*\n  - "core/apps/*" # the core\n',
    );
    mkdirSync(join(root, 'core'), { recursive: true });
    writeFileSync(join(root, 'core', 'package.json'), '{}');
    expect(submoduleInstallDirs(root, ['core'])).toEqual([]);
  });

  it('a submodule outside the workspace with its own manifest gets its own install', () => {
    const root = tmp('ws-');
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub', 'package.json'), '{}');
    mkdirSync(join(root, 'bare'), { recursive: true });
    expect(submoduleInstallDirs(root, ['sub', 'bare', '../escape'])).toEqual(['sub']);
  });

  it('npm/yarn workspaces in package.json count as covering', () => {
    const root = tmp('ws-');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: { packages: ['lib/*'] } }));
    mkdirSync(join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'lib', 'package.json'), '{}');
    expect(submoduleInstallDirs(root, ['lib'])).toEqual([]);
  });
});

describe('GWP-164: prepareWorktree extraDirs', () => {
  it('installs each extra folder after the project folder, step names prefixed with the folder', async () => {
    const repo = makeRepo();
    mkdirSync(join(repo.clone, 'sub'), { recursive: true });
    writeFileSync(join(repo.clone, 'sub', 'package.json'), '{}');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'sub']);
    const dirs: string[] = [];
    const r = await prepareWorktree({
      worktree: repo.clone,
      platform: 'linux',
      launch: async (argv) => ({
        cmd: argv[0] as string,
        args: argv.slice(1),
        env: { PATH: process.env.PATH ?? '' },
      }),
      stacks: (dir) => {
        dirs.push(dir);
        return [{ id: 'node', steps: [{ name: 'pnpm install', cmd: 'true', args: [] }] }];
      },
      extraDirs: ['sub', '../nope'],
    });
    expect(dirs).toEqual([repo.clone, join(repo.clone, 'sub')]);
    expect(r.steps.map((s) => s.name)).toEqual(['pnpm install', 'sub: pnpm install', 'dependencies']);
    expect(r.steps[2]).toMatchObject({ status: 'failed', detail: 'the folder "../nope" is not valid' });
  });
});

describe('GWP-164: classifyPreMove', () => {
  const row = (name: string, summary: string) => ({ name, command: name, summary }) as never;

  it('a check that ran and failed refuses; one that could not run does not', () => {
    const c = classifyPreMove(
      {
        blocking: [
          row('lint', 'failed (exit 3) without naming a file'),
          row('typecheck', 'missing tool: spawn tsc ENOENT'),
        ],
        couldNotRun: [{ name: 'typecheck', command: 'typecheck', reason: 'missing tool: spawn tsc ENOENT' }],
      },
      '',
    );
    expect(c.failed.map((f) => f.name)).toEqual(['lint']);
    expect(c.notRun).toEqual([
      { name: 'typecheck', command: 'typecheck', reason: 'missing tool: spawn tsc ENOENT' },
    ]);
    expect(c.refusal).toBe('the checks refused the resolution: lint: failed (exit 3) without naming a file');
  });

  it('when the offline install did not finish, every blocking check counts as could-not-run', () => {
    const c = classifyPreMove(
      { blocking: [row('lint', '2 problems: 2 in other files')], couldNotRun: [] },
      'pnpm install: not in the shared package store',
    );
    expect(c.failed).toEqual([]);
    expect(c.refusal).toBe('');
    expect(c.notRun[0]?.reason).toBe(
      '2 problems: 2 in other files; the dependencies could not be installed offline (pnpm install: not in the shared package store)',
    );
  });

  it('nothing blocking: nothing refused, nothing not run', () => {
    expect(classifyPreMove({ blocking: [], couldNotRun: [] }, '')).toEqual({
      failed: [],
      notRun: [],
      refusal: '',
    });
  });
});

describe('GWP-164: submodulesStepOf', () => {
  it('failed beats skipped; all skipped is skipped; otherwise done with what was not filled', () => {
    expect(
      submodulesStepOf(
        [
          { name: 'a', path: 'a', status: 'failed', detail: 'boom' },
          { name: 'b', path: 'b', status: 'filled' },
        ],
        5,
      ),
    ).toEqual({ name: 'submodules', status: 'failed', detail: 'a: boom', ms: 5 });
    expect(submodulesStepOf([{ name: 'a', path: 'a', status: 'skipped', detail: 'offline' }], 1).status).toBe(
      'skipped',
    );
    expect(
      submodulesStepOf(
        [
          { name: 'a', path: 'a', status: 'filled' },
          { name: 'b', path: 'b', status: 'skipped', detail: 'offline' },
        ],
        1,
      ),
    ).toEqual({ name: 'submodules', status: 'done', detail: 'not filled: b: offline', ms: 1 });
  });
});

describe('GWP-634: format and lint first', () => {
  const suite = (name: string, cmd: string[]) => ({ name, cmd });

  it('isFastCheck: format and lint are fast; typecheck and tests are not', () => {
    expect(isFastCheck(suite('format', ['pnpm', 'format:check']))).toBe(true);
    expect(isFastCheck(suite('lint', ['pnpm', 'lint']))).toBe(true);
    expect(isFastCheck(suite('check', ['biome', 'check', '.']))).toBe(true);
    expect(isFastCheck(suite('style', ['npx', 'eslint', '.']))).toBe(true);
    expect(isFastCheck(suite('py', ['ruff', 'check']))).toBe(true);
    expect(isFastCheck(suite('typecheck', ['pnpm', '-r', 'typecheck']))).toBe(false);
    expect(isFastCheck(suite('types', ['tsc', '--noEmit']))).toBe(false);
    expect(isFastCheck(suite('tests', ['pnpm', 'test']))).toBe(false);
    expect(isFastCheck(suite('images', ['docker', 'compose', 'config']))).toBe(false);
  });

  it('the fast and the slow suites together are every suite, once (nothing is left out)', () => {
    const suites = [
      suite('typecheck', ['pnpm', '-r', 'typecheck']),
      suite('lint', ['pnpm', 'lint']),
      suite('format', ['pnpm', 'format:check']),
      suite('compose', ['docker', 'compose', 'config']),
    ];
    const fast = suites.filter((s) => isFastCheck(s));
    const slow = suites.filter((s) => !isFastCheck(s));
    expect([...fast, ...slow].map((s) => s.name).sort()).toEqual(suites.map((s) => s.name).sort());
    expect(fast.map((s) => s.name)).toEqual(['lint', 'format']);
  });

  it('fastReturnText: the findings, the safe fixes, how to repair and the return count', () => {
    const text = fastReturnText({
      branch: 'guildwise/gwp-1-fix',
      sha: '0123456789abcdef0123456789abcdef01234567',
      target: 'card',
      conflictBranch: 'conflict/GWP-1-a1',
      failed: [
        {
          name: 'lint',
          command: 'pnpm lint',
          summary: 'failed (exit 1): 1 problem',
          introduced: ['src/a.ts:3:1 lint/suspicious/noDoubleEquals: use ==='],
          elsewhere: [],
          fix: 'pnpm format',
        },
      ],
      autoFix: { sha: 'fedcba9876543210fedcba9876543210fedcba98', files: ['src/a.ts'], fixes: 2 },
      returnNo: 2,
    });
    expect(text).toContain('format or lint fails on your resolution 0123456789. No other check was started.');
    expect(text).toContain("Biome's safe fixes to src/a.ts (2 fixes, commit fedcba9876)");
    expect(text).toContain('lint (`pnpm lint`) fails: failed (exit 1): 1 problem');
    expect(text).toContain('src/a.ts:3:1 lint/suspicious/noDoubleEquals: use ===');
    expect(text).toContain('Fix: `pnpm format`');
    expect(text).toContain('on `conflict/GWP-1-a1` (a new commit on top of your resolution)');
    expect(text).toContain('Not resolved: <why>');
    expect(text).toContain(`Return 2 of ${CONFLICT_FAST_RETURNS_MAX}`);
  });

  it('fastReturnText: a working-branch target amends its merge; the output tail stands in when no file is named', () => {
    const text = fastReturnText({
      branch: 'development',
      sha: 'a'.repeat(40),
      target: 'working',
      conflictBranch: 'conflict/development-a1',
      failed: [
        {
          name: 'format',
          command: 'pnpm format:check',
          summary: 'failed (exit 1)',
          introduced: [],
          elsewhere: [],
          tail: ['bad'],
        },
      ],
      returnNo: 1,
    });
    expect(text).toContain('git commit --amend --no-edit');
    expect(text).toContain('  bad');
    expect(text).not.toContain('safe fixes');
  });
});
