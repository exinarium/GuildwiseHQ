import type { CiJobResult, CiRepoChecksDto, CiRunDto } from '@aom/shared';
import { useState } from 'react';
import { useRunCi } from '../../api/queries/ci-checks.ts';
import { Button, Callout } from '../ui.tsx';
import { CiLogDialog } from './CiLogDialog.tsx';

/**
 * The last CI run of one repository (commit, passed/failed, per job: status, duration, the failing step and the end of
 * its log) and 'Run CI now' on the head of the working branch. Shown inside the repository's CI checks section.
 */

const RUN_LABEL: Record<CiRunDto['status'], string> = {
  running: 'Running…',
  passed: 'Passed',
  failed: 'Failed',
  error: 'Could not run',
};
const JOB_LABEL: Record<CiJobResult['status'], string> = {
  passed: 'Passed',
  failed: 'Failed',
  timed_out: 'Timed out',
  error: 'Could not run',
  skipped: 'Skipped',
};
const tone = (s: string) =>
  s === 'passed'
    ? 'bg-success/10 text-success'
    : s === 'failed' || s === 'timed_out'
      ? 'bg-danger/10 text-danger'
      : 'bg-subtle/10 text-subtle';

export const duration = (ms: number | null): string => {
  if (ms === null) return '';
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

export function CiRunResult({ projectId, repo }: { projectId: string; repo: CiRepoChecksDto }) {
  const runCi = useRunCi(projectId);
  const run = repo.lastRun ?? null;
  // a repository without CI checks already says "not checked" above
  if (repo.status === 'none' && !run) return null;
  const approved = repo.status === 'approved';
  const answer = runCi.data;
  const err = runCi.error as Error | null;
  return (
    <div className="mt-3 space-y-2" data-testid="ci-run-result">
      {!approved && (
        <p className="text-xs text-subtle" data-testid="ci-not-approved">
          Not approved: CI does not run until the Owner approves these CI checks.
        </p>
      )}
      {approved && repo.canRun && repo.repoId && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            data-testid="ci-run-now"
            disabled={run?.status === 'running'}
            loading={runCi.isPending}
            onClick={() => runCi.mutate({ repoId: repo.repoId as string })}
          >
            Run CI now
          </Button>
          {answer?.kind === 'reused' && (
            <span className="text-xs text-subtle" data-testid="ci-run-reused">
              This commit already has a result for these CI checks.{' '}
              <Button
                size="sm"
                variant="ghost"
                data-testid="ci-run-again"
                onClick={() => runCi.mutate({ repoId: repo.repoId as string, force: true })}
              >
                Run again
              </Button>
            </span>
          )}
        </div>
      )}
      {err && (
        <Callout tone="danger" data-testid="ci-run-error">
          {err.message}
        </Callout>
      )}
      {run && <LastRun projectId={projectId} run={run} />}
    </div>
  );
}

function LastRun({ projectId, run }: { projectId: string; run: CiRunDto }) {
  return (
    <div className="rounded border border-line p-3 text-sm" data-testid="ci-last-run">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded px-2 py-0.5 text-xs ${tone(run.status)}`} data-testid="ci-run-status">
          {RUN_LABEL[run.status]}
        </span>
        <code className="text-xs" title={run.commit}>
          {run.shortCommit}
        </code>
        <span className="text-xs text-subtle">
          {new Date(run.requestedAt).toLocaleString()}
          {run.durationMs !== null && ` · ${duration(run.durationMs)}`}
          {run.trigger === 'auto' && ' · before a deploy'}
        </span>
      </div>
      {!run.current && (
        <p className="mt-1 text-xs text-subtle" data-testid="ci-run-old-version">
          This ran for an earlier version of the CI checks.
        </p>
      )}
      {run.error && <p className="mt-1 text-xs text-danger">{run.error}</p>}
      <ul className="mt-2 space-y-2">
        {run.jobs.map((j, ix) => (
          <JobResult key={j.name} projectId={projectId} run={run} index={ix} job={j} />
        ))}
      </ul>
    </div>
  );
}

function JobResult({
  projectId,
  run,
  index,
  job,
}: {
  projectId: string;
  run: CiRunDto;
  index: number;
  job: CiJobResult;
}) {
  const computer = run.workstationName;
  const notSupplied = job.secrets.filter((s) => !s.supplied);
  const [logOpen, setLogOpen] = useState(false);
  const canViewLog = job.logPath !== null && run.status !== 'running';
  return (
    <li data-testid="ci-run-job">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{job.name}</span>
        <span className={`rounded px-2 py-0.5 text-xs ${tone(job.status)}`}>{JOB_LABEL[job.status]}</span>
        <span className="text-xs text-subtle">{duration(job.durationMs)}</span>
      </div>
      {job.failingStep ? (
        <p className="mt-1 text-xs" data-testid="ci-failing-step">
          {job.status === 'timed_out' ? 'Timed out at' : job.status === 'error' ? 'Stopped at' : 'Failed at'}{' '}
          step {job.failingStep.index + 1} "{job.failingStep.name}": <code>{job.failingStep.command}</code>
        </p>
      ) : (
        job.status !== 'passed' && <p className="mt-1 text-xs">{job.summary}</p>
      )}
      {job.logTail.length > 0 && (
        <details open={job.status !== 'passed'} className="mt-1">
          <summary className="cursor-pointer text-xs text-subtle">End of the log</summary>
          <pre
            className="mt-1 max-h-64 overflow-auto rounded bg-sunken p-2 text-xs"
            data-testid="ci-log-tail"
          >
            {job.logTail.join('\n')}
          </pre>
        </details>
      )}
      {job.logPath && (
        <p className="mt-1 text-xs text-subtle">
          Full log on {computer ?? 'the computer'}: <code>{job.logPath}</code>
        </p>
      )}
      {canViewLog && (
        <>
          <Button
            size="sm"
            variant="ghost"
            className="mt-1"
            data-testid="ci-view-full-log"
            onClick={() => setLogOpen(true)}
          >
            View full log
          </Button>
          {/* mounted only while open: the log is read live each time and nothing is kept */}
          {logOpen && (
            <CiLogDialog
              projectId={projectId}
              run={run}
              job={index}
              jobName={job.name}
              open
              onOpenChange={setLogOpen}
            />
          )}
        </>
      )}
      {notSupplied.map((s) => (
        <p key={s.name} className="mt-1 text-xs text-subtle">
          {s.name} was not given to this job{s.reason ? `: ${s.reason}` : ''}
        </p>
      ))}
    </li>
  );
}
