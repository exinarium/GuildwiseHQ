import { type ApprovalDiffWire, classifyChangedPaths } from '@aom/shared';
import { carryBy, type VerdictCarry } from './verdict-binding.ts';

export type ApprovalCarry = VerdictCarry;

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
  return carryBy(
    { from: i.approvedSha, headSha: i.headSha, diff: i.diff },
    (paths) => classifyChangedPaths(paths, i.e2eGlobs).code,
  );
}
