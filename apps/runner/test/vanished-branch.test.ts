import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { vanishedBranch } from '../src/git/vanished-branch.ts';
import { autoCommit, autoCommitRefusedNote, describeRefusal } from '../src/shifts/autocommit.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';

cleanupTmp();

const env = {
  GIT_AUTHOR_NAME: 'a',
  GIT_AUTHOR_EMAIL: 'a@x.test',
  GIT_COMMITTER_NAME: 'a',
  GIT_COMMITTER_EMAIL: 'a@x.test',
};

/** A clone on `main` and a worktree on `card` with two commits, one edit and one untracked file; the card branch is then removed. */
function setup(): { clone: string; wt: string; tip: string; before: string } {
  const clone = join(tmp(), 'clone');
  mkdirSync(clone, { recursive: true });
  sh(clone, 'git', ['init', '-q', '-b', 'main']);
  sh(clone, 'git', ['config', 'user.name', 'a']);
  sh(clone, 'git', ['config', 'user.email', 'a@x.test']);
  writeFileSync(join(clone, 'a.txt'), 'a\n');
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '-qm', 'initial']);
  const wt = join(tmp(), 'wt');
  sh(clone, 'git', ['worktree', 'add', '-q', '-b', 'card', wt]);
  writeFileSync(join(wt, 'b.txt'), 'b\n');
  sh(wt, 'git', ['add', '-A']);
  sh(wt, 'git', ['commit', '-qm', 'one']);
  writeFileSync(join(wt, 'b.txt'), 'b2\n');
  sh(wt, 'git', ['commit', '-qam', 'two']);
  const tip = sh(wt, 'git', ['rev-parse', 'HEAD']);
  writeFileSync(join(wt, 'a.txt'), 'edited\n');
  writeFileSync(join(wt, 'new.txt'), 'new\n');
  sh(clone, 'git', ['update-ref', '-d', 'refs/heads/card']);
  const before = `${sh(wt, 'git', ['status', '--porcelain'])}|${readFileSync(join(wt, 'a.txt'), 'utf8')}|${readFileSync(join(wt, 'new.txt'), 'utf8')}`;
  return { clone, wt, tip, before };
}

const state = (wt: string) =>
  `${sh(wt, 'git', ['status', '--porcelain'])}|${readFileSync(join(wt, 'a.txt'), 'utf8')}|${readFileSync(join(wt, 'new.txt'), 'utf8')}`;

describe('autoCommit: the card branch is gone from the clone', () => {
  it('refuses, makes no commit without history and leaves the worktree as it was', async () => {
    const { clone, wt, before } = setup();
    const commitsBefore = sh(clone, 'git', ['rev-list', '--all']);
    const r = await autoCommit({ worktree: wt, env, cardBranch: { trusted: [], restore: false } });
    expect(r.committed).toBe(false);
    expect(r.refused?.reason).toBe('branch_gone');
    expect(r.refused?.branch).toBe('card');
    expect(sh(clone, 'git', ['branch', '--list', 'card'])).toBe('');
    expect(sh(clone, 'git', ['rev-list', '--all'])).toBe(commitsBefore);
    expect(state(wt)).toBe(before);
    const note = autoCommitRefusedNote(r.refused!, { shiftId: 's1', branch: 'card', where: 'shift_end' });
    expect(note).toContain('`card`');
    expect(note).toContain('is gone from the clone');
    expect(note).toContain('Put the branch back');
    expect(note).toContain('Nothing was committed');
  });

  it('refuses without any option too (no caller can make the orphan commit)', async () => {
    const { wt, before } = setup();
    const r = await autoCommit({ worktree: wt, env });
    expect(r.refused?.reason).toBe('branch_gone');
    expect(state(wt)).toBe(before);
  });

  it('refuses when the recorded commit is not in the clone', async () => {
    const { clone, wt, before } = setup();
    const r = await autoCommit({
      worktree: wt,
      env,
      cardBranch: { trusted: ['deadbeef'.repeat(5)], restore: true },
    });
    expect(r.refused?.reason).toBe('branch_gone');
    expect(sh(clone, 'git', ['branch', '--list', 'card'])).toBe('');
    expect(state(wt)).toBe(before);
    expect(describeRefusal(r.refused!)).toContain('without any history');
  });

  it('puts the branch back on the recorded commit and commits on top of it', async () => {
    const { clone, wt, tip } = setup();
    const r = await autoCommit({ worktree: wt, env, cardBranch: { trusted: [tip], restore: true } });
    expect(r.committed).toBe(true);
    expect(r.committed && r.restored?.sha).toBe(tip);
    expect(sh(wt, 'git', ['rev-parse', 'HEAD^'])).toBe(tip);
    expect(sh(clone, 'git', ['rev-parse', 'refs/heads/card'])).toBe(r.committed ? r.sha : '');
    expect(sh(wt, 'git', ['show', 'HEAD:new.txt'])).toBe('new');
    expect(sh(wt, 'git', ['show', 'HEAD:a.txt'])).toBe('edited');
  });

  it('does not restore when restore is off, even with a known tip', async () => {
    const { clone, wt, tip } = setup();
    const r = await autoCommit({ worktree: wt, env, cardBranch: { trusted: [tip], restore: false } });
    expect(r.refused?.reason).toBe('branch_gone');
    expect(r.refused?.lastKnown).toBe(tip);
    expect(sh(clone, 'git', ['branch', '--list', 'card'])).toBe('');
  });

  it('a new, empty repository without any commit still gets its first commit', async () => {
    const dir = join(tmp(), 'empty');
    mkdirSync(dir);
    sh(dir, 'git', ['init', '-q', '-b', 'main']);
    writeFileSync(join(dir, 'main.ts'), 'm\n');
    expect(await vanishedBranch(dir, [])).toBeNull();
    const r = await autoCommit({ worktree: dir, env, cardBranch: { trusted: [], restore: true } });
    expect(r.committed).toBe(true);
    expect(sh(dir, 'git', ['ls-files'])).toBe('main.ts');
  });
});
