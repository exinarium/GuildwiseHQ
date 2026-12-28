import type { WaitPhase } from '../../lib/useAnswerWait.ts';
import { HEALTH_WORDS, WAIT_WORDS } from '../health/words.ts';
import { CheckingIndicator } from '../ui.tsx';
import { Button } from './Button.tsx';
import { cx } from './cx.ts';

/**
 * The one way a screen shows a wait for a computer or a code host. Always mounted where a wait can happen, so screen
 * readers hear the start and the end once (role=status, polite): the moving mark and `label` while waiting, who has not
 * answered and "Try again" after the time-out, and `answered` (the success text) only once the answer arrived. An
 * answer that is a problem (the computer refused or did not take the change) passes `problem`: it shows instead of
 * `answered`, with "Try again", in the same region.
 */
export function WaitStatus({
  phase,
  label,
  computer,
  answered,
  problem,
  onTryAgain,
  className,
  'data-testid': testId,
}: {
  phase: WaitPhase;
  label: string;
  computer?: string;
  answered?: string | null;
  problem?: string | null;
  onTryAgain?: () => void;
  className?: string;
  'data-testid'?: string;
}) {
  return (
    <span
      role="status"
      aria-live="polite"
      data-testid={testId}
      data-phase={phase}
      className={cx('inline-flex min-h-6 flex-wrap items-center gap-2 text-sm', className)}
    >
      {phase === 'waiting' && <CheckingIndicator announce={false} label={label} />}
      {phase === 'no_answer' && (
        <>
          <span className="text-warning-soft-fg">
            {computer ? WAIT_WORDS.notAnsweredBy(computer) : HEALTH_WORDS.notAnswered}
          </span>
          {onTryAgain && (
            <Button size="sm" variant="secondary" onClick={onTryAgain}>
              {HEALTH_WORDS.tryAgain}
            </Button>
          )}
        </>
      )}
      {phase === 'answered' && problem && (
        <>
          <span className="text-warning-soft-fg">{problem}</span>
          {onTryAgain && (
            <Button size="sm" variant="secondary" onClick={onTryAgain}>
              {HEALTH_WORDS.tryAgain}
            </Button>
          )}
        </>
      )}
      {phase === 'answered' && !problem && answered && <span className="text-muted">{answered}</span>}
    </span>
  );
}
