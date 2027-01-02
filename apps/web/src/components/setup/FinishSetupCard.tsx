import type { SetupHub } from '@aom/shared';
import { useSetupChecklist } from '../../api/queries/setup.ts';
import { ButtonLink, cx } from '../ui.tsx';

/** Board w-01: "Finish setting up" with the required steps done and a way back to the hub. Gone once all are done. */
export function FinishSetupCard({ className }: { className?: string }) {
  const { data } = useSetupChecklist();
  return <FinishSetupCardView hub={data?.hub ?? null} className={className} />;
}

export function FinishSetupCardView({ hub, className }: { hub: SetupHub | null; className?: string }) {
  if (!hub || hub.allRequiredDone) return null;
  const segments = Array.from({ length: hub.requiredCount }, (_, i) => i < hub.doneCount);
  return (
    <section
      aria-labelledby="finish-setup-h"
      data-testid="finish-setup-card"
      className={cx(
        'flex flex-wrap items-center gap-4 rounded-card border border-line bg-surface p-4',
        className,
      )}
    >
      <div className="min-w-[min(100%,14rem)] flex-1">
        <h2 id="finish-setup-h" className="font-semibold text-fg">
          Finish setting up
        </h2>
        <p className="text-sm text-muted" data-testid="finish-setup-count">
          {hub.doneCount} of {hub.requiredCount} steps done
        </p>
        <div
          role="progressbar"
          aria-label="Setup"
          aria-valuemin={0}
          aria-valuemax={hub.requiredCount}
          aria-valuenow={hub.doneCount}
          className="mt-2 flex gap-1"
        >
          {segments.map((on, i) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed segments
              key={i}
              className={cx('h-1.5 flex-1 rounded-full', on ? 'bg-brand' : 'bg-sunken')}
            />
          ))}
        </div>
      </div>
      <ButtonLink to="/start" variant="primary">
        Continue
      </ButtonLink>
    </section>
  );
}
