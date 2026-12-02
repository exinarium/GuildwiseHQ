import { describe, expect, it } from 'vitest';
import { branchNowhereMessage, ensureLocalBranch } from '../src/git/local-branch.ts';
import { latestTip } from '../src/git/pushable-tips.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';

cleanupTmp();

const has = (dir: string, ref: string): boolean => {
  try {
    sh(dir, 'git', ['show-ref', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
};

/** Origin gets a `development` branch (pushed from the clone, then dropped locally). */
function withOriginBranch(r: ReturnType<typeof makeRepo>): string {
  sh(r.clone, 'git', ['checkout', '-b', 'development']);
  sh(r.clone, 'git', ['commit', '--allow-empty', '-m', 'dev work']);
  sh(r.clone, 'git', ['push', 'origin', 'development']);
  const tip = sh(r.clone, 'git', ['rev-parse', 'development']);
  sh(r.clone, 'git', ['checkout', 'main']);
  sh(r.clone, 'git', ['branch', '-D', 'development']);
  return tip;
}

describe('ensureLocalBranch', () => {
  it('creates a missing local branch from origin, tracking it', async () => {
    const r = makeRepo();
    const tip = withOriginBranch(r);
    const res = await ensureLocalBranch(r.clone, 'development');
    expect(res).toMatchObject({ status: 'created', sha: tip, upstream: true });
    expect(sh(r.clone, 'git', ['rev-parse', 'refs/heads/development'])).toBe(tip);
    expect(sh(r.clone, 'git', ['config', 'branch.development.remote'])).toBe('origin');
    expect(sh(r.clone, 'git', ['config', 'branch.development.merge'])).toBe('refs/heads/development');
    expect((await latestTip(r.clone, 'refs/heads/development'))?.sha).toBe(tip);
    // a second call finds it
    expect(await ensureLocalBranch(r.clone, 'development')).toEqual({ status: 'exists', sha: tip });
  });

  it('says plainly when the branch exists neither locally nor on origin, and creates nothing', async () => {
    const r = makeRepo();
    const res = await ensureLocalBranch(r.clone, 'development');
    expect(res).toEqual({
      status: 'missing',
      reason: 'not-on-origin',
      message: branchNowhereMessage('development'),
    });
    expect(res.status === 'missing' && res.message).toContain(
      'the working branch development exists neither locally nor on origin',
    );
    expect(has(r.clone, 'refs/heads/development')).toBe(false);
  });

  it('never touches an existing local branch (in step, behind, diverged)', async () => {
    const r = makeRepo();
    const tip = withOriginBranch(r);
    // in step
    sh(r.clone, 'git', ['branch', 'development', tip]);
    expect(await ensureLocalBranch(r.clone, 'development')).toEqual({ status: 'exists', sha: tip });
    // behind: origin moves on
    sh(r.clone, 'git', ['checkout', 'development']);
    sh(r.clone, 'git', ['commit', '--allow-empty', '-m', 'more']);
    sh(r.clone, 'git', ['push', 'origin', 'development']);
    sh(r.clone, 'git', ['checkout', 'main']);
    sh(r.clone, 'git', ['branch', '-f', 'development', tip]);
    expect(await ensureLocalBranch(r.clone, 'development')).toEqual({ status: 'exists', sha: tip });
    expect(sh(r.clone, 'git', ['rev-parse', 'refs/heads/development'])).toBe(tip);
    // diverged: a local commit on top of the old tip
    sh(r.clone, 'git', ['checkout', 'development']);
    sh(r.clone, 'git', ['commit', '--allow-empty', '-m', 'local only']);
    const local = sh(r.clone, 'git', ['rev-parse', 'HEAD']);
    sh(r.clone, 'git', ['checkout', 'main']);
    expect(await ensureLocalBranch(r.clone, 'development')).toEqual({ status: 'exists', sha: local });
    expect(sh(r.clone, 'git', ['rev-parse', 'refs/heads/development'])).toBe(local);
    expect(has(r.clone, 'refs/heads/development')).toBe(true);
  });

  it('reports an unreachable origin as an error, not as a missing branch', async () => {
    const r = makeRepo();
    sh(r.clone, 'git', ['remote', 'set-url', 'origin', `${r.root}/does-not-exist.git`]);
    const res = await ensureLocalBranch(r.clone, 'development');
    expect(res.status).toBe('error');
    expect(res.status === 'error' && res.reason).toBe('origin-unreachable');
    expect(res.status === 'error' && res.message).toContain('could not be asked');
    expect(has(r.clone, 'refs/heads/development')).toBe(false);
  });

  it('refuses unsafe branch names', async () => {
    const r = makeRepo();
    for (const b of ['-x', 'a..b']) {
      const res = await ensureLocalBranch(r.clone, b);
      expect(res).toMatchObject({ status: 'error', reason: 'unsafe-name' });
    }
  });
});
