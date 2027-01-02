import { type BaWait, freeShiftWaitSince } from '@aom/shared';
import { formatClockTime } from '../lib/time.ts';

/** "waits for a free shift since 14:05", shown next to a status (DevOps request) or a blocker title (question). */
export function FreeShiftWait({ wait, testId }: { wait: BaWait | undefined | null; testId: string }) {
  if (!wait) return null;
  return (
    <span className="text-xs text-subtle" data-testid={testId}>
      {freeShiftWaitSince(formatClockTime(wait.since))}
    </span>
  );
}
