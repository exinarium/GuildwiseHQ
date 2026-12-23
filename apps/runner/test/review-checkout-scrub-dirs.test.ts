import { lstatSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReviewerRunSpec } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { setMergeRepoRoot } from '../src/git/merge-repo.ts';
import { createReviewCheckout, removeReviewCheckout } from '../src/review/review-checkout.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const root = process.getuid?.() === 0;

describe('the PR review checkout has the sandbox scrub mount points before it becomes read-only', () => {
  it.skipIf(root)(
    'node_modules/.bin and .claude/... exist, git status is clean and a write fails (skipped as root: root ignores the write bit)',
    async () => {
      setMergeRepoRoot(mkdtempSync(join(tmp(), 'mroot-')));
      const repo = makeRepo();
      const c = repo.clone;
      writeFileSync(join(c, 'lib.txt'), 'base\n');
      sh(c, 'git', ['add', '-A']);
      sh(c, 'git', ['commit', '-m', 'lib']);
      sh(c, 'git', ['push', 'origin', 'main']);
      const baseSha = sh(c, 'git', ['rev-parse', 'HEAD']);
      writeFileSync(join(c, 'lib.txt'), 'base\nPR change\n');
      sh(c, 'git', ['commit', '-am', 'pr']);
      const headSha = sh(c, 'git', ['rev-parse', 'HEAD']);
      sh(c, 'git', ['push', 'origin', `${headSha}:refs/pull/7/head`]);

      const runDir = join(tmp(), 'run');
      const spec = {
        runId: 'r1',
        prNumber: 7,
        baseRef: 'main',
        baseSha,
        headSha,
      } as unknown as ReviewerRunSpec;
      const co = await createReviewCheckout({ repoPath: c, runDir, spec });
      try {
        for (const n of [
          join('node_modules', '.bin'),
          join('.claude', 'commands'),
          join('.claude', 'agents'),
        ]) {
          const st = lstatSync(join(co.path, n));
          expect(st.isDirectory(), n).toBe(true);
          expect(st.mode & 0o222, n).toBe(0);
          expect(readdirSync(join(co.path, n)), n).toEqual([]);
        }
        // the new folders are empty, so git never lists them (the older placeholder FILES are listed, as before)
        const status = sh(co.path, 'git', ['status', '--porcelain', '--untracked-files=all']);
        expect(status).not.toMatch(/node_modules|\.claude/);
        expect(status).not.toMatch(/^ ?[MDA]/m);
        expect(() => writeFileSync(join(co.path, 'x'), 'x')).toThrow(/EACCES/);
        expect(() => writeFileSync(join(co.path, 'node_modules', 'x'), 'x')).toThrow(/EACCES/);
        expect(sh(co.path, 'git', ['log', '-1', '--format=%s'])).toBe('pr');
        // the mount points inside .git exist too (bwrap: Can't create file at <checkout>/.git/modules), and stay read-only
        for (const n of ['modules', 'hooks']) {
          const st = lstatSync(join(co.path, '.git', n));
          expect(st.isSymbolicLink(), n).toBe(false);
          expect(st.mode & 0o222, n).toBe(0);
        }
        expect(lstatSync(join(co.path, '.git', 'modules')).size).toBe(0);
        for (const n of ['worktrees', 'glab-cli']) {
          const st = lstatSync(join(co.path, '.git', n));
          expect(st.isDirectory(), n).toBe(true);
          expect(st.mode & 0o222, n).toBe(0);
        }
        expect(lstatSync(join(co.path, '.git', 'config.worktree')).mode & 0o222).toBe(0);
        expect(readFileSync(join(co.path, '.git', 'commondir'), 'utf8')).toBe('.\n');
        expect(() => writeFileSync(join(co.path, '.git', 'commondir'), '/elsewhere\n')).toThrow(/EACCES/);
        expect(() => writeFileSync(join(co.path, '.git', 'worktrees', 'x'), 'x')).toThrow(/EACCES/);
        // git still reads the repository through the stubs
        expect(sh(co.path, 'git', ['rev-parse', 'HEAD'])).toBe(headSha);
        expect(() => writeFileSync(join(co.path, '.git', 'modules'), 'x')).toThrow(/EACCES/);
        expect(() => writeFileSync(join(co.path, '.git', 'x'), 'x')).toThrow(/EACCES/);
        // the template-less init makes no info/: .git/info/exclude is a sandbox mount point too
        // (bwrap: Can't create file at <checkout>/.git/info/exclude: Read-only file system), made before the write bit goes
        const info = lstatSync(join(co.path, '.git', 'info'));
        expect(info.isDirectory()).toBe(true);
        expect(info.isSymbolicLink()).toBe(false);
        expect(info.mode & 0o222).toBe(0);
        const exclude = lstatSync(join(co.path, '.git', 'info', 'exclude'));
        expect(exclude.isFile()).toBe(true);
        expect(exclude.size).toBe(0);
        expect(exclude.mode & 0o222).toBe(0);
        expect(() => writeFileSync(join(co.path, '.git', 'info', 'exclude'), 'x')).toThrow(/EACCES/);
        expect(() => writeFileSync(join(co.path, '.git', 'info', 'x'), 'x')).toThrow(/EACCES/);
        expect(sh(co.path, 'git', ['status', '--porcelain'])).not.toMatch(/^ ?[MDA]/m);
      } finally {
        await removeReviewCheckout(runDir);
      }
    },
  );
});
