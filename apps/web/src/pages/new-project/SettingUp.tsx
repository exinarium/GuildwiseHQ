import { BOOTSTRAP_WORDS, type BootstrapJobDto } from '@aom/shared';
import { useParams } from 'react-router';
import { useBootstrapJob } from '../../api/queries/bootstrap.ts';
import { BootstrapStepList } from '../../components/bootstrap/BootstrapStepList.tsx';
import { StarterCopyAddress } from '../../components/copy-address/CopyAddress.tsx';
import { ButtonLink, ErrorBox, PageSkeleton } from '../../components/ui.tsx';

/** "Setting up {project}" (boards np-06 and np-07), and the ready page (np-08) once the job is done. */
export function SettingUp() {
  const { jobId = '' } = useParams();
  const job = useBootstrapJob(jobId);
  if (job.isPending) return <PageSkeleton label="Loading" />;
  if (job.isError) return <ErrorBox error={job.error} onRetry={() => void job.refetch()} />;
  return job.data.state === 'done' ? <SetupReady job={job.data} /> : <SettingUpView job={job.data} />;
}

export function SettingUpView({ job }: { job: BootstrapJobDto }) {
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4 p-4" data-testid="setting-up">
      <h1 className="text-xl font-semibold">{BOOTSTRAP_WORDS.pageTitle(job.projectName)}</h1>
      <p className="text-muted">{BOOTSTRAP_WORDS.lead}</p>
      <div
        role="progressbar"
        aria-label="Setup"
        aria-valuemin={0}
        aria-valuemax={8}
        aria-valuenow={job.doneCount}
        className="h-2 rounded-full bg-sunken"
      >
        <div className="h-2 rounded-full bg-brand" style={{ width: `${(job.doneCount / 8) * 100}%` }} />
      </div>
      <BootstrapStepList job={job} />
      <div>
        <ButtonLink to="/" variant="ghost">
          {BOOTSTRAP_WORDS.saveAndClose}
        </ButtonLink>
      </div>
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
        <dt className="text-muted">Code</dt>
        <dd>{r?.code}</dd>
        <dt className="text-muted">Built with</dt>
        <dd>{r?.builtWith}</dd>
        <dt className="text-muted">Team</dt>
        <dd>{r?.crewNames.join(', ')}</dd>
        <dt className="text-muted">Tools</dt>
        <dd>{r?.toolsInstalled ? `${r.toolsInstalled} installed on ${job.computer}` : '—'}</dd>
      </dl>
      <div>
        <ButtonLink to={r?.boardPath ?? `/p/${job.projectKey}/board`} variant="primary">
          {BOOTSTRAP_WORDS.openProject}
        </ButtonLink>
      </div>
    </div>
  );
}
