import { BOOTSTRAP_WORDS, type BootstrapJobDto } from '@aom/shared';
import { useOpenBootstrapJobs } from '../../api/queries/bootstrap.ts';
import { ButtonLink, cx } from '../ui.tsx';

/** Home (board w-01 pattern): the progress of a project being set up. Gone once its job is done. */
export function BootstrapProgressCard({ className }: { className?: string }) {
  const { data } = useOpenBootstrapJobs();
  if (!data?.length) return null;
  return (
    <>
      {data.map((job) => (
        <BootstrapProgressCardView key={job.id} job={job} {...(className ? { className } : {})} />
      ))}
    </>
  );
}

const CARD = 'flex flex-wrap items-center gap-4 rounded-card border border-line bg-surface p-4';

export function BootstrapProgressCardView({ job, className }: { job: BootstrapJobDto; className?: string }) {
  if (job.state === 'done') return null;
  const needsYou = job.steps.find((s) => s.state === 'failed');
  return (
    <section
      aria-label={BOOTSTRAP_WORDS.homeTitle(job.projectName)}
      data-testid="bootstrap-progress-card"
      className={cx(CARD, className)}
    >
      <div className="min-w-[min(100%,14rem)] flex-1">
        <h2 className="font-semibold text-fg">{BOOTSTRAP_WORDS.homeTitle(job.projectName)}</h2>
        <p className="text-sm text-muted" data-testid="bootstrap-progress-count">
          {needsYou
            ? BOOTSTRAP_WORDS.homeNeedsYou(needsYou.title)
            : BOOTSTRAP_WORDS.homeProgress(job.doneCount)}
        </p>
        <div
          role="progressbar"
          aria-label="Setup"
          aria-valuemin={0}
          aria-valuemax={8}
          aria-valuenow={job.doneCount}
          className="mt-2 flex gap-1"
        >
          {job.steps.map((s) => (
            <span
              key={s.key}
              className={cx(
                'h-1.5 flex-1 rounded-full',
                s.state === 'done' || s.state === 'skipped'
                  ? 'bg-brand'
                  : s.state === 'failed'
                    ? 'bg-danger'
                    : 'bg-sunken',
              )}
            />
          ))}
        </div>
      </div>
      <ButtonLink to={`/new/${job.id}`} variant="primary">
        {BOOTSTRAP_WORDS.homeContinue}
      </ButtonLink>
    </section>
  );
}

/** A project being set up, for a person who may not continue the setup: the words only, no step and no link. */
export function BootstrapSettingUpNotice({ className }: { className?: string }) {
  return (
    <section
      aria-label={BOOTSTRAP_WORDS.settingUp}
      data-testid="bootstrap-setting-up"
      className={cx(CARD, className)}
    >
      <p className="font-semibold text-fg">{BOOTSTRAP_WORDS.settingUp}</p>
    </section>
  );
}
