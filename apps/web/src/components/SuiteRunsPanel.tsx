import { renderExcludedSection } from '@aom/shared';
import { type SuiteRunView, useSuiteRuns } from '../api/queries/projects.ts';
import { CiComparisonBlock } from './CiComparisonBlock.tsx';
import { Badge, Panel } from './ui.tsx';

const STATUS: Record<
  string,
  { label: string; tone: 'brand' | 'neutral' | 'danger' | 'warning' | 'success' }
> = {
  waiting: { label: 'Waiting', tone: 'neutral' },
  running: { label: 'Running', tone: 'brand' },
  passed: { label: 'Passed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  timed_out: { label: 'Timed out', tone: 'warning' },
  incomplete: { label: 'Incomplete', tone: 'warning' },
  lost: { label: 'Lost', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

/** The one word the owner reads: running states first, then the verdict, then how the job ended. */
export function suiteRunLabel(r: Pick<SuiteRunView, 'status' | 'verdict'>): string {
  if (r.status === 'waiting' || r.status === 'running') return r.status;
  if (r.status === 'timed_out' || r.status === 'lost' || r.status === 'cancelled') return r.status;
  return r.verdict === 'passed' || r.verdict === 'failed' ? r.verdict : 'incomplete';
}

const countsText = (c: {
  passed: number;
  failed: number;
  skipped: number;
  notRun: number;
  timedOut: number;
}) =>
  `${c.passed} passed, ${c.failed} failed, ${c.timedOut} timed out, ${c.skipped} skipped, ${c.notRun} not run`;

const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;

/** The "Excluded" section of the report: parts and areas the setting or this computer left out. */
function ExcludedList({ run }: { run: SuiteRunView }) {
  const report = run.summary?.scopeReport;
  const lines = report
    ? renderExcludedSection(report)
    : (run.summary?.excluded ?? []).map((x) => `- ${x.name}: ${x.reason}`);
  if (lines.length === 0) return null;
  const notRun = report?.excluded.filter((x) => x.selected).length ?? 0;
  return (
    <div className="mt-2 text-xs text-muted" data-testid={`suite-excluded-${run.cardRef}`}>
      <p className="font-medium text-fg">
        Excluded{notRun > 0 && <Badge tone="warning">{notRun} selected, not run</Badge>}
      </p>
      <ul>
        {lines.map((l) => (
          <li key={l}>{l.replace(/^- /, '')}</li>
        ))}
      </ul>
    </div>
  );
}

function SuiteRunRow({ run }: { run: SuiteRunView }) {
  const label = STATUS[suiteRunLabel(run)] ?? STATUS.incomplete!;
  const live = run.status === 'waiting' || run.status === 'running';
  const batch = run.progress?.batch;
  const counts = live ? run.progress?.counts : run.summary?.counts;
  return (
    <li className="py-2 text-sm" data-testid={`suite-run-${run.cardRef}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">{run.cardRef}</span>
        {run.commit && <span className="font-mono text-xs text-subtle">{run.commit.slice(0, 8)}</span>}
        <Badge tone={label.tone}>{label.label}</Badge>
        {run.attempt > 1 && <span className="text-xs text-subtle">attempt {run.attempt}</span>}
      </div>
      {live && batch && batch.of > 0 && (
        <p className="mt-1 text-muted" data-testid={`suite-run-batch-${run.cardRef}`}>
          Batch {batch.seq} of {batch.of}: {batch.targets.join(', ')}
        </p>
      )}
      {live && !batch && <p className="mt-1 text-muted">Preparing the test copy.</p>}
      {counts && <p className="mt-1 text-muted">{countsText(counts)}</p>}
      {!live && run.reason && <p className="mt-1 text-muted">{run.reason}</p>}
      {!live && run.summary && (
        <>
          <p className="mt-1 text-subtle">Wall time {minutes(run.summary.wallMs)}.</p>
          {run.summary.batches.length > 0 && (
            <table className="mt-2 w-full text-left text-xs" data-testid={`suite-batches-${run.cardRef}`}>
              <thead className="text-subtle">
                <tr>
                  <th className="pr-2">Batch</th>
                  <th className="pr-2">Projects</th>
                  <th className="pr-2">Runs in</th>
                  <th className="pr-2">Status</th>
                  <th className="pr-2">Time</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {run.summary.batches.map((b) => (
                  <tr key={b.seq}>
                    <td className="pr-2">{b.seq}</td>
                    <td className="pr-2">{b.targets.join(', ')}</td>
                    <td className="pr-2">{b.runsIn}</td>
                    <td className="pr-2">{b.status.replace('_', ' ')}</td>
                    <td className="pr-2">{minutes(b.durationMs)}</td>
                    <td>{b.reason ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <ExcludedList run={run} />
          <CiComparisonBlock comparison={run.ciComparison} testId={`suite-ci-comparison-${run.cardRef}`} />
          {run.summary.notRun.length > 0 && (
            <ul className="mt-2 text-xs text-muted" data-testid={`suite-notrun-${run.cardRef}`}>
              {run.summary.notRun.map((n) => (
                <li key={`${n.what}-${n.reason}`}>
                  {n.what}: {n.reason} ({n.tests} tests)
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </li>
  );
}

/**
 * The latest regression suite jobs of a project: the batch in progress with the counts so far, and when a job ended its
 * counts, wall time, every batch and what did not run (for example "not run: no Docker").
 */
export function SuiteRunsPanel({ projectId }: { projectId: string }) {
  const runs = useSuiteRuns(projectId).data?.runs ?? [];
  if (runs.length === 0) return null;
  return (
    <Panel>
      <div data-testid="suite-runs">
        <h2 className="mb-2 text-lg font-semibold text-fg">Latest full test runs</h2>
        <ul className="divide-y divide-line">
          {runs.map((r) => (
            <SuiteRunRow key={r.id} run={r} />
          ))}
        </ul>
      </div>
    </Panel>
  );
}
