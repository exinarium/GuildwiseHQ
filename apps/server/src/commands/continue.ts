/**
 * A stage whose shifts may end with `aom continue` (a builder's unfinished shift): a build stage. The brief offers the
 * command there (`shift.continueAllowed`) and `applyShiftReport` refuses it anywhere else.
 */
export const continueAllowedAt = (stage: { claimRole?: string | null } | undefined): boolean =>
  stage?.claimRole === 'builder';
