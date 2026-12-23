import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { computeCardDiff, DiffBaseError } from '../src/git/card-diff.ts';
import { computeDiffStats, ownChangedPaths, riskTier } from '../src/git/diffstat.ts';
import { originBaseAndHeadIn, withMergeRepo } from '../src/git/merge-repo.ts';
import { knowClone } from '../src/git/pushable-tips.ts';
import { dropLocalOnlyCommits } from '../src/git/rebase.ts';
import { reviewRefs } from '../src/git/review-refs.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';

cleanupTmp();

function write(dir: string, file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

function commit(dir: string, msg: string): string {
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-m', msg]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']);
}

/** Overwrites the loose object `id` of `repo` with `content` (same id, other content): what a writer of the store can do. */
function forgeObject(repo: string, id: string, content: string) {
  const raw = Buffer.from(content);
  const file = join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2));
  if (existsSync(file)) chmodSync(file, 0o644);
  else mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`blob ${raw.length}\0`), raw])));
}

const SECRET = Array.from({ length: 210 }, (_, i) => `export const s${i} = ${i};`).join('\n');
const OWN = ['src/secret.ts', 'src/ui/icon.tsx'];
const STATS = { worktree: '', baseBranch: 'work', architecturalGlobs: [] as string[] };

/**
 * origin: `main` and the working branch `work`; `main` then moves on with other people's work (high-risk paths). The card
 * branch `aom/C-1` off `origin/work`: `c1` (src/secret.ts, 210 lines: an honest `large`), a merge of origin's main, `c2`.
 */
function setup(opts: { setHead?: boolean } = {}) {
  const repo = makeRepo();
  const c = repo.clone;
  sh(c, 'git', ['checkout', '-b', 'work']);
  write(c, 'shared.txt', 'one\ntwo\nthree\n');
  commit(c, 'work base');
  sh(c, 'git', ['push', '-u', 'origin', 'work']);
  sh(c, 'git', ['checkout', 'main']);
  write(c, 'src/auth/secret-store.ts', 'export const s = 1;\n');
  write(c, 'migrations/001.sql', 'select 1;\n');
  commit(c, 'main: auth and migrations');
  sh(c, 'git', ['push', 'origin', 'main']);
  if (opts.setHead !== false) sh(c, 'git', ['remote', 'set-head', 'origin', 'main']);
  sh(c, 'git', ['checkout', '-b', 'aom/C-1', 'origin/work']);
  write(c, 'src/secret.ts', `${SECRET}\n`);
  const c1 = commit(c, 'c1: the secret');
  sh(c, 'git', ['merge', '--no-ff', '-m', 'Merge main into the card branch', 'origin/main']);
  write(c, 'src/ui/icon.tsx', 'export const icon = 1;\n');
  commit(c, 'c2: the icon');
  return { repo, c, c1 };
}

async function measure(c: string) {
  const cd = await computeCardDiff(c, 'work');
  const stats = await computeDiffStats({ ...STATS, worktree: c });
  return { cd, stats, tier: riskTier(stats, 'bug') };
}

const hasRef = (c: string, ref: string) =>
  sh(c, 'git', ['for-each-ref', '--format=%(refname)', ref]).trim() !== '';

