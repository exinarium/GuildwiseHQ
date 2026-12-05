import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ledgerRepoKey } from '../src/git/branch-ledger.ts';
import {
  BranchMoves,
  type RunnerMove,
  recordBranchMove,
  runnerChain,
  runnerMoveNote,
  setBranchMoves,
} from '../src/git/branch-moves.ts';
import { casUpdateRef, git, moveBranchAt, setBranchMoveRecorder } from '../src/git/git.ts';
import { sealBranch } from '../src/git/sign-off.ts';
import { type GuardInput, runGuard, snapshotBranches, snapshotDirty } from '../src/shifts/guard.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const reviewer = BUILTIN_ROLES.find((r) => r.key === 'reviewer')!;
const preReviewer = BUILTIN_ROLES.find((r) => r.key === 'pre_reviewer')!;
const ID = { name: 'Bot Name', email: 'bot@example.test' };
const CARD = 'GWP-70';
const BRANCH = 'card';

let store: BranchMoves;
beforeEach(() => {
  store = new BranchMoves(join(tmp(), 'branch-moves.json'));
  setBranchMoves(store);
  setBranchMoveRecorder(recordBranchMove);
});
afterEach(() => {
  setBranchMoves(null);
  setBranchMoveRecorder(null);
});

function commitFile(dir: string, file: string, content: string, msg = `Add ${file}`): void {
  writeFileSync(join(dir, file), content);
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '-m', msg]);
}

/** A card branch with two unsigned commits, checked out in the clone; the read-only shift starts here. */
async function card(role: 'reviewer' | 'pre_reviewer' = 'reviewer') {
  const repo = makeRepo();
  const wt = repo.clone;
  sh(wt, 'git', ['checkout', '-q', '-b', BRANCH]);
  commitFile(wt, 'a.txt', 'a\n');
  commitFile(wt, 'b.txt', 'b\n');
  const startSha = sh(wt, 'git', ['rev-parse', 'HEAD']);
  const branchesAtStart = await snapshotBranches(wt);
  const dirtyAtStart = await snapshotDirty(wt);
  const accepted: Array<{ from: string; to: string; links: RunnerMove[] }> = [];
  const input = (over: Partial<GuardInput> = {}): GuardInput => ({
    worktree: wt,
    roleKey: role,
    permissions: role === 'reviewer' ? reviewer.permissions : preReviewer.permissions,
    branchName: BRANCH,
    startSha,
    branchesAtStart,
    e2eGlobs: ['e2e/**'],
    dirtyAtStart,
    baseBranch: 'main',
    cardRef: CARD,
    projectKey: 'GWP',
    onRunnerMoveAccepted: (m) => accepted.push(m),
    ...over,
  });
  return { repo, wt, startSha, input, accepted };
}

const head = (dir: string) => sh(dir, 'git', ['rev-parse', 'HEAD']);

/** The base moves on origin, and a merge of it into the card branch is made (detached), returned unmoved. */
function baseMergeOf(t: { repo: { origin: string; root: string }; wt: string }): string {
  const other = join(tmp(), 'other');
  sh(t.repo.root, 'git', ['clone', '-q', t.repo.origin, other]);
  commitFile(other, 'base.txt', 'base\n', 'Base moves');
  sh(other, 'git', ['push', '-q', 'origin', 'main']);
  sh(t.wt, 'git', ['fetch', '-q', 'origin']);
  const tip = head(t.wt);
  sh(t.wt, 'git', ['checkout', '-q', '--detach', tip]);
  sh(t.wt, 'git', ['merge', '-q', '--no-ff', '-m', 'Merge base', 'origin/main']);
  const merge = head(t.wt);
  sh(t.wt, 'git', ['checkout', '-q', BRANCH]);
  return merge;
}

/** The runner's conflict fast-forward of the checked-out card branch to `to`, tagged for `cardRef`. */
async function conflictFastForward(wt: string, to: string, cardRef = CARD): Promise<void> {
  const r = await moveBranchAt(
    wt,
    BRANCH,
    head(wt),
    'conflict resolution fast-forward',
    () => git(wt, ['merge', '--ff-only', to]),
    ['merge', '--abort'],
    { cardRef, kind: 'conflict-merge' },
  );
  expect(r.ok).toBe(true);
}

const TODAY = (startSha: string) => ({
  rule: 'reviewer_modified_code',
  detail: 'This role must not change code but the worktree changed: HEAD moved',
  startSha,
});

