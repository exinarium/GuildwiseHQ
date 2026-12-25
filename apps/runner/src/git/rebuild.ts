import type { CardRebuildPayload, CardRebuildResult, CommitAs } from '@aom/shared';
import { isSafeGitRef } from '@aom/shared';
import { git, hasRemote, moveBranchAt, originAuth, type RemoteAuth, revParse, ruleBTip } from './git.ts';
import type { BoundPostAs } from './identity.ts';
import { isAncestor } from './merged.ts';
import { restackCard } from './restack.ts';

export interface RebuildInput {
  /** The card's worktree (on the card branch). */
  worktree: string;
  /** The shared clone the worktree belongs to. */
  repoPath: string;
  payload: Pick<CardRebuildPayload, 'ref' | 'branchName' | 'workingBranch' | 'withoutSha' | 'signOff'>;
  commitAs?: CommitAs | null;
  postAs?: BoundPostAs | null;
  auth?: RemoteAuth;
}

/** The local ref that keeps the card branch's old head when it starts again from the working branch. */
export const rebuildBackupRef = (branch: string, head: string): string =>
  `refs/backup/${branch}/${head.slice(0, 12)}`;

/**
 * A cancelled dependency (`card.rebuild`): the card branch was built on the cancelled card's branch, at `withoutSha`.
 * Its own commits after that commit are replayed onto origin's tip of the working branch (a restack onto the working
 * branch from `withoutSha`). When the replay conflicts, or the result would still carry `withoutSha` (a branch with a
 * merge of its own is merged, not rebased), the branch starts again from the working branch instead: the old head is
 * kept under a local backup ref and the card's own commits are listed as `kept` to redo. Either way the branch is checked
 * at the end: it never carries `withoutSha`.
 */
export async function rebuildWithout(input: RebuildInput): Promise<CardRebuildResult> {
  const { worktree, payload: p } = input;
  const error = (message: string): CardRebuildResult => ({ ok: false, error: message });
  if (!isSafeGitRef(p.branchName) || !isSafeGitRef(p.workingBranch))
    return error(
      `refusing unsafe branch ${JSON.stringify(p.branchName)} / ${JSON.stringify(p.workingBranch)}`,
    );
  const head = await revParse(worktree, 'HEAD');
  if (!head) return error(`the worktree of ${p.ref} has no commit`);
  if (!(await isAncestor(worktree, p.withoutSha, head))) {
    // already without it (an earlier rebuild whose answer was lost): nothing to replay
    return { ok: true, outcome: 'rebased', headFrom: head, headTo: head, kept: [] };
  }
  const restacked = await restackCard({
    worktree,
    repoPath: input.repoPath,
    payload: { ...p, from: p.withoutSha, onto: { kind: 'working' } },
    noMerge: true,
    ...(input.commitAs !== undefined ? { commitAs: input.commitAs } : {}),
    ...(input.postAs !== undefined ? { postAs: input.postAs } : {}),
    ...(input.auth ? { auth: input.auth } : {}),
  });
  if (restacked.ok) {
    const now = (await revParse(worktree, 'HEAD')) ?? restacked.headTo;
    if (!(await isAncestor(worktree, p.withoutSha, now)))
      return { ok: true, outcome: 'rebased', headFrom: head, headTo: now, kept: [] };
  } else if (!('conflict' in restacked)) {
    return error('error' in restacked ? restacked.error : 'the rebuild failed');
  }
  // the restack kept the commit (the branch already contained the working tip, or it merged): cut it out directly
  const target = await workingTip(input);
  if ('error' in target) return error(target.error);
  const current = await revParse(worktree, 'HEAD');
  if (current && !(await isAncestor(worktree, p.withoutSha, target.sha))) {
    const moved = await moveBranchAt(
      worktree,
      p.branchName,
      current,
      `rebuild ${p.ref} on ${p.workingBranch} without cancelled ${p.withoutSha.slice(0, 12)}`,
      () => git(worktree, ['rebase', '-q', '--onto', target.sha, p.withoutSha]),
      ['rebase', '--abort'],
    );
    if (moved.ok && !(await isAncestor(worktree, p.withoutSha, moved.sha)))
      return { ok: true, outcome: 'rebased', headFrom: head, headTo: moved.sha, kept: [] };
  }
  return resetToWorking(input, head, target.sha);
}

/** Origin's tip of the working branch (fetched, Rule B), or why it could not be read. */
async function workingTip(input: RebuildInput): Promise<{ sha: string } | { error: string }> {
  const { worktree, payload: p } = input;
  if (!(await hasRemote(worktree)))
    return { error: `the clone has no origin: ${p.workingBranch} could not be read` };
  const a = await originAuth(worktree, input.auth);
  if (!a) return { error: 'no credentials for origin: the branch was not rebuilt' };
  await git(worktree, [...a.args, 'fetch', '--', 'origin', p.workingBranch], { env: a.env });
  const sha = await ruleBTip(worktree, p.workingBranch, a);
  return sha
    ? { sha }
    : { error: `origin's ${p.workingBranch} could not be read: the branch was not rebuilt` };
}

/** The branch starts again at origin's tip of the working branch; the old head is kept under a backup ref. */
async function resetToWorking(input: RebuildInput, head: string, target: string): Promise<CardRebuildResult> {
  const { worktree, payload: p } = input;
  const error = (message: string): CardRebuildResult => ({ ok: false, error: message });
  const current = await revParse(worktree, 'HEAD');
  if (!current) return error(`the worktree of ${p.ref} has no commit`);
  const kept = (
    await git(worktree, ['log', '--no-merges', '--reverse', '--format=%s', `${p.withoutSha}..${head}`])
  ).stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (await isAncestor(worktree, p.withoutSha, target))
    return error(
      `origin's ${p.workingBranch} itself contains ${p.withoutSha.slice(0, 12)}: the cancelled card's commit cannot be left out`,
    );
  const backup = rebuildBackupRef(p.branchName, head);
  const saved = await git(worktree, ['update-ref', backup, head]);
  if (saved.exitCode !== 0)
    return error(`could not keep the old head under ${backup}: ${saved.stderr.trim()}`);
  const moved = await moveBranchAt(
    worktree,
    p.branchName,
    current,
    `start ${p.ref} again from ${p.workingBranch} without cancelled ${p.withoutSha.slice(0, 12)}`,
    () => git(worktree, ['reset', '-q', '--hard', target]),
  );
  if (!moved.ok) return error(moved.reason);
  if (await isAncestor(worktree, p.withoutSha, moved.sha))
    return error(`the rebuilt branch still carries ${p.withoutSha.slice(0, 12)}`);
  return { ok: true, outcome: 'reset', headFrom: head, headTo: moved.sha, kept };
}
