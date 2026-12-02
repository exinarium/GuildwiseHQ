import { CHANGED_PATHS_MAX, capDiff, type DiffUpload } from '@aom/shared';
import {
  baseRef,
  cardPlaceholders,
  type DiffWhere,
  diffRunIn,
  ingestForDiff,
  originHeadSha,
  ownChangedPaths,
  scoped,
} from './diffstat.ts';
import { gitOk, hasRemote, revParse } from './git.ts';
import { baseMissingOnOrigin, trustedLocalBase } from './local-only.ts';
import {
  cloneRootOf,
  fetchOrigin,
  hasCommitIn,
  originTipStrictIn,
  revParseIn,
  withMergeRepo,
} from './merge-repo.ts';

/** gate-fixes-2 S9 (R3-S3): the review diff base could not be read from origin; the handoff is refused (fail closed). */
export class DiffBaseError extends Error {}

export interface CardDiff {
  headSha: string;
  /** Paths of the card diff (`<base>...HEAD`), for the server's high-risk flag and the area E2E mapping. */
  changedPaths: string[];
  diff: DiffUpload;
}

/**
 * What the server keeps from a build handoff (lean team): the commit the branch is at (the build evidence is bound to it),
 * the paths the card changes and the unified diff `<base>...HEAD`, capped at 2 MB with a note (`capDiff`). Taken after the
 * shift's autocommit, so what is measured is what the reviewers read.
 *
 * D1: the diff is read in the runner's private repository. Origin's base comes from origin, the card's commit from the
 * shared clone through upload-pack (every object hashed on arrival), so the reviewers see the content that would be
 * merged and a forged object in the shared store cannot hide a change. A git failure is an error, never an empty diff.
 */
export async function computeCardDiff(
  worktree: string,
  baseBranch: string,
  /** The host's credentials for origin (the project's app when it posts as one); absent: git's own. */
  auth?: { args: string[]; env: Record<string, string> },
): Promise<CardDiff> {
  const label = await baseRef(worktree, baseBranch);
  const clone = await cloneRootOf(worktree);
  if (!clone) throw new DiffBaseError(`${worktree} is not in a git clone`);
  return withMergeRepo(clone, async (mr) => {
    // gate-fixes-2 S9: with a remote the base is origin's tip read with ls-remote (a sha), so a `refs/remotes/origin/<base>`
    // an agent session forged cannot change what the reviewers read; it fails closed (R3-S3)
    let base: string;
    let fromShared: string | null = null;
    if (await hasRemote(worktree)) {
      let sha: string | null;
      try {
        sha = await originTipStrictIn(mr, baseBranch, auth);
      } catch (err) {
        throw new DiffBaseError(`origin could not be asked for ${baseBranch}: ${String(err).slice(0, 300)}`);
      }
      if (sha) {
        // always fetched: what is in the private repository came from origin, hashed on arrival
        await fetchOrigin(mr, [baseBranch], auth);
        if (!(await hasCommitIn(mr, sha)))
          throw new DiffBaseError(`origin's ${baseBranch} (${sha.slice(0, 10)}) could not be fetched`);
        base = sha;
      } else {
        // gate-fixes-4 Rework 1: origin has no such branch; the local one only when its tip is trusted (fail closed)
        const local = await trustedLocalBase(worktree, baseBranch);
        if (!local) throw new DiffBaseError(baseMissingOnOrigin(baseBranch));
        base = fromShared = local;
      }
    } else {
      const local = await revParse(worktree, label);
      if (!local) throw new DiffBaseError(`the diff base ${label} was not found`);
      base = fromShared = local;
    }
    const headSha = await gitOk(worktree, ['rev-parse', 'HEAD']);
    const mainSha = await originHeadSha(worktree);
    const bad = await ingestForDiff(mr, [
      { sha: headSha, what: `the card's commit ${headSha.slice(0, 10)}` },
      { sha: mainSha, what: 'the main branch' },
      { sha: fromShared, what: `the diff base ${label}` },
    ]);
    if (bad)
      throw new DiffBaseError(
        `the card's commit ${headSha.slice(0, 10)} could not be read into the runner's private repository: ${bad}`,
      );
    const run = diffRunIn(mr, headSha);
    const where: DiffWhere = { head: headSha, run };
    // A branch that merged `main` (or the working branch) in: only what the card itself changed, not what the merge brought.
    // sandbox placeholders a commit put on the branch are not the card's change: not shown to the reviewers
    const hide = await cardPlaceholders(worktree, base, where);
    const own = (await ownChangedPaths(worktree, base, mainSha, where))?.filter((p) => !hide.has(p)) ?? null;
    const none = { exitCode: 0, stdout: '', stderr: '' };
    const names =
      own?.length === 0
        ? none
        : await run(scoped(['diff', '--name-only', '-z', `${base}...${headSha}`], own, hide));
    if (names.exitCode !== 0)
      throw new DiffBaseError(
        `the review diff could not be read: ${(names.stderr || names.stdout).trim().slice(0, 300)}`,
      );
    const changedPaths = names.stdout.split('\0').filter(Boolean).slice(0, CHANGED_PATHS_MAX);
    const d =
      own?.length === 0
        ? none
        : await run(scoped(['diff', '--no-color', '--no-ext-diff', '-M', `${base}...${headSha}`], own, hide));
    if (d.exitCode !== 0)
      throw new DiffBaseError(
        `the review diff could not be read: ${(d.stderr || d.stdout).trim().slice(0, 300)}`,
      );
    const capped = capDiff(d.stdout);
    const baseSha = await revParseIn(mr, base);
    return {
      headSha,
      changedPaths,
      diff: {
        text: capped.text,
        bytes: capped.bytes,
        truncated: capped.truncated,
        base: label,
        ...(baseSha ? { baseSha } : {}),
      },
    };
  });
}
