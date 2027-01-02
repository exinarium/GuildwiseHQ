/**
 * Which reports are review or test verdicts, and so must be bound to the runner's record of the card branch tip. The
 * shift's stage and outcome decide, never the role that works it: a custom role at a review or test stage sends verdicts
 * exactly like the built-in reviewer or tester.
 */
import { type ShiftBrief, type VerdictKind, verdictKindOfStage } from '@aom/shared';

/** Which verdict this report is: the server's word for the outcome, else (an older server) the stage id. */
export function reportVerdictKind(
  shift: Pick<ShiftBrief['shift'], 'stage' | 'outcomes'>,
  outcomeId: string,
): VerdictKind | null {
  const o = shift.outcomes.find((x) => x.id === outcomeId);
  if (o && o.verdict !== undefined) return o.verdict;
  return verdictKindOfStage(shift.stage);
}

/**
 * How a verdict's head is bound: a test verdict of a role that may commit measures its own commits (`tester`); any other
 * verdict must still be at the commit the shift started at (`reviewer`).
 */
export function verdictHeadPath(kind: VerdictKind, mayCommit: boolean): 'reviewer' | 'tester' {
  return kind === 'test' && mayCommit ? 'tester' : 'reviewer';
}
