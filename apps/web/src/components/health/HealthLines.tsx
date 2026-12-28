import { CheckCircle2, ChevronRight, CircleAlert, CircleDashed, Clock } from 'lucide-react';
import { Link } from 'react-router';
import { Button, ButtonLink, CheckingIndicator, cx } from '../ui.tsx';
import { type HealthLine, SECTION_PATH } from './lines.ts';

const ICON = {
  ok: <CheckCircle2 className="size-5 text-success" aria-hidden="true" />,
  failing: <CircleAlert className="size-5 text-danger" aria-hidden="true" />,
  waiting: <Clock className="size-5 text-warning" aria-hidden="true" />,
  neutral: <CircleDashed className="size-5 text-subtle" aria-hidden="true" />,
};

/** The lines of "Is everything working?": one fix button on a line that is not ok, a chevron to its section otherwise. */
export function HealthLines({
  lines,
  onCheckAgain,
  checking,
}: {
  lines: HealthLine[];
  onCheckAgain: () => void;
  /** A "Check again" is running: its buttons wait and the list is busy. */
  checking: boolean;
}) {
  return (
    <ul
      className="divide-y divide-line rounded-[10px] border border-line"
      data-testid="health-lines"
      aria-busy={checking}
    >
      {lines.map((l) => (
        <li
          key={l.key}
          className="flex items-center gap-3 p-3"
          data-testid={`health-line-${l.key}`}
          data-tone={l.tone}
        >
          {ICON[l.tone]}
          <div className="min-w-0 flex-1">
            <div className="font-medium">{l.title}</div>
            {l.checking ? (
              // the page's status area speaks for the check: the lines do not announce each
              <CheckingIndicator announce={false} label={l.detail} data-testid={`health-checking-${l.key}`} />
            ) : (
              <div className={cx('text-sm', l.tone === 'failing' ? 'text-danger' : 'text-subtle')}>
                {l.detail}
              </div>
            )}
          </div>
          {l.fix ? (
            l.fix.to ? (
              <ButtonLink to={l.fix.to} size="sm" variant="primary">
                {l.fix.label}
              </ButtonLink>
            ) : (
              <Button size="sm" variant="primary" onClick={onCheckAgain} loading={checking}>
                {l.fix.label}
              </Button>
            )
          ) : l.tone === 'ok' || l.tone === 'neutral' ? (
            <Link
              to={SECTION_PATH[l.section]}
              aria-label={`Open ${l.title}`}
              className="inline-flex size-9 items-center justify-center rounded-[6px] text-subtle hover:bg-sunken"
            >
              <ChevronRight className="size-4" aria-hidden="true" />
            </Link>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
