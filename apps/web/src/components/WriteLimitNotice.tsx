import { WRITE_LIMIT_UNKNOWN_NOTE } from '@aom/shared';
import { Callout } from './ui.tsx';

/**
 * Path-limited edit on a computer: the reason the architect or writer cannot be placed there (blocking), or the muted note
 * when the computer has not reported its write limit yet (not blocking). Nothing shows when it is proven or not needed.
 */
export function WriteLimitNotice({
  problem,
  unknown,
  testId = 'write-limit',
}: {
  problem: string | null;
  unknown: boolean;
  testId?: string;
}) {
  if (problem)
    return (
      <Callout tone="danger" role="alert" data-testid={`${testId}-problem`}>
        This agent cannot be placed here: {problem}
      </Callout>
    );
  if (unknown)
    return (
      <p className="text-xs text-subtle" data-testid={`${testId}-unknown`}>
        {WRITE_LIMIT_UNKNOWN_NOTE}
      </p>
    );
  return null;
}
