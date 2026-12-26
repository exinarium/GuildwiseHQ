import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FinalizeExecutePayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type ChainCard, landChain } from '../src/git/completion.ts';
import type { PrCreator } from '../src/git/gh.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

cleanupTmp();

const REPO_ID = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const pr: PrCreator = { create: async () => ({}) };

/** A card branch with one commit in its own worktree. */
async function card(repo: TestRepo, n: number, file = `thing-${n}.txt`, text = `thing ${n}\n`) {
  const branch = `aom/toy-${n}-thing`;
  const path = join(tmp(), `wt-${n}`);
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: REPO_ID,
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'main',
      branchName: branch,
    },
    defaultPath: path,
  });
  writeFileSync(join(path, file), text);
  sh(path, 'git', ['add', '-A']);
  sh(path, 'git', ['commit', '-m', `add thing ${n}`]);
  const sha = sh(path, 'git', ['rev-parse', 'HEAD']);
  const payload: FinalizeExecutePayload = {
    cardId: `019e3f6a-7b1c-7a2d-8c3e-0123456789c${n}`,
    ref: `TOY-${n}`,
    title: `Add thing ${n}`,
    projectKey: 'TOY',
    action: 'merge',
    repoId: REPO_ID,
    remoteUrlNormalized: repo.remoteNormalized,
    baseBranch: 'main',
    branchName: branch,
    worktreePath: path,
    expectedSha: sha,
  };
  const c: ChainCard = {
    sha,
    input: {
      payload,
      repoPath: repo.clone,
      worktreePath: path,
      worktreesDir: '/',
      integrationDir: join(tmp(), 'integration'),
      pr,
    },
  };
  return c;
}

/** What the merge-check service tests: each card merged `--no-ff` onto the base in order; the final tree. */
function testedTree(repo: TestRepo, base: string, shas: string[]): string {
  let tip = base;
  let tree = '';
  for (const sha of shas) {
    tree = sh(repo.clone, 'git', ['merge-tree', '--write-tree', tip, sha]);
    tip = sh(repo.clone, 'git', ['commit-tree', tree, '-p', tip, '-p', sha, '-m', 'tested']);
  }
  return tree;
}

const originMain = (repo: TestRepo) => sh(repo.origin, 'git', ['rev-parse', 'main']);

