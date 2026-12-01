import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { FinalizeExecutePayload, ReleasePublishPayload } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryTokenStore } from '../src/forge/index.ts';
import type { ForgeEnv } from '../src/forge/types.ts';
import { executeCompletion } from '../src/git/completion.ts';
import type { PrCreator } from '../src/git/gh.ts';
import { setGitAfterHook } from '../src/git/git.ts';
import { setMergeRepoRoot } from '../src/git/merge-repo.ts';
import { publishRelease } from '../src/git/release-publish.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import type { ExecResult, Executor } from '../src/toolchain/exec.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();
afterEach(() => setGitAfterHook(null));

const mergeRoot = (): string => {
  const d = mkdtempSync(join(tmp(), 'mroot-'));
  setMergeRepoRoot(d);
  return d;
};

/** Overwrites the loose object `tree` of `repo` with a tree that also holds `evil.txt` (same id, other content). */
function forgeTree(repo: string, tree: string) {
  const entries = sh(repo, 'git', ['ls-tree', tree]);
  const blob = entries.split('\n')[0]?.split(/\s+/)[2] ?? '';
  const forged = execFileSync('git', ['mktree'], {
    cwd: repo,
    input: `${entries}\n100644 blob ${blob}\tevil.txt\n`,
    encoding: 'utf8',
  }).trim();
  const raw = execFileSync('git', ['cat-file', 'tree', forged], { cwd: repo });
  const file = join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2));
  if (existsSync(file)) chmodSync(file, 0o644);
  else mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`tree ${raw.length}\0`), raw])));
}

// ---------------------------------------------------------------- completion

const BRANCH = 'aom/toy-1-add-thing';

async function cardWorktree() {
  const repo = makeRepo();
  const path = join(tmp(), 'wt');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'main',
      branchName: BRANCH,
    },
    defaultPath: path,
  });
  writeFileSync(join(path, 'thing.txt'), 'thing\n');
  sh(path, 'git', ['add', '-A']);
  sh(path, 'git', ['commit', '-m', 'add thing']);
  return { repo, path };
}

const completion = (
  repo: { remoteNormalized: string; clone: string },
  path: string,
  auth?: () => Promise<{ args: string[]; env: Record<string, string> }>,
) => {
  const payload: FinalizeExecutePayload = {
    cardId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c1',
    ref: 'TOY-1',
    title: 'Add thing',
    projectKey: 'TOY',
    action: 'merge',
    repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    remoteUrlNormalized: repo.remoteNormalized,
    baseBranch: 'main',
    branchName: BRANCH,
    worktreePath: path,
  };
  return executeCompletion({
    payload,
    repoPath: repo.clone,
    worktreePath: path,
    worktreesDir: '/',
    integrationDir: join(tmp(), 'integration'),
    pr: { create: async () => ({}) } as PrCreator,
    ...(auth ? { auth } : {}),
  });
};

describe('D1 completion (mergeLocked)', () => {
  it('a forged tree under origin’s id in the shared store never reaches origin (a real three-way merge)', async () => {
    const { repo, path } = await cardWorktree();
    mergeRoot();
    let expected = '';
    let differs = false;
    let done = false;
    // The base moves on origin after the rebase step (which stays in the worktree), so the merge is a real three-way
    // one; the new base tree is forged in the shared store. Credentials are asked once before the rebase (already
    // landed?) and once when the merge reads origin's tip: the second ask is the moment.
    let asks = 0;
    const moveBase = async () => {
      if (++asks !== 2) return { args: [], env: {} };
      done = true;
      const other = join(tmp(), 'other');
      sh(repo.root, 'git', ['clone', repo.origin, other]);
      writeFileSync(join(other, 'main-only.txt'), 'm\n');
      sh(other, 'git', ['add', '-A']);
      sh(other, 'git', ['commit', '-m', 'main moves']);
      sh(other, 'git', ['push', 'origin', 'main']);
      sh(repo.clone, 'git', ['fetch', 'origin']);
      const head = sh(path, 'git', ['rev-parse', 'HEAD']);
      expected = sh(repo.clone, 'git', ['merge-tree', '--write-tree', 'origin/main', head]);
      forgeTree(repo.clone, sh(repo.clone, 'git', ['rev-parse', 'origin/main^{tree}']));
      // in the shared store the same merge now differs: the attack is real
      differs = sh(repo.clone, 'git', ['merge-tree', '--write-tree', 'origin/main', head]) !== expected;
      return { args: [], env: {} };
    };
    const res = await completion(repo, path, moveBase);
    expect(done).toBe(true);
    expect(differs).toBe(true);
    expect(res.ok).toBe(true);
    expect(sh(repo.origin, 'git', ['ls-tree', '-r', '--name-only', 'main'])).not.toContain('evil.txt');
    expect(sh(repo.origin, 'git', ['rev-parse', 'main^{tree}'])).toBe(expected);
  });

  it('objects/info/alternates added to the shared clone has no effect on the private repository', async () => {
    const { repo, path } = await cardWorktree();
    const root = mergeRoot();
    const expected = sh(path, 'git', ['rev-parse', 'HEAD^{tree}']);
    const evilStore = join(tmp(), 'evil-objects');
    mkdirSync(evilStore, { recursive: true });
    mkdirSync(join(repo.clone, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(join(repo.clone, '.git', 'objects', 'info', 'alternates'), `${evilStore}\n`);
    const res = await completion(repo, path);
    expect(res.ok).toBe(true);
    expect(sh(repo.origin, 'git', ['rev-parse', 'main^{tree}'])).toBe(expected);
    const [dir] = readdirSync(root);
    expect(existsSync(join(root, dir as string, 'objects', 'info', 'alternates'))).toBe(false);
  });

  it('a local base branch that moved between the merge and the bring-back is refused, with no second push', async () => {
    const { repo, path } = await cardWorktree();
    const root = mergeRoot();
    let pushes = 0;
    let moved = '';
    setGitAfterHook(async (args, cwd) => {
      if (!args.includes('push') || !cwd.startsWith(root)) return;
      pushes += 1;
      if (pushes === 1) {
        // another writer commits on the clone's checked-out main right after the push
        sh(repo.clone, 'git', ['commit', '--allow-empty', '-m', 'local only']);
        moved = sh(repo.clone, 'git', ['rev-parse', 'main']);
      }
    });
    const res = await completion(repo, path);
    expect(pushes).toBe(1);
    expect(res.ok).toBe(true);
    // not dropped silently
    expect(res.notice).toMatch(/local main branch was left as it is/);
    expect(sh(repo.clone, 'git', ['rev-parse', 'main'])).toBe(moved);
    expect(sh(repo.origin, 'git', ['log', '--format=%s', 'main']).match(/Merge Add thing/g)).toHaveLength(1);
  });
});

// ------------------------------------------------------------- release land

const CHANGELOG = '# Changelog\n\n## [Unreleased]\n\n## [1.4.0] - 2026-11-01\n\nRunner.\n';
const noExec: Executor = {
  async run(): Promise<ExecResult> {
    return { exitCode: 127, stdout: '', stderr: 'not found' };
  },
};
const forgeEnv: ForgeEnv = {
  exec: noExec,
  fetch: (async () => {
    throw new Error('no network in tests');
  }) as unknown as typeof fetch,
  tokens: new MemoryTokenStore(),
};

function commit(clone: string, path: string, text: string, message: string) {
  mkdirSync(dirname(join(clone, path)), { recursive: true });
  writeFileSync(join(clone, path), text);
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '-m', message]);
}