describe('a read-only shift is not blamed for the runner moves it recorded', () => {
  it('a same-tree sign-off during a reviewer shift: no violation, and the sign-off note', async () => {
    const t = await card();
    const r = await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: CARD });
    expect(r.rewritten).toBe(2);
    const signed = head(t.wt);
    expect(signed).not.toBe(t.startSha);
    expect(store.entries()).toMatchObject([
      {
        branch: BRANCH,
        cardRef: CARD,
        from: t.startSha,
        to: signed,
        kind: 'sign-off',
        why: 'sign off commits',
      },
    ]);
    expect(store.entries()[0]?.repo).toBe(await ledgerRepoKey(t.wt));

    expect(await runGuard(t.input())).toEqual([]);
    expect(t.accepted).toHaveLength(1);
    const a = t.accepted[0]!;
    expect([a.from, a.to]).toEqual([t.startSha, signed]);
    expect(runnerMoveNote(a.from, a.to, a.links)).toBe(
      `HEAD moved by the runner (sign-off): ${t.startSha.slice(0, 8)} -> ${signed.slice(0, 8)}, accepted`,
    );
  });

  it('the record outlives the process: a new store on the same file still accepts the move', async () => {
    const t = await card();
    await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: CARD });
    setBranchMoves(new BranchMoves(store.file));
    expect(await runGuard(t.input())).toEqual([]);
  });

  it('a recorded conflict merge before a pre-review: no violation (the merged files do not count), conflict merge note', async () => {
    const t = await card('pre_reviewer');
    const merge = baseMergeOf(t);
    await conflictFastForward(t.wt, merge);
    expect(head(t.wt)).toBe(merge);
    expect(await runGuard(t.input())).toEqual([]);
    const a = t.accepted[0]!;
    expect(runnerMoveNote(a.from, a.to, a.links)).toBe(
      `HEAD moved by the runner (conflict merge): ${t.startSha.slice(0, 8)} -> ${merge.slice(0, 8)}, accepted`,
    );
  });

  it('a chain: conflict merge, then sign-off', async () => {
    const t = await card();
    const merge = baseMergeOf(t);
    await conflictFastForward(t.wt, merge);
    expect((await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: CARD })).rewritten).toBe(
      3,
    );
    const signed = head(t.wt);
    expect(await runGuard(t.input())).toEqual([]);
    const a = t.accepted[0]!;
    expect(a.links.map((l) => l.kind)).toEqual(['conflict-merge', 'sign-off']);
    expect(runnerMoveNote(a.from, a.to, a.links)).toBe(
      `HEAD moved by the runner (conflict merge + sign-off): ${t.startSha.slice(0, 8)} -> ${signed.slice(0, 8)}, accepted`,
    );
  });

  it('dirty files are still judged after an accepted move', async () => {
    const t = await card();
    await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: CARD });
    writeFileSync(join(t.wt, 'a.txt'), 'edited\n');
    expect((await runGuard(t.input())).map((v) => [v.rule, v.detail])).toEqual([
      ['reviewer_modified_code', 'This role must not change code but the worktree changed: a.txt'],
    ]);
  });
});

