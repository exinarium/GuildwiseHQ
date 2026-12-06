import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { localOnlyCommits } from '../src/git/local-only.ts';
import { RebaseConflictError, RebaseError, type RebaseOpts, rebaseOntoBase } from '../src/git/rebase.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const spec = {
  mode: 'create' as const,
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: 'x',
  baseBranch: 'main',
  branchName: 'aom/toy-1-x',
};

/** Pushes a commit to origin/main from a second clone. */
function advanceOrigin(root: string, origin: string, file: string, content: string) {
  const other = join(tmp(), 'other');
  sh(root, 'git', ['clone', origin, other]);
  writeFileSync(join(other, file), content);
  sh(other, 'git', ['add', '-A']);
  sh(other, 'git', ['commit', '-m', `change ${file}`]);
  sh(other, 'git', ['push', 'origin', 'main']);
}

/** `git merge origin/main` that stops on a conflict (the caller resolves it). */
function mergeExpectingConflict(path: string) {
  try {
    sh(path, 'git', ['merge', '--no-edit', 'origin/main']);
  } catch {
    // conflict: resolved by the test
  }
}

describe('rebase step before test and finalize (section 13.6)', () => {
  it('rebases the card branch onto the fetched working branch', async () => {
    const repo = makeRepo();
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    writeFileSync(join(path, 'mine.txt'), 'mine');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'mine']);
    advanceOrigin(repo.root, repo.origin, 'theirs.txt', 'theirs');
    await rebaseOntoBase(path, 'main');
    expect(existsSync(join(path, 'theirs.txt'))).toBe(true);
    expect(sh(path, 'git', ['log', '--format=%s', '-3'])).toBe('mine\nchange theirs.txt\ninitial');
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('a changed working branch that conflicts: lists the files, aborts, leaves no half-done rebase', async () => {
    const repo = makeRepo();
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    writeFileSync(join(path, 'README.md'), '# mine\n');
    writeFileSync(join(path, 'ok.txt'), 'fine');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'edit readme']);
    const before = sh(path, 'git', ['rev-parse', 'HEAD']);
    advanceOrigin(repo.root, repo.origin, 'README.md', '# theirs\n');

    const err = await rebaseOntoBase(path, 'main').catch((e) => e);
    expect(err).toBeInstanceOf(RebaseConflictError);
    expect((err as RebaseConflictError).conflictedFiles).toEqual(['README.md']);
    // the branch is exactly as it was and no rebase is in progress
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(before);
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
    expect(existsSync(join(path, '.git'))).toBe(true);
    expect(sh(path, 'git', ['rev-parse', '--git-path', 'rebase-merge'])).toBeTruthy();
    expect(existsSync(sh(path, 'git', ['rev-parse', '--git-path', 'rebase-merge']))).toBe(false);
    expect(sh(path, 'git', ['branch', '--show-current'])).toBe('aom/toy-1-x');
  });

  it('a card that already merged the working branch and resolved the conflict is left alone (P4-3)', async () => {
    const repo = makeRepo();
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    writeFileSync(join(path, 'README.md'), '# mine\n');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'edit readme']);
    advanceOrigin(repo.root, repo.origin, 'README.md', '# theirs\n');
    // The builder merges the working branch and settles the conflict in the merge commit.
    sh(path, 'git', ['fetch', 'origin', 'main']);
    mergeExpectingConflict(path);
    writeFileSync(join(path, 'README.md'), '# mine and theirs\n');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '--no-edit']);
    const before = sh(path, 'git', ['rev-parse', 'HEAD']);

    expect(await rebaseOntoBase(path, 'main')).toBe('up_to_date');
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(before);
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('a card with its own merge commit is brought up to date with a merge, keeping the resolution', async () => {
    const repo = makeRepo();
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    writeFileSync(join(path, 'README.md'), '# mine\n');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'edit readme']);
    advanceOrigin(repo.root, repo.origin, 'README.md', '# theirs\n');
    sh(path, 'git', ['fetch', 'origin', 'main']);
    mergeExpectingConflict(path);
    writeFileSync(join(path, 'README.md'), '# mine and theirs\n');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '--no-edit']);
    // The working branch moves on again with an unrelated change.
    advanceOrigin(repo.root, repo.origin, 'later.txt', 'later');

    expect(await rebaseOntoBase(path, 'main')).toBe('merged');
    expect(existsSync(join(path, 'later.txt'))).toBe(true);
    expect(sh(path, 'git', ['show', 'HEAD:README.md'])).toBe('# mine and theirs');
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('works without an origin remote (local base branch)', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['remote', 'remove', 'origin']);
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    writeFileSync(join(path, 'a.txt'), 'a');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'a']);
    writeFileSync(join(repo.clone, 'b.txt'), 'b');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'b on main']);
    await rebaseOntoBase(path, 'main');
    expect(existsSync(join(path, 'b.txt'))).toBe(true);
  });
  it("two cards' changelog entries rebase without a conflict under the repository's own .gitattributes (merge=union)", async () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const repo = makeRepo();
    copyFileSync(join(repoRoot, '.gitattributes'), join(repo.clone, '.gitattributes'));
    copyFileSync(join(repoRoot, 'CHANGELOG.md'), join(repo.clone, 'CHANGELOG.md'));
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'changelog']);
    sh(repo.clone, 'git', ['push', 'origin', 'main']);
    const changelog = readFileSync(join(repo.clone, 'CHANGELOG.md'), 'utf8');
    const add = (text: string, line: string) =>
      text.replace('## [Unreleased]\n', `## [Unreleased]\n\n${line}\n`);
    expect(add(changelog, 'x')).not.toBe(changelog);
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    writeFileSync(join(path, 'CHANGELOG.md'), add(changelog, '- Mine: card A.'));
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'mine']);
    advanceOrigin(repo.root, repo.origin, 'CHANGELOG.md', add(changelog, '- Theirs: card B.'));

    expect(await rebaseOntoBase(path, 'main')).toBe('rebased');
    const merged = readFileSync(join(path, 'CHANGELOG.md'), 'utf8');
    expect(merged).toContain('- Mine: card A.');
    expect(merged).toContain('- Theirs: card B.');
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
  });
});

