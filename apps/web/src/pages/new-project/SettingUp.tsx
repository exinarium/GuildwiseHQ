import { BOOTSTRAP_WORDS, type BootstrapJobDto, UPLOAD_SETUP_WORDS } from '@aom/shared';
import { useParams } from 'react-router';
import { useBootstrapJob } from '../../api/queries/bootstrap.ts';
import { BootstrapStepList } from '../../components/bootstrap/BootstrapStepList.tsx';
import { StarterCopyAddress } from '../../components/copy-address/CopyAddress.tsx';
import { ButtonLink, ErrorBox, Skeleton } from '../../components/ui.tsx';

/** "Setting up {project}" (boards np-06 and np-07), and the ready page (np-08) once the job is done. */
export function SettingUp() {
  const { jobId = '' } = useParams();
  const job = useBootstrapJob(jobId);
  // a failed poll keeps the last good job on screen; the next poll recovers
  if (job.isError && !job.data) return <ErrorBox error={job.error} onRetry={() => void job.refetch()} />;
  if (!job.data) return <SettingUpView />;
  return job.data.state === 'done' ? <SetupReady job={job.data} /> : <SettingUpView job={job.data} />;
}

/** The page frame; without a job (still loading) the title is a placeholder and every line is drawn empty. */
export function SettingUpView({ job }: { job?: BootstrapJobDto }) {
  const doneCount = job?.doneCount ?? 0;
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4 p-4" data-testid="setting-up">
      <div className="flex justify-end">
        <ButtonLink to="/" variant="ghost" size="sm" data-testid="setup-save-close">
          {BOOTSTRAP_WORDS.saveAndClose}
        </ButtonLink>
      </div>
      {job ? (
        <h1 id="setup-title" className="text-2xl font-semibold">
          {BOOTSTRAP_WORDS.pageTitle(job.projectName)}
        </h1>
      ) : (
        <div role="status">
          <span className="sr-only">Loading...</span>
          <Skeleton className="h-7 w-64" />
        </div>
      )}
      <p className="text-muted">{BOOTSTRAP_WORDS.lead}</p>
      <section className="rounded-card border border-line bg-surface p-4">
        <div
          role="progressbar"
          aria-labelledby={job ? 'setup-title' : undefined}
          aria-valuemin={0}
          aria-valuemax={8}
          aria-valuenow={doneCount}
          aria-valuetext={BOOTSTRAP_WORDS.homeProgress(doneCount)}
          className="h-1.5 rounded-full bg-sunken"
        >
          <div className="h-1.5 rounded-full bg-brand" style={{ width: `${(doneCount / 8) * 100}%` }} />
        </div>
        <BootstrapStepList job={job} />
      </section>
      {job?.nextGame && <NextGameLink next={job.nextGame} />}
    </div>
  );
}

/** "One project per game": the next game gets its own plan. */
function NextGameLink({ next }: { next: NonNullable<BootstrapJobDto['nextGame']> }) {
  return (
    <div>
      <ButtonLink
        to={`/new?upload=${encodeURIComponent(next.uploadId)}&game=${next.game}`}
        variant="secondary"
        data-testid="setup-next-game"
      >
        {UPLOAD_SETUP_WORDS.nextGame(next.title)}
      </ButtonLink>
    </div>
  );
}

export function SetupReady({ job }: { job: BootstrapJobDto }) {
  const r = job.ready;
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4 p-4" data-testid="setup-ready">
      <h1 className="text-xl font-semibold">{BOOTSTRAP_WORDS.runningTitle(job.projectName)}</h1>
      <StarterCopyAddress projectId={job.projectId} projectName={job.projectName} />
      <dl className="grid grid-cols-[8rem_1fr] gap-y-1 text-sm">
        <dt className="text-muted">{r?.codeLabel ?? 'Code'}</dt>
        <dd>{r?.code}</dd>
        <dt className="text-muted">Built with</dt>
        <dd>{r?.builtWith}</dd>
        <dt className="text-muted">Team</dt>
        <dd>{r?.crewNames.join(', ')}</dd>
        <dt className="text-muted">Tools</dt>
        <dd>{r?.toolsInstalled ? `${r.toolsInstalled} installed on ${job.computer}` : '—'}</dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        <ButtonLink to={r?.boardPath ?? `/p/${job.projectKey}/board`} variant="primary">
          {BOOTSTRAP_WORDS.openProject}
        </ButtonLink>
      </div>
      {job.nextGame && <NextGameLink next={job.nextGame} />}
    </div>
  );
}
