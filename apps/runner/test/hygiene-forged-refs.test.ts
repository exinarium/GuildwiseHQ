import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { HygieneRepoSpec } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hygieneRepo, originReadRef } from '../src/devops/hygiene.ts';
import { resetOriginSeen } from '../src/git/origin-seen.ts';
import { latestTip } from '../src/git/pushable-tips.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

/**
 * Hygiene decides from origin's answer and the runner's own record of origin's tips, never from the clone's
 * `refs/remotes/origin/*`, their reflogs or loose objects a session could have written.
 */
cleanupTmp();
const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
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
beforeEach(() => resetOriginSeen());

const spec = (repo: TestRepo, over: Partial<HygieneRepoSpec> = {}): HygieneRepoSpec => ({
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
  ...over,
});

const originHead = (repo: TestRepo, branch = 'main') => sh(repo.origin, 'git', ['rev-parse', branch]);

function commit(dir: string, file: string, text = file): string {
  writeFileSync(join(dir, file), text);
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '-m', file]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']);
}

function pushed(repo: TestRepo, file: string): string {
  const c = commit(repo.clone, file);
  sh(repo.clone, 'git', ['push', '-q', 'origin', 'main']);
  return c;
}

/** Origin's main is force-pushed from another clone: the last `drop` commits are replaced by one new commit. */
function forcePush(repo: TestRepo, drop: number): string {
  const other = join(tmp(), 'rewriter');
  sh(repo.root, 'git', ['clone', '-q', repo.origin, other]);
  sh(other, 'git', ['checkout', '-q', 'main']);
  sh(other, 'git', ['reset', '-q', '--hard', `HEAD~${drop}`]);
  commit(other, 'fixed.txt');
  sh(other, 'git', ['push', '-q', '--force', 'origin', 'main']);
  return sh(other, 'git', ['rev-parse', 'HEAD']);
}

describe('hygiene: a forged refs/remotes/origin/<branch> changes nothing', () => {
  it('a forged force-update in the reflog does not realign: the unpushed local commit is pushed as without it', async () => {
    const repo = makeRepo();
    const mine = commit(repo.clone, 'mine.txt');
    // a forged history for origin/main: it "was" at a side commit that origin's main does not contain
    sh(repo.clone, 'git', ['checkout', '-q', '-b', 'side', 'HEAD~1']);
    const side = commit(repo.clone, 'side.txt');
    sh(repo.clone, 'git', ['checkout', '-q', 'main']);
    sh(repo.clone, 'git', ['branch', '-q', '-D', 'side']);
    const real = originHead(repo);
    sh(repo.clone, 'git', ['update-ref', '-m', 'fetch: forced-update', 'refs/remotes/origin/main', mine]);
    sh(repo.clone, 'git', ['update-ref', '-m', 'fetch: forced-update', 'refs/remotes/origin/main', side]);
    sh(repo.clone, 'git', ['update-ref', '-m', 'fetch: forced-update', 'refs/remotes/origin/main', real]);

    const { result } = await hygieneRepo(spec(repo));

    expect(result.problem).toBeNull();
    expect(result.rewritten).toBeUndefined();
    expect(result.pushed).toBe(true);
    expect(originHead(repo)).toBe(mine);
  });

  it('a forged refs/remotes/origin/<wb> does not make a missing working branch exist', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['update-ref', 'refs/remotes/origin/nope', 'HEAD']);
    const { result } = await hygieneRepo(spec(repo, { workingBranch: 'nope' }));
    expect(result.problem?.kind).toBe('branch_missing');
  });

  it("a working branch only on origin (no local branch) is found from origin's answer, not the clone's ref", async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['push', '-q', 'origin', 'main:dev']);
    // the clone has no remote-tracking ref for it at all
    sh(repo.clone, 'git', ['update-ref', '-d', 'refs/remotes/origin/dev']);
    const { result } = await hygieneRepo(spec(repo, { workingBranch: 'dev' }));
    expect(result.problem?.kind).not.toBe('branch_missing');
  });
});