/**
 * gate-fixes-4 T2 (F1): commits only on the clone's local base branch (not on origin) are never replayed into a card
 * branch. They are left out with `rebase --onto`, or the rebase is refused with the commits named.
 */
describe('gate-fixes-4: commits only on the local base branch', () => {
  const commitIn = (cwd: string, file: string, msg: string, content = `${file}\n`) => {
    writeFileSync(join(cwd, file), content);
    sh(cwd, 'git', ['add', '-A']);
    sh(cwd, 'git', ['commit', '-qm', msg]);
    return sh(cwd, 'git', ['rev-parse', 'HEAD']);
  };
  async function setup() {
    const repo = makeRepo();
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    return { repo, path, o0: sh(repo.clone, 'git', ['rev-parse', 'main']) };
  }
  const rebase = (path: string, opts: RebaseOpts = {}) =>
    rebaseOntoBase(path, 'main', null, null, undefined, opts);

  it('the card on a hand commit of local main: rebased --onto origin without it, even when origin did not move', async () => {
    const { repo, path, o0 } = await setup();
    const h = commitIn(repo.clone, 'HAND.md', 'hand commit');
    sh(path, 'git', ['rebase', '-q', 'main']);
    commitIn(path, 'card.txt', 'card');
    const report: NonNullable<RebaseOpts['report']> = {};
    // origin's main is still an ancestor: the old code returned up_to_date here (the H the up_to_date return hid)
    expect(await rebase(path, { report })).toBe('rebased');
    expect(report.dropped?.map((d) => d.sha)).toEqual([h]);
    expect(report.base).toBe(o0);
    expect(sh(path, 'git', ['log', '--format=%s', '-3'])).toBe('card\ninitial');
    expect(existsSync(join(path, 'HAND.md'))).toBe(false);
  });

  it("reports origin's default branch from the same ls-remote, not the clone's forged origin/HEAD", async () => {
    const { repo, path, o0 } = await setup();
    commitIn(path, 'card.txt', 'card');
    sh(repo.clone, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/evil']);
    const report: NonNullable<RebaseOpts['report']> = {};
    await rebase(path, { report });
    expect(report.base).toBe(o0);
    expect(report.originHead).toBe('main');
  });

  it('interleaved (a card commit before the hand commit): RebaseError naming it, the branch unmoved', async () => {
    const { repo, path } = await setup();
    commitIn(path, 'card1.txt', 'card 1');
    const h = commitIn(repo.clone, 'HAND.md', 'hand commit');
    sh(path, 'git', ['cherry-pick', h]); // a copy of the hand commit on top of the card's own commit
    commitIn(path, 'card2.txt', 'card 2');
    const before = sh(path, 'git', ['rev-parse', 'HEAD']);
    const err = await rebase(path).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RebaseError);
    expect((err as RebaseError).info.stderr).toMatch(
      /only on this clone's local main, not on origin \(origin may have been rewritten\)/,
    );
    expect((err as RebaseError).info.stderr).toMatch(/hand commit/);
    expect((err as RebaseError).info.stderr).toMatch(/push main if it belongs there/);
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(before);
    expect(sh(path, 'git', ['branch', '--show-current'])).toBe(spec.branchName);
  });

  it('merge-shaped: RebaseError naming the commit', async () => {
    const { repo, path } = await setup();
    commitIn(repo.clone, 'HAND.md', 'hand commit');
    commitIn(path, 'card.txt', 'card');
    sh(path, 'git', ['merge', '--no-edit', '-q', 'main']);
    const err = await rebase(path).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RebaseError);
    expect((err as RebaseError).info.stderr).toMatch(/hand commit.*merge commits/);
  });

  it('empty card (only the hand commit): RebaseError, nothing moved', async () => {
    const { repo, path } = await setup();
    const h = commitIn(repo.clone, 'HAND.md', 'hand commit');
    sh(path, 'git', ['merge', '--ff-only', '-q', 'main']);
    const err = await rebase(path).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RebaseError);
    expect((err as RebaseError).info.stderr).toMatch(/no commit of its own after them/);
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(h);
  });

  it('dropLocalOnly:false (finalize) refuses instead of dropping', async () => {
    const { repo, path } = await setup();
    commitIn(repo.clone, 'HAND.md', 'hand commit');
    sh(path, 'git', ['rebase', '-q', 'main']);
    const head = commitIn(path, 'card.txt', 'card');
    await expect(rebase(path, { dropLocalOnly: false })).rejects.toBeInstanceOf(RebaseError);
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('nothing local-only: unchanged behaviour (a plain rebase onto the moved origin)', async () => {
    const { repo, path } = await setup();
    commitIn(path, 'card.txt', 'card');
    advanceOrigin(repo.root, repo.origin, 'theirs.txt', 'theirs');
    const report: NonNullable<RebaseOpts['report']> = {};
    expect(await rebase(path, { report })).toBe('rebased');
    expect(report.dropped).toBeUndefined();
    expect(sh(path, 'git', ['log', '--format=%s', '-3'])).toBe('card\nchange theirs.txt\ninitial');
  });

  it("O5: a builder's own rewrite on origin's tip is what stays: up_to_date, the same head", async () => {
    const { path } = await setup();
    commitIn(path, 'a.txt', 'a');
    commitIn(path, 'b.txt', 'b');
    sh(path, 'git', ['reset', '-q', '--hard', 'HEAD~1']); // the builder drops a commit in its shift
    sh(path, 'git', ['commit', '-q', '--amend', '-m', 'a, reworded']);
    const head = sh(path, 'git', ['rev-parse', 'HEAD']);
    expect(await rebase(path)).toBe('up_to_date');
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('S2 pins: an empty card commit is never a copy of an empty local commit; a whitespace-only difference is still a copy (cherry-mark)', async () => {
    const { repo, path, o0 } = await setup();
    sh(repo.clone, 'git', ['commit', '-q', '--allow-empty', '-m', 'empty local']);
    commitIn(repo.clone, 'w.txt', 'whitespace local', 'x  \n');
    sh(path, 'git', ['commit', '-q', '--allow-empty', '-m', 'empty card']);
    const ws = commitIn(path, 'w.txt', 'whitespace card', 'x  \n');
    const head = sh(path, 'git', ['rev-parse', 'HEAD']);
    const found = await localOnlyCommits(path, head, o0, ['main']);
    expect(found).toEqual([{ sha: ws, subject: 'whitespace card', copy: true }]);
    // git's patch-id ignores whitespace: a copy that differs only in whitespace is still marked `=` (pinned)
    sh(path, 'git', ['reset', '-q', '--hard', 'HEAD~1']);
    const other = commitIn(path, 'w.txt', 'whitespace differs', 'x\n');
    expect(await localOnlyCommits(path, other, o0, ['main'])).toEqual([
      { sha: other, subject: 'whitespace differs', copy: true },
    ]);
    // a different content is another patch: not a copy
    sh(path, 'git', ['reset', '-q', '--hard', 'HEAD~1']);
    const own = commitIn(path, 'w.txt', 'own content', 'y\n');
    expect(await localOnlyCommits(path, own, o0, ['main'])).toEqual([]);
  });

  it('a subject holding a token is redacted', async () => {
    const { repo, path, o0 } = await setup();
    const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
    const h = commitIn(repo.clone, 'HAND.md', `hand commit ${token}`);
    sh(path, 'git', ['rebase', '-q', 'main']);
    const head = commitIn(path, 'card.txt', 'card');
    const found = await localOnlyCommits(path, head, o0, ['main']);
    expect(found.map((f) => f.sha)).toEqual([h]);
    expect(found[0]?.subject).not.toContain(token);
  });
});
