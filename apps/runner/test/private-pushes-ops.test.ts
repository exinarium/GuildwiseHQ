import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  BranchCheckMergedPayload,
  HygieneRepoSpec,
  ReleasePublishPayload,
  RepoBumpSubmodulePayload,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hygieneRepo } from '../src/devops/hygiene.ts';
import { MemoryTokenStore } from '../src/forge/index.ts';
import type { ForgeEnv } from '../src/forge/types.ts';
import {
  casCreateRef,
  casLocalRef,
  gitIn,
  ingest,
  setMergeRepoRoot,
  withMergeRepo,
} from '../src/git/merge-repo.ts';
import { checkBranchMerged } from '../src/git/merged.ts';
import { publishRelease } from '../src/git/release-publish.ts';
import { bumpSubmodule } from '../src/git/submodule-pin.ts';
import type { ExecResult, Executor } from '../src/toolchain/exec.ts';
import {
  addAlternates,
  cleanupTmp,
  forgeBlob,
  forgeTreeWithEvilEntry,
  makeRepo,
  sh,
  type TestRepo,
  tmp,
} from './helpers.ts';

cleanupTmp();

const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const INJECTED = 'INJECTED-BY-A-WRITER';
const saved: Record<string, string | undefined> = {};
const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
  GIT_CONFIG_NOSYSTEM: '1',
};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const mergeRoot = (): string => {
  const d = mkdtempSync(join(tmp(), 'mroot-'));
  setMergeRepoRoot(d);
  return d;
};
/** No private repository under `root` has an alternates file. */
const noAlternates = (root: string) => {
  const repos = readdirSync(root).filter((n) => n.endsWith('.git'));
  expect(repos.length).toBeGreaterThan(0);
  for (const d of repos) expect(existsSync(join(root, d, 'objects', 'info', 'alternates'))).toBe(false);
};
/** Whether any file of `branch` on origin holds the forged text. */
const originHolds = (origin: string, branch: string, text: string): boolean => {
  try {
    execFileSync('git', ['grep', '-q', text, branch], { cwd: origin, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
/** Whether the tree of `branch` on origin has the entry a forged tree would add. */
const originHasEvil = (origin: string, branch: string): boolean =>
  sh(origin, 'git', ['ls-tree', '-r', '--name-only', branch]).split('\n').includes('zzz-evil');
const blobId = (clone: string, spec: string) => sh(clone, 'git', ['rev-parse', spec]);
const emptyDir = () => tmp('alt-');

// ------------------------------------------------------------------------------------------------ release merge-back

const CHANGELOG = `# Changelog

## [Unreleased]

## [1.4.0] - 2026-11-01

Runner 0.1.63.

## [1.3.0] - 2026-10-20

- Old.
`;
function put(clone: string, path: string, text: string, message: string) {
  mkdirSync(dirname(join(clone, path)), { recursive: true });
  writeFileSync(join(clone, path), text);
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '-m', message]);
}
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

/** main (tagged v1.3.0) and develop with the release commit and one more commit on develop, all pushed. */
function releaseSetup() {
  const repo = makeRepo();
  put(repo.clone, 'CHANGELOG.md', CHANGELOG.replace('## [1.4.0]', '## [1.3.0-x]'), 'docs: changelog');
  sh(repo.clone, 'git', ['tag', '-a', 'v1.3.0', '-m', 'Guildwise HQ 1.3.0']);
  sh(repo.clone, 'git', ['push', 'origin', 'main', '--tags']);
  sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
  put(repo.clone, 'feature.txt', 'x', 'feat: thing');
  put(repo.clone, 'CHANGELOG.md', CHANGELOG, 'chore(release): 1.4.0');
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
  const R = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
  // develop moves on, so the merge-back is a real merge commit
  put(repo.clone, 'other.txt', 'other', 'feat: other on develop');
  sh(repo.clone, 'git', ['push', 'origin', 'develop']);
  sh(repo.clone, 'git', ['checkout', 'main']);
  return { repo, R };
}
const publish = (s: ReturnType<typeof releaseSetup>) =>
  publishRelease({
    payload: {
      shipId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
      projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
      repoId: U,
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
    } satisfies ReleasePublishPayload,
    repoPath: s.repo.clone,
    integrationDir: tmp('aom-integration-'),
    forgeEnv,
  });

describe('D1 part 3: release merge-back reads only the private repository', () => {
  it('a forged root tree of the merged main under origin’s id never reaches develop through the merge', async () => {
    mergeRoot();
    const s = releaseSetup();
    // the release PR was merged by someone else, with a main-only change, so M differs from R and develop (D)
    const other = join(tmp('aom-other-'), 'c');
    sh(dirname(other), 'git', ['clone', s.repo.origin, other]);
    sh(other, 'git', ['checkout', 'main']);
    put(other, 'main-only.txt', 'm', 'chore: main only');
    sh(other, 'git', ['merge', '--no-ff', '-m', 'Merge pull request #7', s.R]);
    sh(other, 'git', ['push', 'origin', 'main']);
    sh(s.repo.clone, 'git', ['fetch', 'origin']);
    forgeTreeWithEvilEntry(s.repo.clone, sh(s.repo.clone, 'git', ['rev-parse', 'origin/main^{tree}']));
    const r = await publish(s);
    expect(r.mergeBack?.state).toBe('merged');
    expect(originHasEvil(s.repo.origin, 'develop')).toBe(false);
    expect(originHasEvil(s.repo.origin, 'main')).toBe(false);
  }, 120_000);

  it('a stale tag left in the private repository by an earlier attempt does not block the next publish', async () => {
    mergeRoot();
    const s = releaseSetup();
    await withMergeRepo(s.repo.clone, async (mr) => {
      expect((await ingest(mr, s.R, { what: 'the release commit' })).ok).toBe(true);
      await gitIn(mr, ['tag', '-a', 'v1.4.0', '-m', 'stale', s.R]);
    });
    expect(sh(s.repo.clone, 'git', ['tag', '--list', 'v1.4.0'])).toBe('');
    const r = await publish(s);
    expect(r).toMatchObject({ ok: true, stage: 'done' });
    expect(sh(s.repo.origin, 'git', ['tag', '--list', 'v1.4.0'])).toBe('v1.4.0');
    expect(sh(s.repo.clone, 'git', ['tag', '--list', 'v1.4.0'])).toBe('v1.4.0');
  }, 120_000);

  it('objects/info/alternates in the shared clone have no effect and the private repository has none', async () => {
    const root = mergeRoot();
    const s = releaseSetup();
    addAlternates(s.repo.clone, emptyDir());
    const r = await publish(s);
    expect(r).toMatchObject({ ok: true, stage: 'done' });
    expect(r.mergeBack?.state).toBe('merged');
    noAlternates(root);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------- submodule pin

const OLD_PIN = '1'.repeat(40);
const NEW_PIN = 'a'.repeat(40);
const SUB_URL = 'git@github.com:acme/core.git';
function deployRepo(): TestRepo {
  const repo = makeRepo();
  writeFileSync(join(repo.clone, '.gitmodules'), `[submodule "core"]\n\tpath = core\n\turl = ${SUB_URL}\n`);
  sh(repo.clone, 'git', ['add', '.gitmodules']);
  sh(repo.clone, 'git', ['update-index', '--add', '--cacheinfo', `160000,${OLD_PIN},core`]);
  sh(repo.clone, 'git', ['commit', '-m', 'add the core submodule']);
  mkdirSync(join(repo.clone, 'core'));
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  return repo;
}
const pin = (repo: TestRepo) =>
  bumpSubmodule({
    payload: {
      projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
      repoId: U,
      remoteUrlNormalized: repo.remoteNormalized,
      workingBranch: 'main',
      submoduleRemoteUrlNormalized: 'github.com/acme/core',
      commit: NEW_PIN,
      commitAs: { name: 'Pat Owner', email: 'pat@example.test' },
    } satisfies RepoBumpSubmodulePayload,
    repoPath: repo.clone,
    integrationDir: tmp('pin-int-'),
  });
const pinOnOrigin = (repo: TestRepo) =>
  sh(repo.origin, 'git', ['ls-tree', 'refs/heads/main', '--', 'core']).split(/\s+/)[2];

describe('D1 part 3: the submodule pin reads only the private repository', () => {
  it('a forged root tree under origin’s id never reaches origin through the pin commit', async () => {
    mergeRoot();
    const repo = deployRepo();
    forgeTreeWithEvilEntry(repo.clone, sh(repo.clone, 'git', ['rev-parse', 'main^{tree}']));
    expect(await pin(repo)).toMatchObject({ ok: true });
    expect(pinOnOrigin(repo)).toBe(NEW_PIN);
    expect(originHasEvil(repo.origin, 'main')).toBe(false);
  }, 120_000);

  it('objects/info/alternates in the shared clone have no effect and the private repository has none', async () => {
    const root = mergeRoot();
    const repo = deployRepo();
    addAlternates(repo.clone, emptyDir());
    expect(await pin(repo)).toMatchObject({ ok: true, path: 'core' });
    expect(pinOnOrigin(repo)).toBe(NEW_PIN);
    noAlternates(root);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------- hygiene

const hygieneSpec = (repo: TestRepo): HygieneRepoSpec => ({
  repoId: U,
  projectId: U,
  projectKey: 'TOY',
  projectName: 'Toy',
  name: 'toy',
  localPath: repo.clone,
  remoteUrl: repo.origin,
  workingBranch: 'main',
  branchSource: 'repo',
  branchPrefix: 'aom/',
  finishedBranches: [],
  mainBranch: null,
  finishedCards: [],
});
function localWork(repo: TestRepo) {
  writeFileSync(join(repo.clone, 'a.txt'), 'real work');
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'local work']);
}

describe('D1 part 3: the hygiene push reads only the private repository', () => {
  it('a forged root tree of origin’s tip never reaches origin through the rebase of a local commit', async () => {
    mergeRoot();
    const repo = makeRepo();
    localWork(repo);
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', repo.origin, other]);
    writeFileSync(join(other, 'theirs.txt'), 'x');
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-m', 'theirs']);
    sh(other, 'git', ['push', 'origin', 'main']);
    sh(repo.clone, 'git', ['fetch', 'origin']);
    forgeTreeWithEvilEntry(repo.clone, sh(repo.clone, 'git', ['rev-parse', 'origin/main^{tree}']));
    await hygieneRepo(hygieneSpec(repo));
    expect(originHasEvil(repo.origin, 'main')).toBe(false);
  }, 120_000);

  it('objects/info/alternates in the shared clone have no effect and the private repository has none', async () => {
    const root = mergeRoot();
    const repo = makeRepo();
    localWork(repo);
    addAlternates(repo.clone, emptyDir());
    const { result } = await hygieneRepo(hygieneSpec(repo));
    expect(result.pushed).toBe(true);
    expect(sh(repo.origin, 'git', ['rev-parse', 'main'])).toBe(sh(repo.clone, 'git', ['rev-parse', 'HEAD']));
    noAlternates(root);
  }, 120_000);

  it('a hygiene rebase that finds the branch moved meanwhile does not move it (compare-and-swap)', async () => {
    const root = mergeRoot();
    const repo = makeRepo();
    localWork(repo);
    // origin moves on: the pull is a rebase of the local commit, made in a private worktree
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', repo.origin, other]);
    writeFileSync(join(other, 'theirs.txt'), 'x');
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-m', 'theirs']);
    sh(other, 'git', ['push', 'origin', 'main']);
    const { result } = await hygieneRepo(hygieneSpec(repo));
    expect(result.problem).toBeNull();
    expect(sh(repo.clone, 'git', ['rev-parse', 'HEAD'])).toBe(sh(repo.origin, 'git', ['rev-parse', 'main']));
    noAlternates(root);
  }, 120_000);
});

// ------------------------------------------------------------------------------------------------- merged-branch check

describe('D1 part 3: the merged-branch check reads only the private repository', () => {
  const payload = (repo: TestRepo): BranchCheckMergedPayload => ({
    cardId: U,
    ref: 'TOY-1',
    repoId: U,
    remoteUrlNormalized: repo.remoteNormalized,
    branchName: 'aom/toy-1-x',
    workingBranch: 'main',
    action: 'push_branch',
  });
  function unmergedCard(repo: TestRepo) {
    sh(repo.clone, 'git', ['checkout', '-b', 'aom/toy-1-x']);
    writeFileSync(join(repo.clone, 'work.txt'), 'work');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'work']);
    sh(repo.clone, 'git', ['push', '-u', 'origin', 'aom/toy-1-x']);
    sh(repo.clone, 'git', ['checkout', 'main']);
  }
  it('a forged object in the shared store cannot make an unmerged branch look merged; nothing is deleted', async () => {
    mergeRoot();
    const repo = makeRepo();
    unmergedCard(repo);
    // the card's blob is replaced in the shared store; the decision must not read it from there
    forgeBlob(repo.clone, blobId(repo.clone, 'aom/toy-1-x:work.txt'), INJECTED);
    const r = await checkBranchMerged({ repoPath: repo.clone, payload: payload(repo) });
    expect(r).toMatchObject({ merged: false, branchDeleted: false, remoteBranchDeleted: false });
    expect(sh(repo.origin, 'git', ['branch', '--list', 'aom/toy-1-x'])).toContain('aom/toy-1-x');
  }, 120_000);

  it('objects/info/alternates in the shared clone have no effect on the check', async () => {
    const root = mergeRoot();
    const repo = makeRepo();
    unmergedCard(repo);
    addAlternates(repo.clone, emptyDir());
    const r = await checkBranchMerged({ repoPath: repo.clone, payload: payload(repo) });
    expect(r.merged).toBe(false);
    noAlternates(root);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------- compare-and-swap of local refs

describe('D1 part 3: local refs in the shared clone move only by compare-and-swap', () => {
  it('casCreateRef refuses a tag that exists already', async () => {
    const repo = makeRepo();
    const head = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    expect(await casCreateRef(repo.clone, 'refs/tags/v9', head, 'test')).toEqual({ ok: true });
    put(repo.clone, 'b.txt', 'b', 'next');
    const next = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const again = await casCreateRef(repo.clone, 'refs/tags/v9', next, 'test');
    expect(again.ok).toBe(false);
    expect(sh(repo.clone, 'git', ['rev-parse', 'refs/tags/v9'])).toBe(head);
  });

  it('casLocalRef refuses a branch that moved since the operation began, and one the result does not descend from', async () => {
    mergeRoot();
    const repo = makeRepo();
    const base = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    sh(repo.clone, 'git', ['branch', 'work', base]);
    // the result: a commit on top of base
    put(repo.clone, 'c.txt', 'c', 'result');
    const result = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    sh(repo.clone, 'git', ['checkout', '-q', 'work']);
    sh(repo.clone, 'git', ['checkout', '-q', 'main']);
    await withMergeRepo(repo.clone, async (mr) => {
      // the branch moved to something else meanwhile
      sh(repo.clone, 'git', ['update-ref', 'refs/heads/work', result]);
      const moved = await casLocalRef(mr, 'work', result, base, 'test');
      expect(moved.ok).toBe(false);
      // a result that is not a descendant of the branch tip
      sh(repo.clone, 'git', ['update-ref', 'refs/heads/work', result]);
      const notDescendant = await casLocalRef(mr, 'work', base, result, 'test');
      expect(notDescendant.ok).toBe(false);
      expect(sh(repo.clone, 'git', ['rev-parse', 'refs/heads/work'])).toBe(result);
      // the expected old value and a descendant: it moves
      sh(repo.clone, 'git', ['update-ref', 'refs/heads/work', base]);
      expect(await casLocalRef(mr, 'work', result, base, 'test')).toEqual({ ok: true });
      expect(sh(repo.clone, 'git', ['rev-parse', 'refs/heads/work'])).toBe(result);
    });
  }, 120_000);
});