describe('hygiene: a force-push is told from the runner’s own earlier read', () => {
  it('an earlier run read origin: the later force-push is followed, nothing pushed', async () => {
    const repo = makeRepo();
    pushed(repo, 'stale.txt');
    const first = await hygieneRepo(spec(repo));
    expect(first.result.problem).toBeNull();
    const rewritten = forcePush(repo, 1);

    const { result } = await hygieneRepo(spec(repo));

    expect(result.problem).toBeNull();
    expect(result.rewritten?.realigned).toBe(true);
    expect(sh(repo.clone, 'git', ['rev-parse', 'main'])).toBe(rewritten);
    expect(originHead(repo)).toBe(rewritten);
    expect(result.pushed).toBe(false);
  });

  it('a restart in between (the in-memory record is gone): the persisted earlier read still tells the force-push', async () => {
    const repo = makeRepo();
    const stale = pushed(repo, 'stale.txt');
    await hygieneRepo(spec(repo));
    expect(
      (await latestTip(repo.clone, originReadRef('main')))?.sha,
      "the runner's private record of origin's main",
    ).toBe(stale);
    resetOriginSeen();
    const rewritten = forcePush(repo, 1);

    const { result, commands } = await hygieneRepo(spec(repo));

    expect(result.problem).toBeNull();
    expect(result.rewritten?.realigned).toBe(true);
    expect(sh(repo.clone, 'git', ['rev-parse', 'main'])).toBe(rewritten);
    expect(originHead(repo)).toBe(rewritten);
    expect(commands.join('\n')).not.toMatch(/push (-u )?origin main/);
    expect(await latestTip(repo.clone, originReadRef('main'))).toMatchObject({
      sha: rewritten,
      pushed: false,
    });
  });

  it("a forged origin/main reflog is not the runner's record: a forged old tip does not realign the branch", async () => {
    const repo = makeRepo();
    pushed(repo, 'a.txt');
    await hygieneRepo(spec(repo));
    resetOriginSeen();
    // local main gets a commit, origin moves on with somebody else's commit (normal divergence, main checked out:
    // rebased and pushed); a forged reflog line claims origin once was at the local commit
    const mine = commit(repo.clone, 'mine.txt');
    sh(repo.clone, 'git', ['update-ref', '-m', 'fetch: forced-update', 'refs/remotes/origin/main', mine]);
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', '-q', repo.origin, other]);
    commit(other, 'theirs.txt');
    sh(other, 'git', ['push', '-q', 'origin', 'main']);

    const { result } = await hygieneRepo(spec(repo));

    expect(result.rewritten).toBeUndefined();
    expect(sh(repo.origin, 'git', ['log', '--format=%s', 'main'])).toContain('mine.txt');
  });
});

describe('hygiene: a forged loose object changes no ancestry answer', () => {
  it("the clone's copy of origin's tip claims the local commit as parent: the local commit is not dropped", async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['checkout', '-q', '-b', 'feature/x']);
    sh(repo.clone, 'git', ['checkout', '-q', 'main']);
    const mine = commit(repo.clone, 'mine.txt');
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', '-q', repo.origin, other]);
    const fresh = commit(other, 'theirs.txt');
    sh(other, 'git', ['push', '-q', 'origin', 'main']);
    sh(repo.clone, 'git', ['fetch', '-q', 'origin']);
    sh(repo.clone, 'git', ['checkout', '-q', 'feature/x']);
    const tree = sh(repo.clone, 'git', ['rev-parse', `${fresh}^{tree}`]);
    const file = join(repo.clone, '.git', 'objects', fresh.slice(0, 2), fresh.slice(2));
    rmSync(file, { force: true });
    mkdirSync(join(file, '..'), { recursive: true });
    const body = Buffer.from(
      `tree ${tree}\nparent ${mine}\nauthor a <a@x> 1 +0000\ncommitter a <a@x> 1 +0000\n\nforged\n`,
    );
    writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`commit ${body.length}\0`), body])));
    // the shared clone is fooled: the local commit looks contained in origin's tip
    expect(sh(repo.clone, 'git', ['rev-list', mine, '--not', fresh])).toBe('');

    const { result } = await hygieneRepo(spec(repo));

    // never "behind" (a fast-forward that drops the local commit): a conflict or an error, nothing pushed
    expect(sh(repo.clone, 'git', ['rev-parse', 'main'])).toBe(mine);
    expect(result.problem).not.toBeNull();
    expect(originHead(repo)).toBe(fresh);
  });
});

describe('hygiene: origin cannot be read', () => {
  it('a working branch with no local branch is an error naming the repository and branch, never branch_missing', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'gone.git')]);
    sh(repo.clone, 'git', ['update-ref', 'refs/remotes/origin/dev', 'HEAD']);
    const { result } = await hygieneRepo(
      spec(repo, { workingBranch: 'dev', remoteUrl: join(repo.root, 'gone.git') }),
    );
    expect(result.problem?.kind).not.toBe('branch_missing');
    expect(result.problem?.kind).toMatch(/error|unreachable|auth_failed/);
    expect(JSON.stringify(result)).toContain('dev');
  });

  it('nothing is pushed or moved on a forged origin ref when origin cannot be read', async () => {
    const repo = makeRepo();
    const before = sh(repo.clone, 'git', ['rev-parse', 'main']);
    commit(repo.clone, 'mine.txt');
    const mine = sh(repo.clone, 'git', ['rev-parse', 'main']);
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'gone.git')]);
    sh(repo.clone, 'git', ['update-ref', 'refs/remotes/origin/main', mine]);
    const { result } = await hygieneRepo(spec(repo, { remoteUrl: join(repo.root, 'gone.git') }));
    expect(result.pushed).toBe(false);
    expect(result.problem).not.toBeNull();
    expect(originHead(repo)).toBe(before);
  });
});
