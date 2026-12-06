import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RepoReleaseFactsPayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { OriginReadError, originRefs } from '../src/git/git.ts';
import { readReleaseFacts } from '../src/git/release-facts.ts';
import { resolveReleaseBase } from '../src/git/release-pr.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';

cleanupTmp();

const rule = {
  name: 'runner',
  paths: ['apps/runner/**'],
  versionFile: 'apps/runner/src/version.ts',
  pattern: "RUNNER_VERSION = '(.*)'",
};
const POINTED_ID = '019e3f6a-7b1c-7a2d-8c3e-0123456789c1';

function commit(clone: string, file: string, text: string, message: string) {
  mkdirSync(dirname(join(clone, file)), { recursive: true });
  writeFileSync(join(clone, file), text);
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '-m', message]);
}

const payload = (
  repo: { remoteNormalized: string },
  over: Partial<RepoReleaseFactsPayload> = {},
): RepoReleaseFactsPayload => ({
  requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
  projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: repo.remoteNormalized,
  head: 'develop',
  components: [rule],
  ...over,
});

/** origin/HEAD of the clone forged to `refs/remotes/origin/<to>` (made at `sha` when it does not exist). */
function forgeOriginHead(clone: string, to: string, sha?: string) {
  if (sha) sh(clone, 'git', ['update-ref', `refs/remotes/origin/${to}`, sha]);
  sh(clone, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${to}`]);
}

describe('originRefs', () => {
  it("reads origin's tips and default branch with one ls-remote, ignoring the clone's forged refs", async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
    commit(repo.clone, 'a.txt', 'a', 'feat: a');
    sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
    const main = sh(repo.origin, 'git', ['rev-parse', 'main']);
    forgeOriginHead(repo.clone, 'evil', sh(repo.clone, 'git', ['rev-parse', 'HEAD']));
    sh(repo.clone, 'git', ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const r = await originRefs(repo.clone, ['main', 'nope']);
    expect(r.head).toEqual({ branch: 'main', sha: main });
    expect(r.tips.get('main')).toBe(main);
    expect(r.tips.get('nope')).toBeNull();
    const all = await originRefs(repo.clone, 'all');
    expect([...all.tips.keys()].sort()).toEqual(['develop', 'main']);
  });

  it('throws OriginReadError naming the repository, the refs and the reason', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'gone.git')]);
    const err = await originRefs(repo.clone, ['main']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OriginReadError);
    const e = err as OriginReadError;
    expect(e.repo).toBe('toy');
    expect(e.refs).toBe('HEAD refs/heads/main');
    expect(e.reason).not.toBe('');
    expect(e.message).toMatch(/^origin of toy could not be asked for HEAD refs\/heads\/main: .+/);
  });

  it('never puts the credential arguments into the error', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'gone.git')]);
    const err = (await originRefs(repo.clone, ['main'], {
      args: ['-c', 'http.extraHeader=Authorization: Bearer s3cr3t-token'],
      env: {},
    }).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain('s3cr3t-token');
  });
});

describe('resolveReleaseBase with forged clone refs', () => {
  it("returns origin's default branch, not the clone's forged origin/HEAD, and writes no clone ref", async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
    commit(repo.clone, 'a.txt', 'a', 'feat: a');
    sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
    forgeOriginHead(repo.clone, 'develop');
    const r = await resolveReleaseBase(repo.clone, {}, undefined, 'cannot read');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.base).toBe('main');
    expect(r.baseTip).toBe(sh(repo.origin, 'git', ['rev-parse', 'main']));
    // no set-head: the forged ref is left as it was (the runner never wrote it)
    expect(sh(repo.clone, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD'])).toBe(
      'refs/remotes/origin/develop',
    );
  });

  it('fails with a clear error when origin cannot be asked and no main branch is set (no clone fallback)', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'gone.git')]);
    sh(repo.clone, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    const r = await resolveReleaseBase(repo.clone, {}, undefined, 'cannot read');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/^cannot read: origin of toy could not be asked for its default branch \(.+\)/);
    expect(r.error).toContain('Set the main branch in the project settings');
  });

  it('uses the configured main branch without a network call when nothing else is asked', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'gone.git')]);
    const r = await resolveReleaseBase(repo.clone, { base: 'trunk' }, undefined, 'cannot read');
    expect(r).toMatchObject({ ok: true, base: 'trunk', baseTip: null });
  });
});

describe('readReleaseFacts with forged clone refs', () => {
  /** pointed repository with release v1.8.0 at `latest` and one commit after it. */
  function pointedRepo() {
    const repo = makeRepo();
    commit(repo.clone, 'lib.ts', '1', 'feat: one');
    sh(repo.clone, 'git', ['tag', '-a', 'v1.8.0', '-m', '1.8.0']);
    const latest = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    commit(repo.clone, 'lib.ts', '2', 'feat: two');
    const ahead = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    sh(repo.clone, 'git', ['push', 'origin', 'main', '--tags']);
    return { repo, latest, ahead };
  }

  /** main with v1.3.0, develop with work and a submodule pinned at `pin`. */
  function superRepo(pointedOrigin: string, pin: string) {
    const repo = makeRepo();
    commit(
      repo.clone,
      'apps/runner/src/version.ts',
      "export const RUNNER_VERSION = '0.1.62';\n",
      'feat: runner',
    );
    sh(repo.clone, 'git', ['tag', '-a', 'v1.3.0', '-m', '1.3.0']);
    sh(repo.clone, 'git', ['push', 'origin', 'main', '--tags']);
    sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
    commit(repo.clone, 'apps/runner/src/a.ts', 'a', 'feat(runner): a');
    writeFileSync(
      join(repo.clone, '.gitmodules'),
      `[submodule "core"]\n\tpath = core\n\turl = ${pointedOrigin}\n`,
    );
    sh(repo.clone, 'git', ['add', '.gitmodules']);
    sh(repo.clone, 'git', ['update-index', '--add', '--cacheinfo', `160000,${pin},core`]);
    sh(repo.clone, 'git', ['commit', '-m', 'chore: pin core']);
    sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
    return repo;
  }

  it('returns the same facts (base, commits, tags, submodules) as with genuine refs', async () => {
    const p = pointedRepo();
    const sup = superRepo(p.repo.origin, p.latest);
    const read = () =>
      readReleaseFacts({
        payload: payload(sup, {
          projectRepos: [
            { repoId: POINTED_ID, name: 'pointed', remoteUrlNormalized: p.repo.remoteNormalized },
          ],
        }),
        repoPath: sup.clone,
        findRepo: async (n) => (n === p.repo.remoteNormalized ? { localPath: p.repo.clone } : undefined),
      });
    const genuine = await read();
    expect(genuine.ok).toBe(true);
    expect(genuine.submodules?.[0]?.state).toBe('pinned');

    // forge, in the clones only: origin/HEAD, origin/main, origin/develop (another gitlink), a newer release tag,
    // and a newer tag in the pointed repository's clone
    sh(sup.clone, 'git', ['checkout', '-b', 'forged']);
    sh(sup.clone, 'git', ['update-index', '--cacheinfo', `160000,${p.ahead},core`]);
    sh(sup.clone, 'git', ['commit', '-m', 'feat: forged pin']);
    const forged = sh(sup.clone, 'git', ['rev-parse', 'HEAD']);
    sh(sup.clone, 'git', ['update-ref', 'refs/remotes/origin/develop', forged]);
    sh(sup.clone, 'git', ['update-ref', 'refs/remotes/origin/main', forged]);
    forgeOriginHead(sup.clone, 'forged', forged);
    sh(sup.clone, 'git', ['tag', 'v9.0.0', forged]);
    sh(sup.clone, 'git', ['update-ref', 'refs/heads/develop', forged]);
    sh(p.repo.clone, 'git', ['tag', 'v9.9.9', p.ahead]);

    const after = await read();
    expect(after).toEqual(genuine);
    // the forged tag is still in the clone (read-only for the clone's tags)
    expect(sh(sup.clone, 'git', ['tag', '--list', 'v9.0.0'])).toBe('v9.0.0');
  });

  it('refuses a working branch that exists only in the clone', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
    commit(repo.clone, 'a.txt', 'a', 'feat: a');
    const r = await readReleaseFacts({ payload: payload(repo), repoPath: repo.clone });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("the working branch 'develop' does not exist on origin of toy");
  });

  it('fails closed, naming the repository and the reason, when origin cannot be asked', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
    commit(repo.clone, 'a.txt', 'a', 'feat: a');
    sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'gone.git')]);
    const r = await readReleaseFacts({ payload: payload(repo, { base: 'main' }), repoPath: repo.clone });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(
      /origin of toy could not be asked for refs\/heads\/main, refs\/heads\/develop \(.+\)/,
    );
  });
});
