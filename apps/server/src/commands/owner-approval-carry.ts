import { type ApprovalDiffWire, CHANGED_PATHS_MAX, classifyChangedPaths } from '@aom/shared';

export type ApprovalCarry =
  | { kept: true; from: string; paths: string[] }
  | { kept: false; from: string; codePaths: string[]; reason?: string };

const sha8 = (sha: string) => sha.slice(0, 8);

/**
 * Does the owner's approval of `approvedSha` carry over to the new head? Only when every path the runner reports as
 * changed between the two commits is non-code (tests, docs, changelog, what's-new). Anything unknown fails closed.
 */
export function approvalCarry(i: {
  approvedSha: string;
  headSha: string;
  diff: ApprovalDiffWire | undefined;
  e2eGlobs: readonly string[];
}): ApprovalCarry {
  const lapse = (reason: string): ApprovalCarry => ({
    kept: false,
    from: i.approvedSha,
    codePaths: [],
    reason,
  });
  const { diff } = i;
  if (!diff)
    return lapse('the runner did not report the changed paths (update the runner on this workstation)');
  if (diff.error)
    return lapse(`the changes since ${sha8(i.approvedSha)} could not be read: ${diff.error}`.slice(0, 500));
  if (diff.from !== i.approvedSha || diff.to !== i.headSha) return lapse('the runner compared other commits');
  if (diff.truncated) return lapse(`more than ${CHANGED_PATHS_MAX} paths changed`);
  const { code } = classifyChangedPaths(diff.paths, i.e2eGlobs);
  if (code.length > 0) return { kept: false, from: i.approvedSha, codePaths: code };
  return { kept: true, from: i.approvedSha, paths: diff.paths };
}