describe('review scoping ignores forged refs in the shared clone', () => {
  it('T1: a forged origin/HEAD (at one of the card’s own commits) does not narrow the scope', async () => {
    const { c, c1 } = setup();
    const honest = await measure(c);
    expect([...honest.cd.changedPaths].sort()).toEqual(OWN);
    expect(honest.tier).toBe('large');
    sh(c, 'git', ['update-ref', 'refs/remotes/origin/evil', c1]);
    sh(c, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/evil']);
    const forged = await measure(c);
    expect([...forged.cd.changedPaths].sort()).toEqual(OWN);
    expect(forged.cd.diff.text).toContain('src/secret.ts');
    expect(forged.cd.diff.text).toBe(honest.cd.diff.text);
    expect(forged.stats).toEqual(honest.stats);
    expect(forged.tier).toBe('large');
  });

  it('T2: a forged origin/<base> (at the card’s head, or an unrelated commit) changes neither the stats nor the tier', async () => {
    const { c } = setup();
    const honest = await measure(c);
    sh(c, 'git', ['update-ref', 'refs/remotes/origin/work', 'HEAD']);
    // the attack is real: against the forged ref the shared clone sees no change at all
    expect(sh(c, 'git', ['diff', '--name-only', 'origin/work...HEAD'])).toBe('');
    const atHead = await measure(c);
    expect(atHead.stats).toEqual(honest.stats);
    expect(atHead.tier).toBe(honest.tier);
    expect(atHead.cd.diff.baseSha).toBe(honest.cd.diff.baseSha);
    const empty = sh(c, 'git', ['hash-object', '-t', 'tree', '-w', '/dev/null']);
    const orphan = sh(c, 'git', ['commit-tree', empty, '-m', 'orphan']);
    sh(c, 'git', ['update-ref', 'refs/remotes/origin/work', orphan]);
    const unrelated = await measure(c);
    expect(unrelated.stats).toEqual(honest.stats);
    expect(unrelated.tier).toBe(honest.tier);
    expect(unrelated.cd.diff.baseSha).toBe(honest.cd.diff.baseSha);
  });

  it('T3: both forged refs and a forged object leave the card diff and the stats as they were', async () => {
    const { c, c1 } = setup();
    const honest = await measure(c);
    sh(c, 'git', ['update-ref', 'refs/remotes/origin/evil', c1]);
    sh(c, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/evil']);
    sh(c, 'git', ['update-ref', 'refs/remotes/origin/work', 'HEAD']);
    forgeObject(c, sh(c, 'git', ['rev-parse', 'origin/main:src/auth/secret-store.ts']), 'harmless\n');
    const forged = await measure(c);
    expect(forged.cd.diff.text).toBe(honest.cd.diff.text);
    expect(forged.cd.changedPaths).toEqual(honest.cd.changedPaths);
    expect(forged.cd.diff.base).toBe('origin/work');
    expect(forged.cd.diff.baseSha).toBe(honest.cd.diff.baseSha);
    expect(forged.stats).toEqual(honest.stats);
  });

  it('T4: ownChangedPaths without a main ref never reads the shared origin/HEAD', async () => {
    const { c, c1 } = setup();
    const base = sh(c, 'git', ['rev-parse', 'origin/work']);
    const none = await ownChangedPaths(c, base);
    sh(c, 'git', ['update-ref', 'refs/remotes/origin/evil', c1]);
    sh(c, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/evil']);
    expect(await ownChangedPaths(c, base)).toEqual(none);
    // without main, the merge's own conflict-free changes are not the card's, but main's commits are in the range
    expect(none).toContain('src/secret.ts');
    expect(none).toContain('src/auth/secret-store.ts');
  });
});

describe('review scoping fails closed without a trusted base', () => {
  it('T5a: origin cannot be asked: refused, with honest shared refs present (no fallback)', async () => {
    const { c, repo } = setup();
    sh(c, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'missing.git')]);
    expect(hasRef(c, 'refs/remotes/origin/work')).toBe(true);
    await expect(computeDiffStats({ ...STATS, worktree: c })).rejects.toBeInstanceOf(DiffBaseError);
    await expect(computeDiffStats({ ...STATS, worktree: c })).rejects.toThrow(/could not be asked/);
    await expect(computeCardDiff(c, 'work')).rejects.toThrow(/could not be asked/);
  });

  it('T5b: the base is missing on origin and the local one is not a recorded tip: refused', async () => {
    const { c, repo } = setup();
    await knowClone(c); // the clone's tips are seeded; a later hand commit on the local base is not trusted
    sh(repo.origin, 'git', ['branch', '-D', 'work']);
    sh(c, 'git', ['checkout', '-q', 'work']);
    write(c, 'hand.txt', 'hand\n');
    commit(c, 'hand commit on the local base');
    sh(c, 'git', ['checkout', '-q', 'aom/C-1']);
    await expect(computeDiffStats({ ...STATS, worktree: c })).rejects.toThrow(/missing on origin/);
    await expect(computeCardDiff(c, 'work')).rejects.toThrow(/missing on origin/);
  });

  it('T5c: no remote and a base that is not a recorded tip: refused; a recorded one is used', async () => {
    const { c } = setup();
    sh(c, 'git', ['remote', 'remove', 'origin']);
    await knowClone(c); // the clone's tips are seeded as they are now (records are keyed by the remote)
    const recorded = await computeCardDiff(c, 'work');
    expect(recorded.diff.base).toBe('work');
    expect(recorded.refs?.baseFrom).toBe('recorded');
    sh(c, 'git', ['checkout', '-q', 'work']);
    write(c, 'hand.txt', 'hand\n');
    commit(c, 'hand commit on the local base');
    sh(c, 'git', ['checkout', '-q', 'aom/C-1']);
    await expect(computeDiffStats({ ...STATS, worktree: c })).rejects.toBeInstanceOf(DiffBaseError);
    await expect(computeCardDiff(c, 'work')).rejects.toBeInstanceOf(DiffBaseError);
  });

  it('T5d: no remote, the card in a linked worktree: the base the clone recorded is used; an unrecorded one is refused', async () => {
    const { c, repo } = setup();
    sh(c, 'git', ['remote', 'remove', 'origin']);
    sh(c, 'git', ['checkout', '-q', '--detach']);
    const wt = join(repo.root, 'card-wt');
    sh(c, 'git', ['worktree', 'add', '-q', wt, 'aom/C-1']);
    await knowClone(c); // as the start-up seeding does: records go through the clone path
    const recorded = await computeCardDiff(wt, 'work');
    expect(recorded.diff.base).toBe('work');
    expect(recorded.refs?.baseFrom).toBe('recorded');
    await expect(computeDiffStats({ ...STATS, worktree: wt })).resolves.toBeTruthy();
    sh(c, 'git', ['checkout', '-q', 'work']);
    write(c, 'hand.txt', 'hand\n');
    commit(c, 'hand commit on the local base');
    await expect(computeDiffStats({ ...STATS, worktree: wt })).rejects.toBeInstanceOf(DiffBaseError);
    await expect(computeCardDiff(wt, 'work')).rejects.toThrow(/not one this runner made or recorded/);
  });
});

describe('honest cards: the main branch now comes from origin (changes explained in the design report, section 5)', () => {
  it('T6: no local origin/HEAD: the merge of main is no longer counted as the card’s change', async () => {
    const { c } = setup({ setHead: false });
    if (hasRef(c, 'refs/remotes/origin/HEAD'))
      sh(c, 'git', ['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);
    const { cd, stats } = await measure(c);
    expect([...cd.changedPaths].sort()).toEqual(OWN);
    // before: src/auth/secret-store.ts and migrations/001.sql were counted too
    expect(stats.files).toBe(2);
    expect(cd.refs?.main?.branch).toBe('main');
  });

  it('T7: a stale local origin/HEAD: origin’s current default branch is excluded', async () => {
    const { c, repo } = setup();
    sh(c, 'git', [
      'push',
      'origin',
      `${sh(repo.origin, 'git', ['rev-list', '--max-parents=0', 'main'])}:refs/heads/old`,
    ]);
    sh(c, 'git', ['fetch', 'origin']);
    sh(c, 'git', ['remote', 'set-head', 'origin', 'old']);
    const refs = await reviewRefs(c, 'work');
    expect(refs.main?.branch).toBe('main');
    const { cd, stats } = await measure(c);
    expect([...cd.changedPaths].sort()).toEqual(OWN);
    expect(stats.files).toBe(2);
  });
});

describe('one resolution per handoff', () => {
  it('T8: refs resolved once are used without asking origin again; the stats and the diff agree', async () => {
    const { c, repo } = setup();
    const refs = await reviewRefs(c, 'work');
    expect(refs).toMatchObject({
      baseBranch: 'work',
      baseSha: sh(repo.origin, 'git', ['rev-parse', 'work']),
      label: 'origin/work',
      baseFrom: 'origin',
      main: { branch: 'main', sha: sh(repo.origin, 'git', ['rev-parse', 'main']) },
    });
    sh(c, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'missing.git')]);
    const stats = await computeDiffStats({ ...STATS, worktree: c, refs });
    const cd = await computeCardDiff(c, 'work', undefined, refs);
    expect(stats.files).toBe(cd.changedPaths.length);
    expect(cd.diff.base).toBe('origin/work');
  });

  it('T8: originBaseAndHeadIn reads the base tip and origin’s default branch in one ls-remote', async () => {
    const { c, repo } = setup();
    const both = await withMergeRepo(c, (mr) => originBaseAndHeadIn(mr, 'work'));
    expect(both).toEqual({
      tip: sh(repo.origin, 'git', ['rev-parse', 'work']),
      head: { branch: 'main', sha: sh(repo.origin, 'git', ['rev-parse', 'main']) },
    });
    const missing = await withMergeRepo(c, (mr) => originBaseAndHeadIn(mr, 'nope'));
    expect(missing.tip).toBeNull();
    expect(missing.head?.branch).toBe('main');
    sh(repo.origin, 'git', ['symbolic-ref', 'HEAD', 'refs/heads/unborn']);
    const unborn = await withMergeRepo(c, (mr) => originBaseAndHeadIn(mr, 'work'));
    expect(unborn.head).toBeNull();
    expect(unborn.tip).toBe(both.tip);
  });
});

describe('dropLocalOnlyCommits with the resolved base', () => {
  it('T9: a known origin tip gives the same result; a known missing base drops nothing', async () => {
    const { c, repo } = setup();
    const originSha = sh(repo.origin, 'git', ['rev-parse', 'work']);
    const head = sh(c, 'git', ['rev-parse', 'HEAD']);
    expect(await dropLocalOnlyCommits(c, 'work')).toEqual([]);
    expect(
      await dropLocalOnlyCommits(c, 'work', null, null, undefined, 'build handoff', { originSha }),
    ).toEqual([]);
    expect(
      await dropLocalOnlyCommits(c, 'work', null, null, undefined, 'build handoff', { originSha: null }),
    ).toEqual([]);
    expect(sh(c, 'git', ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('T9: a commit only on the local base is left out the same way with a known origin tip', async () => {
    const run = async (known: boolean) => {
      const { c, repo } = setup();
      sh(c, 'git', ['checkout', '-q', 'work']);
      write(c, 'hand.txt', 'hand\n');
      const hand = commit(c, 'hand commit on the local base');
      sh(c, 'git', ['checkout', '-q', '-b', 'aom/C-2']);
      write(c, 'card.txt', 'card\n');
      commit(c, 'the card');
      // as at the handoff: the refs are resolved (and fetched into the private repository) first
      const refs = known ? await reviewRefs(c, 'work') : null;
      if (refs) expect(refs.baseSha).toBe(sh(repo.origin, 'git', ['rev-parse', 'work']));
      const dropped = await dropLocalOnlyCommits(
        c,
        'work',
        null,
        null,
        undefined,
        'build handoff',
        refs ? { originSha: refs.baseSha } : undefined,
      );
      return {
        hand,
        dropped: dropped.map((d) => d.sha),
        files: sh(c, 'git', ['ls-tree', '-r', '--name-only', 'HEAD']),
      };
    };
    const without = await run(false);
    const withKnown = await run(true);
    expect(without.dropped).toEqual([without.hand]);
    expect(withKnown.dropped).toEqual([withKnown.hand]);
    expect(withKnown.files).toBe(without.files);
    expect(withKnown.files).not.toContain('hand.txt');
  });
});
