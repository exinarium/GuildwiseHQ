import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { ReviewerRunSpec } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { computeCardDiff, DiffBaseError } from '../src/git/card-diff.ts';
import { computeDiffStats } from '../src/git/diffstat.ts';
import { setGitAfterHook } from '../src/git/git.ts';
import { setMergeRepoRoot } from '../src/git/merge-repo.ts';
import { RebaseError, rebaseOntoBase, rebaseSeams } from '../src/git/rebase.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { resolveReplayBase } from '../src/review/replay-base.ts';
import { createReviewCheckout, removeReviewCheckout } from '../src/review/review-checkout.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();
afterEach(() => {
  rebaseSeams.beforeBringBack = null;
  setGitAfterHook(null);
});

const mergeRoot = (): string => {
  const d = mkdtempSync(join(tmp(), 'mroot-'));
  setMergeRepoRoot(d);
  return d;
};

/** Overwrites the loose object `id` of `repo` with `content` (same id, other content): what a writer of the store can do. */
function forgeObject(repo: string, id: string, type: 'blob' | 'tree', content: Buffer | string) {
  const raw = Buffer.from(content);
  const file = join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2));
  if (existsSync(file)) chmodSync(file, 0o644);
  else mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${raw.length}\0`), raw])));
}

const blobOf = (repo: string, rev: string, path: string) => sh(repo, 'git', ['rev-parse', `${rev}:${path}`]);

function write(dir: string, file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

function commit(dir: string, msg: string) {
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-m', msg]);
}

const TEN = `${Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
const spec = {
  mode: 'create' as const,
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: 'x',
  baseBranch: 'main',
  branchName: 'aom/toy-1-x',
};

/** A card worktree whose branch changed line 10 of shared.txt, and an origin that changed line 1 (not yet fetched). */
async function rebaseSetup() {
  const repo = makeRepo();
  write(repo.clone, 'shared.txt', TEN);
  commit(repo.clone, 'shared');
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  const path = join(tmp(), 'wt');
  await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
  write(path, 'shared.txt', TEN.replace('line 10', 'line 10 (card)'));
  commit(path, 'card: line 10');
  const other = join(tmp(), 'other');
  sh(repo.root, 'git', ['clone', repo.origin, other]);
  write(other, 'shared.txt', TEN.replace('line 1\n', 'line 1 (origin)\n'));
  commit(other, 'origin: line 1');
  sh(other, 'git', ['push', 'origin', 'main']);
  return { repo, path };
}

describe('a runner rebase reads origin from the private repository (D1 part 2)', () => {
  it('a forged object under origin’s id in the shared store does not reach the rebased commit', async () => {
    mergeRoot();
    const { repo, path } = await rebaseSetup();
    sh(repo.clone, 'git', ['fetch', 'origin', 'main']);
    const id = blobOf(repo.clone, 'origin/main', 'shared.txt');
    const real = sh(repo.clone, 'git', ['cat-file', 'blob', id]);
    forgeObject(repo.clone, id, 'blob', `INJECTED\n${real}\n`);
    // the attack is real: the shared store now serves other content under origin's id
    expect(sh(repo.clone, 'git', ['cat-file', 'blob', id])).toContain('INJECTED');

    expect(await rebaseOntoBase(path, 'main')).toBe('rebased');
    const text = sh(path, 'git', ['show', 'HEAD:shared.txt']);
    expect(text).not.toContain('INJECTED');
    expect(text).toContain('line 1 (origin)');
    expect(text).toContain('line 10 (card)');
    expect(sh(path, 'git', ['reflog', 'show', '-1', '--format=%gs', 'refs/heads/aom/toy-1-x'])).toMatch(
      /^guildwise runner:/,
    );
    expect(sh(path, 'git', ['status', '--porcelain', '--untracked-files=no'])).toBe('');
  });

  it('a forged root tree of origin adds nothing to the rebased commit', async () => {
    mergeRoot();
    const { repo, path } = await rebaseSetup();
    sh(repo.clone, 'git', ['fetch', 'origin', 'main']);
    const head = sh(path, 'git', ['rev-parse', 'HEAD']);
    const honest = sh(repo.clone, 'git', ['merge-tree', '--write-tree', 'origin/main', head]);
    const tree = sh(repo.clone, 'git', ['rev-parse', 'origin/main^{tree}']);
    const entries = sh(repo.clone, 'git', ['ls-tree', tree]);
    const first = entries.split('\n')[0]?.split(/\s+/)[2] ?? '';
    const forged = execFileSync('git', ['mktree'], {
      cwd: repo.clone,
      input: `${entries}\n100644 blob ${first}\tevil.sh\n`,
      encoding: 'utf8',
    }).trim();
    forgeObject(
      repo.clone,
      tree,
      'tree',
      execFileSync('git', ['cat-file', 'tree', forged], { cwd: repo.clone }),
    );
    // the attack is real: a merge in the shared store now yields another tree
    expect(sh(repo.clone, 'git', ['merge-tree', '--write-tree', 'origin/main', head])).not.toBe(honest);

    expect(await rebaseOntoBase(path, 'main')).toBe('rebased');
    expect(sh(path, 'git', ['ls-tree', '-r', '--name-only', 'HEAD'])).not.toContain('evil.sh');
  });

  it('objects/info/alternates added to the shared clone has no effect on the rebase', async () => {
    const root = mergeRoot();
    const { repo, path } = await rebaseSetup();
    sh(repo.clone, 'git', ['fetch', 'origin', 'main']);
    const id = blobOf(repo.clone, 'origin/main', 'shared.txt');
    const real = sh(repo.clone, 'git', ['cat-file', 'blob', id]);
    // the object moves into a store listed in alternates, with other content there
    const evil = join(tmp(), 'evil-objects');
    mkdirSync(join(evil, id.slice(0, 2)), { recursive: true });
    const loose = join(repo.clone, '.git', 'objects', id.slice(0, 2), id.slice(2));
    if (existsSync(loose)) {
      chmodSync(loose, 0o644);
      sh(repo.clone, 'rm', ['-f', loose]);
    }
    const bare = join(evil, id.slice(0, 2), id.slice(2));
    const raw = Buffer.from(`INJECTED\n${real}\n`);
    writeFileSync(bare, deflateSync(Buffer.concat([Buffer.from(`blob ${raw.length}\0`), raw])));
    mkdirSync(join(repo.clone, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(join(repo.clone, '.git', 'objects', 'info', 'alternates'), `${evil}\n`);
    expect(sh(repo.clone, 'git', ['cat-file', 'blob', id])).toContain('INJECTED');

    expect(await rebaseOntoBase(path, 'main')).toBe('rebased');
    expect(sh(path, 'git', ['show', 'HEAD:shared.txt'])).not.toContain('INJECTED');
    for (const d of readdirSync(root))
      expect(existsSync(join(root, d, 'objects', 'info', 'alternates'))).toBe(false);
  });

  it('the branch moves only by compare-and-swap: a branch a writer moved meanwhile is not overwritten', async () => {
    mergeRoot();
    const { repo, path } = await rebaseSetup();
    const before = sh(path, 'git', ['rev-parse', 'HEAD']);
    let sneaked = '';
    rebaseSeams.beforeBringBack = async () => {
      sneaked = sh(path, 'git', ['commit-tree', `${before}^{tree}`, '-p', before, '-m', 'sneaked']);
      sh(path, 'git', ['update-ref', 'refs/heads/aom/toy-1-x', sneaked]);
    };
    await expect(rebaseOntoBase(path, 'main')).rejects.toThrow(/moved/);
    expect(sh(repo.clone, 'git', ['rev-parse', 'refs/heads/aom/toy-1-x'])).toBe(sneaked);
  });

  it('a conflict leaves the card worktree untouched (it is found in the private repository)', async () => {
    mergeRoot();
    const repo = makeRepo();
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    write(path, 'README.md', '# mine\n');
    commit(path, 'mine');
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', repo.origin, other]);
    write(other, 'README.md', '# theirs\n');
    commit(other, 'theirs');
    sh(other, 'git', ['push', 'origin', 'main']);
    const head = sh(path, 'git', ['rev-parse', 'HEAD']);
    await expect(rebaseOntoBase(path, 'main')).rejects.toMatchObject({ conflictedFiles: ['README.md'] });
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(head);
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
    expect(existsSync(join(path, '.git'))).toBe(true);
  });

  it('the clone’s signing settings reach the rebase in the private worktree', async () => {
    mergeRoot();
    const { repo, path } = await rebaseSetup();
    sh(repo.clone, 'git', ['config', '--local', 'user.signingkey', 'KEY123']);
    sh(repo.clone, 'git', ['config', '--local', 'gpg.program', '/bin/true']);
    const seen: string[][] = [];
    setGitAfterHook((args, cwd) => {
      if (cwd.includes('.wt') && args.includes('rebase')) seen.push(args);
    });
    expect(await rebaseOntoBase(path, 'main')).toBe('rebased');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(
      expect.arrayContaining(['-c', 'user.signingkey=KEY123', '-c', 'gpg.program=/bin/true']),
    );
    expect(seen[0]).not.toContain('commit.gpgsign=true');
  });

  it('commit.gpgsign of the clone makes the rebase sign', async () => {
    mergeRoot();
    const { repo, path } = await rebaseSetup();
    sh(repo.clone, 'git', ['config', '--local', 'commit.gpgsign', 'true']);
    sh(repo.clone, 'git', ['config', '--local', 'gpg.program', '/bin/false']);
    const seen: string[][] = [];
    setGitAfterHook((args, cwd) => {
      if (cwd.includes('.wt') && args.includes('rebase')) seen.push(args);
    });
    await rebaseOntoBase(path, 'main').catch(() => undefined);
    expect(seen[0]).toEqual(expect.arrayContaining(['-c', 'commit.gpgsign=true']));
  });

  it('the private worktree and the rebase run with the git-lfs smudge filter off', async () => {
    mergeRoot();
    const { path } = await rebaseSetup();
    const bin = mkdtempSync(join(tmp(), 'gitbin-'));
    const log = join(bin, 'calls.log');
    // a git in front of the real one that notes the smudge variable of the calls we care about
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in *" update-ref "*) ;; *" worktree add "*|*" rebase "*) echo "$* skip=\${GIT_LFS_SKIP_SMUDGE:-unset}" >> '${log}';; esac\nexec /usr/bin/git "$@"\n`,
      { mode: 0o755 },
    );
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      expect(await rebaseOntoBase(path, 'main')).toBe('rebased');
    } finally {
      process.env.PATH = oldPath;
    }
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.some((c) => c.includes('worktree'))).toBe(true);
    expect(calls.some((c) => c.includes('rebase'))).toBe(true);
    for (const c of calls) expect(c).toMatch(/skip=1$/);
  });

  it('a dirty tracked file refuses the rebase with git’s own text and changes nothing', async () => {
    mergeRoot();
    const { path } = await rebaseSetup();
    const head = sh(path, 'git', ['rev-parse', 'HEAD']);
    write(path, 'shared.txt', 'dirty\n');
    const err = await rebaseOntoBase(path, 'main').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RebaseError);
    expect((err as RebaseError).info.stderr).toContain('cannot rebase: You have unstaged changes.');
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(head);
    expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toBe('dirty\n');
  });

  it('the merge path (a card branch with merge commits) accepts a dirty file the merge does not touch', async () => {
    mergeRoot();
    const repo = makeRepo();
    const path = join(tmp(), 'wt');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: path });
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', repo.origin, other]);
    write(other, 'a.txt', 'a\n');
    commit(other, 'a');
    sh(other, 'git', ['push', 'origin', 'main']);
    sh(path, 'git', ['fetch', 'origin']);
    write(path, 'mine.txt', 'mine\n');
    commit(path, 'mine');
    sh(path, 'git', ['merge', '--no-ff', '-m', 'merge origin', 'origin/main']);
    write(other, 'b.txt', 'b\n');
    commit(other, 'b');
    sh(other, 'git', ['push', 'origin', 'main']);
    write(path, 'README.md', '# dirty\n');
    expect(await rebaseOntoBase(path, 'main')).toBe('merged');
    expect(existsSync(join(path, 'b.txt'))).toBe(true);
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# dirty\n');
  });
});

/** origin has lib.txt; a card branch in the clone adds an EVIL line to it. */
function diffSetup() {
  const repo = makeRepo();
  const c = repo.clone;
  write(c, 'lib.txt', 'base\n');
  commit(c, 'lib');
  sh(c, 'git', ['push', 'origin', 'main']);
  sh(c, 'git', ['checkout', '-b', 'aom/C-1']);
  write(c, 'lib.txt', 'base\nEVIL\n');
  commit(c, 'card: evil');
  return { repo, c };
}

describe('the review diff is read in the private repository (D1 part 2)', () => {
  it('a forged base blob that equals the card’s content does not hide the change', async () => {
    mergeRoot();
    const { c } = diffSetup();
    forgeObject(c, blobOf(c, 'origin/main', 'lib.txt'), 'blob', 'base\nEVIL\n');
    // the attack is real: in the shared store the diff shows nothing
    expect(sh(c, 'git', ['diff', 'origin/main...HEAD'])).not.toContain('+EVIL');
    const cd = await computeCardDiff(c, 'main');
    expect(cd.changedPaths).toContain('lib.txt');
    expect(cd.diff.text).toContain('+EVIL');
    const st = await computeDiffStats({ worktree: c, baseBranch: 'main', architecturalGlobs: [] });
    expect(st).toMatchObject({ files: 1, added: 1, removed: 0 });
  });

  it('a forged card blob fails closed (never a diff without the change) and heals once it is real again', async () => {
    mergeRoot();
    const { c } = diffSetup();
    const id = blobOf(c, 'HEAD', 'lib.txt');
    forgeObject(c, id, 'blob', 'base\nharmless\n');
    expect(sh(c, 'git', ['diff', 'origin/main...HEAD'])).not.toContain('+EVIL');
    await expect(computeCardDiff(c, 'main')).rejects.toBeInstanceOf(DiffBaseError);
    await expect(
      computeDiffStats({ worktree: c, baseBranch: 'main', architecturalGlobs: [] }),
    ).rejects.toThrow();
    forgeObject(c, id, 'blob', 'base\nEVIL\n');
    const cd = await computeCardDiff(c, 'main');
    expect(cd.diff.text).toContain('+EVIL');
  });

  it('objects/info/alternates added to the shared clone has no effect on the diff', async () => {
    const root = mergeRoot();
    const { c } = diffSetup();
    const id = blobOf(c, 'origin/main', 'lib.txt');
    const evil = join(tmp(), 'evil-objects');
    mkdirSync(join(evil, id.slice(0, 2)), { recursive: true });
    const raw = Buffer.from('base\nEVIL\n');
    writeFileSync(
      join(evil, id.slice(0, 2), id.slice(2)),
      deflateSync(Buffer.concat([Buffer.from(`blob ${raw.length}\0`), raw])),
    );
    const loose = join(c, '.git', 'objects', id.slice(0, 2), id.slice(2));
    chmodSync(loose, 0o644);
    sh(c, 'rm', ['-f', loose]);
    mkdirSync(join(c, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(join(c, '.git', 'objects', 'info', 'alternates'), `${evil}\n`);
    expect(sh(c, 'git', ['diff', 'origin/main...HEAD'])).not.toContain('+EVIL');
    const cd = await computeCardDiff(c, 'main');
    expect(cd.diff.text).toContain('+EVIL');
    for (const d of readdirSync(root))
      expect(existsSync(join(root, d, 'objects', 'info', 'alternates'))).toBe(false);
  });

  it('an honest card gets the same diff, base and head as before', async () => {
    mergeRoot();
    const { c } = diffSetup();
    const cd = await computeCardDiff(c, 'main');
    expect(cd.headSha).toBe(sh(c, 'git', ['rev-parse', 'HEAD']));
    expect(cd.diff.baseSha).toBe(sh(c, 'git', ['rev-parse', 'origin/main']));
    expect(cd.diff.base).toBe('origin/main');
    expect(cd.diff.text).toBe(
      sh(c, 'git', ['diff', '--no-color', '--no-ext-diff', '-M', 'origin/main...HEAD']),
    );
  });
});

describe('the pull request review reads from the private repository (D1 part 2)', () => {
  it('builds the checkout from origin’s objects and writes no ref in the shared clone', async () => {
    mergeRoot();
    const repo = makeRepo();
    const c = repo.clone;
    write(c, 'lib.txt', 'base\n');
    commit(c, 'lib');
    sh(c, 'git', ['push', 'origin', 'main']);
    const baseSha = sh(c, 'git', ['rev-parse', 'HEAD']);
    sh(c, 'git', ['checkout', '-b', 'feature']);
    write(c, 'lib.txt', 'base\nPR change\n');
    commit(c, 'pr');
    const headSha = sh(c, 'git', ['rev-parse', 'HEAD']);
    sh(c, 'git', ['push', 'origin', `${headSha}:refs/pull/7/head`]);
    sh(c, 'git', ['checkout', 'main']);
    // a forged copy of the PR's blob in the shared store
    const id = blobOf(c, headSha, 'lib.txt');
    forgeObject(c, id, 'blob', 'base\nharmless\n');
    expect(sh(c, 'git', ['cat-file', 'blob', id])).toContain('harmless');

    const runDir = join(tmp(), 'run');
    const rs: ReviewerRunSpec = {
      runId: 'r1',
      prNumber: 7,
      baseRef: 'main',
      baseSha,
      headSha,
    } as unknown as ReviewerRunSpec;
    const co = await createReviewCheckout({ repoPath: c, runDir, spec: rs });
    expect(readFileSync(join(co.path, 'lib.txt'), 'utf8')).toBe('base\nPR change\n');
    expect(sh(c, 'git', ['for-each-ref', 'refs/guildwise/review'])).toBe('');
    await removeReviewCheckout(runDir);

    const replay = await resolveReplayBase({
      repoPath: c,
      baseRef: 'main',
      prNumber: 7,
      headSha,
      mergeCommitSha: sh(c, 'git', ['rev-parse', 'origin/main']),
    });
    // the merge base of the first parent of the "merge commit" and the PR head
    expect(replay).toEqual({ headSha, baseSha: sh(c, 'git', ['rev-parse', `${baseSha}^`]) });
  });
});
