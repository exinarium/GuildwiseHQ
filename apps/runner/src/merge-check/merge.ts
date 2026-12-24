import type { MergeCheckMerge } from '@aom/shared';

/**
 * The in-order merges of a merge-check job, done by the service outside the box in the throw-away checkout: hooks off,
 * no signing, a fixed identity, so no repository script runs outside the box. A conflict aborts the merge and is
 * answered with the card ref and the conflicting paths. The tested commit is pinned as `refs/merge-check/<jobId>` in the
 * clone so exactly it can land.
 */

export type GitRun = (
  cwd: string,
  args: string[],
  o?: { timeoutMs?: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const MERGE_TIMEOUT_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 120_000;

/** The fixed settings of every merge: no hooks, no signing, the service's identity. */
export const MERGE_GIT_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'merge.verifySignatures=false',
  '-c',
  'user.name=merge-check',
  '-c',
  'user.email=merge-check@localhost',
] as const;

export type MergeOutcome =
  | { ok: true; commit: string; tree: string; merges: Array<{ ref: string; commit: string }> }
  | { ok: false; conflict: { ref: string; files: string[] } }
  | { ok: false; problem: string };

/** The ref the tested commit is pinned under. */
export const pinRef = (jobId: string) => `refs/merge-check/${jobId}`;

export async function mergeOnto(o: {
  checkout: string;
  clonePath: string;
  merges: readonly MergeCheckMerge[];
  git: GitRun;
}): Promise<MergeOutcome> {
  const done: Array<{ ref: string; commit: string }> = [];
  for (const m of o.merges) {
    if (!(await hasCommit(o.git, o.clonePath, m.commit))) {
      await o.git(o.clonePath, ['fetch', 'origin', m.branch], { timeoutMs: FETCH_TIMEOUT_MS });
      if (!(await hasCommit(o.git, o.clonePath, m.commit)))
        await o.git(o.clonePath, ['fetch', 'origin', m.commit], { timeoutMs: FETCH_TIMEOUT_MS });
      if (!(await hasCommit(o.git, o.clonePath, m.commit)))
        return {
          ok: false,
          problem: `the commit ${m.commit} of ${m.ref} is not available in the workstation's clone`,
        };
    }
    const r = await o.git(
      o.checkout,
      [...MERGE_GIT_CONFIG, 'merge', '--no-ff', '--no-edit', '-m', `merge-check ${m.ref}`, m.commit],
      { timeoutMs: MERGE_TIMEOUT_MS },
    );
    if (r.exitCode !== 0) {
      const u = await o.git(o.checkout, ['diff', '--name-only', '--diff-filter=U']);
      const files = u.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 200);
      await o.git(o.checkout, ['merge', '--abort']);
      if (files.length) return { ok: false, conflict: { ref: m.ref.slice(0, 40), files } };
      return {
        ok: false,
        problem: `the merge of ${m.ref} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`,
      };
    }
    done.push({ ref: m.ref, commit: m.commit });
  }
  const head = await o.git(o.checkout, ['rev-parse', 'HEAD']);
  const tree = await o.git(o.checkout, ['rev-parse', 'HEAD^{tree}']);
  if (head.exitCode !== 0 || tree.exitCode !== 0)
    return { ok: false, problem: 'the merged commit could not be read' };
  return { ok: true, commit: head.stdout.trim(), tree: tree.stdout.trim(), merges: done };
}

async function hasCommit(git: GitRun, repo: string, sha: string): Promise<boolean> {
  const r = await git(repo, ['cat-file', '-e', `${sha}^{commit}`]);
  return r.exitCode === 0;
}

/** Pins the tested commit in the clone (`refs/merge-check/<jobId>`). */
export async function pinTested(
  git: GitRun,
  clonePath: string,
  jobId: string,
  commit: string,
): Promise<boolean> {
  const r = await git(clonePath, ['update-ref', pinRef(jobId), commit]);
  return r.exitCode === 0;
}

/** Drops a pruned job's pin. */
export async function unpinTested(git: GitRun, clonePath: string, jobId: string): Promise<void> {
  await git(clonePath, ['update-ref', '-d', pinRef(jobId)]).catch(() => undefined);
}