describe('everything else still fails exactly as today', () => {
  const rules = async (input: GuardInput) =>
    (await runGuard(input)).map((v) => ({ rule: v.rule, detail: v.detail, startSha: input.startSha }));

  it('an unrecorded HEAD move', async () => {
    const t = await card();
    sh(t.wt, 'git', ['commit', '-q', '--amend', '-m', 'Reworded']);
    expect(await rules(t.input())).toEqual([TODAY(t.startSha)]);
    expect(t.accepted).toEqual([]);
    // a pre-reviewer gets its own code, as today
    expect(
      (await runGuard(t.input({ roleKey: 'pre_reviewer', permissions: preReviewer.permissions }))).map(
        (v) => v.rule,
      ),
    ).toEqual(['readonly_role_modified_code']);
  });

  it('an untagged sign-off (no card ref) is not recorded and not accepted', async () => {
    const t = await card();
    await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID });
    expect(store.entries()).toEqual([]);
    expect(await rules(t.input())).toEqual([TODAY(t.startSha)]);
  });

  it('a recorded sign-off-like rewrite whose tree differs', async () => {
    const t = await card();
    writeFileSync(join(t.wt, 'b.txt'), 'changed\n');
    sh(t.wt, 'git', ['add', '-A']);
    const tree = sh(t.wt, 'git', ['write-tree']);
    const other = sh(t.wt, 'git', ['commit-tree', tree, '-p', `${t.startSha}^`, '-m', 'Add b']);
    const r = await moveBranchAt(
      t.wt,
      BRANCH,
      t.startSha,
      'sign off commits',
      () => git(t.wt, ['reset', '-q', '--hard', other]),
      undefined,
      { cardRef: CARD, kind: 'sign-off' },
    );
    expect(r.ok).toBe(true);
    expect(store.entries()).toHaveLength(1);
    expect((await runGuard(t.input())).map((v) => [v.rule, v.detail])).toEqual([
      ['reviewer_modified_code', 'This role must not change code but the worktree changed: b.txt'],
    ]);
    expect(t.accepted).toEqual([]);
  });

  it('a recorded move that adds a commit (same tree)', async () => {
    const t = await card();
    const tree = sh(t.wt, 'git', ['rev-parse', 'HEAD^{tree}']);
    const extra = sh(t.wt, 'git', ['commit-tree', tree, '-p', t.startSha, '-m', 'Empty']);
    expect(
      (
        await casUpdateRef(t.wt, `refs/heads/${BRANCH}`, extra, t.startSha, 'sign off commits', {
          cardRef: CARD,
          kind: 'sign-off',
        })
      ).exitCode,
    ).toBe(0);
    expect(store.entries()).toHaveLength(1);
    expect(await rules(t.input())).toEqual([TODAY(t.startSha)]);
  });

  it('an agent commit on top of an accepted sign-off', async () => {
    const t = await card();
    await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: CARD });
    sh(t.wt, 'git', ['commit', '-q', '--allow-empty', '-m', 'Agent']);
    expect(await rules(t.input())).toEqual([TODAY(t.startSha)]);
    expect(t.accepted).toEqual([]);
  });

  it('a move recorded for another card, or for another branch', async () => {
    const t = await card();
    await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: 'GWP-99' });
    expect(store.entries()).toHaveLength(1);
    expect(await rules(t.input())).toEqual([TODAY(t.startSha)]);
    const m = store.entries()[0]!;
    store.record({ ...m, branch: 'other', cardRef: CARD });
    expect(await rules(t.input())).toEqual([TODAY(t.startSha)]);
    // the same record for this card and branch is accepted (the control)
    store.record({ ...m, cardRef: CARD });
    expect(await runGuard(t.input())).toEqual([]);
  });

  it('a chain with a gap', async () => {
    const t = await card();
    const merge = baseMergeOf(t);
    // the branch moves to the merge without a record, then a recorded sign-off
    sh(t.wt, 'git', ['merge', '-q', '--ff-only', merge]);
    await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: CARD });
    expect(store.entries()).toHaveLength(1);
    expect((await runGuard(t.input())).map((v) => v.rule)).toEqual(['reviewer_modified_code']);
  });

  it('a recorded conflict move that is not a merge', async () => {
    const t = await card('pre_reviewer');
    commitFile(t.wt, 'c.txt', 'c\n');
    const plain = head(t.wt);
    sh(t.wt, 'git', ['reset', '-q', '--keep', t.startSha]);
    await conflictFastForward(t.wt, plain);
    expect((await runGuard(t.input())).map((v) => v.rule)).toEqual(['readonly_role_modified_code']);
  });

  it('no store, no card ref, or no base branch: not accepted', async () => {
    const t = await card();
    await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: CARD });
    const { cardRef: _c, ...noCard } = t.input();
    expect(await rules(noCard)).toEqual([TODAY(t.startSha)]);
    const { baseBranch: _b, ...noBase } = t.input();
    expect(await rules(noBase)).toEqual([TODAY(t.startSha)]);
    setBranchMoves(null);
    expect(await rules(t.input())).toEqual([TODAY(t.startSha)]);
  });

  it('a role that commits is judged as before (runnerChain is never consulted)', async () => {
    const t = await card();
    const builder = BUILTIN_ROLES.find((r) => r.key === 'builder')!;
    await sealBranch(t.wt, { branch: BRANCH, base: 'main', id: ID, cardRef: CARD });
    expect(await runGuard(t.input({ roleKey: 'builder', permissions: builder.permissions }))).toEqual([]);
    expect(t.accepted).toEqual([]);
  });
});

describe('runnerChain', () => {
  it('returns null when HEAD did not move', async () => {
    const t = await card();
    expect(await runnerChain(t.input(), t.startSha)).toBeNull();
  });
});
