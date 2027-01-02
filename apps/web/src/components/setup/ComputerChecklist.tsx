import type { InstallerCheck, InstallerCheckState } from '@aom/shared';
import { CircleAlert, CircleCheck, CircleDashed, CircleMinus, Wrench } from 'lucide-react';
import { CheckingIndicator } from '../ui.tsx';

/** Each state in words: the icon only repeats it, colour never carries the meaning alone. */
export const CHECK_STATE_WORDS: Record<InstallerCheckState, string> = {
  waiting: 'Waiting',
  running: 'Checking…',
  ok: 'Done',
  fixed: 'Fixed',
  needs_you: 'Needs you',
  failed: 'Failed',
  optional: 'Off',
  warning: 'Warning',
};

function StateIcon({ state }: { state: InstallerCheckState }) {
  if (state === 'ok') return <CircleCheck aria-hidden="true" className="size-5 shrink-0 text-success" />;
  if (state === 'fixed') return <Wrench aria-hidden="true" className="size-5 shrink-0 text-success" />;
  // the row text says "Checking…": the mark is not read out again
  if (state === 'running')
    return <CheckingIndicator mark className="mt-0.5" data-testid="check-running-mark" />;
  if (state === 'optional') return <CircleMinus aria-hidden="true" className="size-5 shrink-0 text-muted" />;
  if (state === 'warning') return <CircleAlert aria-hidden="true" className="size-5 shrink-0 text-warning" />;
  if (state === 'failed' || state === 'needs_you')
    return <CircleAlert aria-hidden="true" className="size-5 shrink-0 text-danger" />;
  return <CircleDashed aria-hidden="true" className="size-5 shrink-0 text-muted" />;
}

/**
 * The computer check list while a computer is set up: the same checks, in the same order, as the desktop app runs
 * (the runner's `doctor` list). It follows the installer live through the install status; before the first result it
 * shows the empty, waiting state.
 */
export function ComputerChecklist({ checks }: { checks: readonly InstallerCheck[] }) {
  if (checks.length === 0)
    return (
      <p
        className="rounded-card border border-line bg-surface p-3 text-sm text-muted"
        data-testid="computer-checks-empty"
      >
        Waiting for the Guildwise app to check this computer.
      </p>
    );
  const running = checks.some((c) => c.state === 'running');
  return (
    <>
      {/* one announcement while any check runs; the row results are read when the user reaches them */}
      <p role="status" aria-live="polite" className="sr-only" data-testid="computer-checks-status">
        {running ? CHECK_STATE_WORDS.running : ''}
      </p>
      <ul
        className="grid gap-1 rounded-card border border-line bg-surface p-3 text-sm"
        data-testid="computer-checks"
        aria-busy={running}
      >
        {checks.map((c) => (
          <li
            key={c.id}
            className="flex items-start gap-2"
            data-testid={`check-${c.id}`}
            data-state={c.state}
          >
            <StateIcon state={c.state} />
            <span className="min-w-0">
              <span className="font-medium text-fg">{c.title}</span>
              <span className="text-muted">
                {' '}
                · {CHECK_STATE_WORDS[c.state] ?? CHECK_STATE_WORDS.optional}
              </span>
              {c.state !== 'ok' && c.detail && (
                <span className="block break-words text-muted">{c.detail}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