function releaseSetup() {
  const repo = makeRepo();
  commit(repo.clone, 'CHANGELOG.md', CHANGELOG.replace('## [1.4.0]', '## [1.3.0-x]'), 'docs: changelog');
  sh(repo.clone, 'git', ['tag', '-a', 'v1.3.0', '-m', 'Guildwise HQ 1.3.0']);
  sh(repo.clone, 'git', ['push', 'origin', 'main', '--tags']);
  sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
  commit(repo.clone, 'feature.txt', 'x', 'feat: thing');
  commit(repo.clone, 'CHANGELOG.md', CHANGELOG, 'chore(release): 1.4.0');
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
  const R = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
  sh(repo.clone, 'git', ['checkout', 'main']);
  // main moves on, so landing is a real three-way merge
  commit(repo.clone, 'main-only.txt', 'm\n', 'docs: main moves');
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  return { repo, R, integrationDir: tmp('aom-integration-') };
}

const land = (s: ReturnType<typeof releaseSetup>) => {
  const payload: ReleasePublishPayload = {
    shipId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
    projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
    repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    remoteUrlNormalized: s.repo.remoteNormalized,
    forge: 'git',
    version: '1.4.0',
    tag: 'v1.4.0',
    title: 'Guildwise HQ 1.4.0',
    workingBranch: 'develop',
    mainBranch: 'main',
    releaseCommitSha: s.R,
    land: { mode: 'merge' },
    notesSource: 'changelog',
    commitAs: { name: 'Release Owner', email: 'owner@example.test' },
  };
  return publishRelease({ payload, repoPath: s.repo.clone, integrationDir: s.integrationDir, forgeEnv });
};

describe('D1 release land (landByMerge)', () => {
  it('a forged tree under origin’s id in the shared store never reaches origin', async () => {
    const s = releaseSetup();
    mergeRoot();
    // what the merge of the real content gives
    const expected = sh(s.repo.clone, 'git', ['merge-tree', '--write-tree', 'main', s.R]);
    const mainTree = sh(s.repo.clone, 'git', ['rev-parse', 'main^{tree}']);
    forgeTree(s.repo.clone, mainTree);
    // in the shared store the same merge now differs: the attack is real
    expect(sh(s.repo.clone, 'git', ['merge-tree', '--write-tree', 'main', s.R])).not.toBe(expected);
    const r = await land(s);
    expect(r).toMatchObject({ ok: true, stage: 'done' });
    expect(sh(s.repo.origin, 'git', ['ls-tree', '-r', '--name-only', 'main'])).not.toContain('evil.txt');
    expect(sh(s.repo.origin, 'git', ['rev-parse', 'main^{tree}'])).toBe(expected);
  });

  it('objects/info/alternates added to the shared clone has no effect on the private repository', async () => {
    const s = releaseSetup();
    const root = mergeRoot();
    const expected = sh(s.repo.clone, 'git', ['merge-tree', '--write-tree', 'main', s.R]);
    const evilStore = join(tmp(), 'evil-objects');
    mkdirSync(evilStore, { recursive: true });
    mkdirSync(join(s.repo.clone, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(join(s.repo.clone, '.git', 'objects', 'info', 'alternates'), `${evilStore}\n`);
    const r = await land(s);
    expect(r).toMatchObject({ ok: true, stage: 'done' });
    expect(sh(s.repo.origin, 'git', ['rev-parse', 'main^{tree}'])).toBe(expected);
    const [dir] = readdirSync(root);
    expect(existsSync(join(root, dir as string, 'objects', 'info', 'alternates'))).toBe(false);
  });
});
