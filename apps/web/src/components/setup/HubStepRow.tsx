import type { SetupHubStep } from '@aom/shared';
import { Check, SlidersHorizontal, Watch } from 'lucide-react';
import { forwardRef, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Badge, cx } from '../ui.tsx';
import { doneLine, failedLine, HUB_COPY, HUB_STEPS, waitingLine } from './hubCopy.ts';

export type HubRowLook = 'done' | 'current' | 'todo' | 'waiting' | 'failed';

export function rowLook(step: SetupHubStep, current: boolean): HubRowLook {
  if (step.state === 'done') return 'done';
  if (step.state === 'waiting') return 'waiting';
  if (step.state === 'failed') return 'failed';
  return current ? 'current' : 'todo';
}

const actionCls =
  'inline-flex h-9 shrink-0 items-center justify-center rounded-control px-3 text-sm font-medium whitespace-nowrap';

/** One step of the setup hub: the whole row opens the screen that completes it. */
export const HubStepRow = forwardRef<
  HTMLAnchorElement,
  { step: SetupHubStep; number: number | null; current: boolean }
>(function HubStepRow({ step, number, current }, ref) {
  const copy = HUB_STEPS[step.id];
  const look = rowLook(step, current);
  const line =
    look === 'done'
      ? doneLine(step)
      : look === 'waiting'
        ? waitingLine(step)
        : look === 'failed'
          ? failedLine(step)
          : step.actionable
            ? copy.subtitle
            : `${copy.subtitle} ${HUB_COPY.notActionable}`;
  let end: ReactNode = null;
  if (look === 'done') end = <Badge tone="success">{HUB_COPY.done}</Badge>;
  else if (look === 'waiting')
    end = (
      <>
        <Badge tone="info">{HUB_COPY.waiting}</Badge>
        {step.link && (
          <span className={cx(actionCls, 'border border-control text-fg')}>{HUB_COPY.continue}</span>
        )}
      </>
    );
  else if (look === 'failed')
    end = (
      <>
        <Badge tone="danger">{HUB_COPY.failed}</Badge>
        {step.link && <span className={cx(actionCls, 'border border-control text-fg')}>{HUB_COPY.fix}</span>}
      </>
    );
  else if (look === 'current' && step.link)
    end = <span className={cx(actionCls, 'bg-brand text-brand-fg')}>{HUB_COPY.start}</span>;
  else end = <span className="hidden text-sm text-subtle sm:inline">{copy.eta}</span>;

  const marker =
    look === 'done' ? (
      <Check aria-hidden="true" className="size-4" />
    ) : number === null ? (
      step.id === 'involvement' ? (
        <SlidersHorizontal aria-hidden="true" className="size-4" />
      ) : (
        <Watch aria-hidden="true" className="size-4" />
      )
    ) : (
      <span className="tnum text-sm font-semibold">{number}</span>
    );
  const body = (
    <>
      <span
        className={cx(
          'inline-flex size-8 shrink-0 items-center justify-center rounded-full',
          look === 'done'
            ? 'bg-success-soft text-success-soft-fg'
            : look === 'failed'
              ? 'bg-danger-soft text-danger-soft-fg'
              : look === 'current'
                ? 'bg-brand-soft text-brand-soft-fg'
                : 'border border-control text-subtle',
        )}
      >
        {marker}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-fg">{copy.title}</span>
        <span className="block text-sm [overflow-wrap:anywhere] text-muted">{line}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">{end}</span>
    </>
  );
  const rowCls = cx(
    'flex items-center gap-3 rounded-card border p-4',
    look === 'current' ? 'border-brand' : look === 'failed' ? 'border-danger-fill/40' : 'border-line',
  );
  const data = {
    'data-testid': `hub-step-${step.id}`,
    'data-state': step.state,
    'data-current': current ? 'true' : 'false',
  };
  return (
    <li>
      {step.link ? (
        <Link
          ref={ref}
          to={step.link}
          className={cx(rowCls, 'bg-surface hover:bg-sunken focus-visible:outline-2')}
          aria-current={current ? 'step' : undefined}
          {...data}
        >
          {body}
        </Link>
      ) : (
        <div className={cx(rowCls, 'bg-surface')} {...data}>
          {body}
        </div>
      )}
    </li>
  );
});