describe('landChain (mergecheck.land)', () => {
  it('lands two tested cards in one push with exactly the tested tree', async () => {
    const repo = makeRepo();
    const a = await card(repo, 1);
    const b = await card(repo, 2);
    const base = originMain(repo);
    const tree = testedTree(repo, base, [a.sha, b.sha]);
    const r = await landChain({ baseSha: base, tree, cards: [a, b] });
    expect(r.baseMoved).toBeUndefined();
    expect(r.treeMismatch).toBeUndefined();
    expect(r.cards.map((c) => c.ok)).toEqual([true, true]);
    const tip = originMain(repo);
    expect(r.cards[1]?.mergeCommit).toBe(tip);
    expect(sh(repo.origin, 'git', ['rev-parse', 'main^{tree}'])).toBe(tree);
    // two --no-ff merges on the first-parent line, the first on the tested base
    expect(sh(repo.origin, 'git', ['log', '--first-parent', '--format=%s', 'main']).split('\n')).toEqual([
      'Merge Add thing 2',
      'Merge Add thing 1',
      'initial',
    ]);
    expect(sh(repo.origin, 'git', ['rev-parse', `${r.cards[0]?.mergeCommit}^1`])).toBe(base);
    // the card commits landed as tested, not rebased
    expect(sh(repo.origin, 'git', ['rev-parse', 'main^2'])).toBe(b.sha);
  });

  it('a redelivered landing reports the landed chain again and pushes nothing', async () => {
    const repo = makeRepo();
    const a = await card(repo, 1);
    const b = await card(repo, 2);
    const base = originMain(repo);
    const tree = testedTree(repo, base, [a.sha, b.sha]);
    await landChain({ baseSha: base, tree, cards: [a, b] });
    const tip = originMain(repo);
    const again = await landChain({ baseSha: base, tree, cards: [a, b] });
    expect(again.baseMoved).toBeUndefined();
    expect(again.cards.map((c) => c.ok)).toEqual([true, true]);
    expect(originMain(repo)).toBe(tip);
    expect(sh(repo.origin, 'git', ['log', '--format=%s', 'main']).match(/Merge Add thing 1/g)).toHaveLength(
      1,
    );
  });

  it('refuses before touching a card when origin moved since the test', async () => {
    const repo = makeRepo();
    const a = await card(repo, 1);
    const base = originMain(repo);
    const tree = testedTree(repo, base, [a.sha]);
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', repo.origin, other]);
    writeFileSync(join(other, 'other.txt'), 'other\n');
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-m', 'someone else']);
    sh(other, 'git', ['push', 'origin', 'HEAD:main']);
    const moved = originMain(repo);
    const r = await landChain({ baseSha: base, tree, cards: [a] });
    expect(r.baseMoved).toBe(true);
    expect(r.baseNow).toBe(moved);
    expect(r.cards[0]?.ok).toBe(false);
    expect(originMain(repo)).toBe(moved);
    expect(sh(a.input.worktreePath, 'git', ['rev-parse', 'HEAD'])).toBe(a.sha);
  });

  it('pushes nothing when the composed tree is not the tested tree', async () => {
    const repo = makeRepo();
    const a = await card(repo, 1);
    const b = await card(repo, 2);
    const base = originMain(repo);
    // tested: only card 1; asked to land 1 and 2 with that tree
    const tree = testedTree(repo, base, [a.sha]);
    const r = await landChain({ baseSha: base, tree, cards: [a, b] });
    expect(r.treeMismatch).toBe(true);
    expect(r.cards.every((c) => !c.ok)).toBe(true);
    expect(originMain(repo)).toBe(base);
  });

  it('stops at a card whose head is not the tested commit; nothing is pushed', async () => {
    const repo = makeRepo();
    const a = await card(repo, 1);
    const b = await card(repo, 2);
    const base = originMain(repo);
    const tree = testedTree(repo, base, [a.sha, b.sha]);
    const moved: ChainCard = {
      ...b,
      input: { ...b.input, payload: { ...b.input.payload, expectedSha: a.sha } },
    };
    const r = await landChain({ baseSha: base, tree, cards: [a, moved] });
    // the card before it was prepared but did not land: it has no result, only the card that stopped has one
    expect(r.firstIndex).toBe(1);
    expect(r.cards).toHaveLength(1);
    expect(r.cards[0]).toMatchObject({ ok: false, headMoved: true });
    expect(r.cards.some((c) => c.ok)).toBe(false);
    expect(originMain(repo)).toBe(base);
  });

  it('stops at a card whose branch carries a cancelled card commit; nothing is pushed', async () => {
    const repo = makeRepo();
    const a = await card(repo, 1);
    const b = await card(repo, 2);
    const base = originMain(repo);
    const tree = testedTree(repo, base, [a.sha, b.sha]);
    const carrying: ChainCard = {
      ...b,
      input: { ...b.input, payload: { ...b.input.payload, excludedCommits: [{ sha: b.sha, ref: 'TOY-9' }] } },
    };
    const r = await landChain({ baseSha: base, tree, cards: [a, carrying] });
    expect(r.firstIndex).toBe(1);
    expect(r.cards).toHaveLength(1);
    expect(r.cards[0]?.ok).toBe(false);
    expect(r.cards[0]?.error).toMatch(/carries commit .* of cancelled TOY-9/);
    expect(originMain(repo)).toBe(base);
  });

  it('stops at a card still built on another card branch; nothing is pushed', async () => {
    const repo = makeRepo();
    const a = await card(repo, 1);
    const b = await card(repo, 2);
    const base = originMain(repo);
    const tree = testedTree(repo, base, [a.sha, b.sha]);
    const stacked: ChainCard = {
      ...b,
      input: {
        ...b.input,
        payload: {
          ...b.input.payload,
          stack: { baseCardRef: 'TOY-1', baseSha: a.sha },
        },
      },
    };
    const r = await landChain({ baseSha: base, tree, cards: [a, stacked] });
    expect(r.firstIndex).toBe(1);
    expect(r.cards[0]?.ok).toBe(false);
    expect(r.cards[0]?.error).toMatch(/is built on TOY-1's branch/);
    expect(originMain(repo)).toBe(base);
  });

  it('refuses a chain that mixes working branches', async () => {
    const repo = makeRepo();
    const a = await card(repo, 1);
    const b = await card(repo, 2);
    const other: ChainCard = {
      ...b,
      input: { ...b.input, payload: { ...b.input.payload, baseBranch: 'dev' } },
    };
    const r = await landChain({ baseSha: originMain(repo), tree: 'x'.repeat(40), cards: [a, other] });
    expect(r.cards[0]?.ok).toBe(false);
    expect(originMain(repo)).toBe(sh(repo.origin, 'git', ['rev-parse', 'main']));
  });
});
