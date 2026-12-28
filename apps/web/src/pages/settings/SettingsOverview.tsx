import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { type CheckRun, useCheckAgainRun } from '../../api/queries/health.ts';
import { useCheckPhases } from '../../components/health/checkRun.ts';
import { HealthLines } from '../../components/health/HealthLines.tsx';
import { buildHealthLines } from '../../components/health/lines.ts';
import { HEALTH_WORDS as W } from '../../components/health/words.ts';
import { Button, CheckingIndicator, ErrorBox, PageHeader, PageSkeleton } from '../../components/ui.tsx';

/** Settings "Is everything working?" (boards s-01, s-02, p-12): what the whole organization depends on, one fix per line. */
export function SettingsOverview() {
  const { run, start, health } = useCheckAgainRun();
  const [now] = useState(() => Date.now());
  const phases = useCheckPhases(health.data?.computers ?? []);
  const noAnswer = new Set([...phases].filter(([, p]) => p === 'no_answer').map(([id]) => id));
  const lines = health.data ? buildHealthLines(health.data, Math.max(now, Date.now()), { noAnswer }) : [];
  const checking = run.status === 'checking';
  const checkAgain = () => void start();

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={W.title}
        sub={W.sub}
        actions={
          <Button onClick={checkAgain} loading={checking}>
            <RefreshCw className="size-4" aria-hidden="true" />
            {W.checkAgain}
          </Button>
        }
      />
      <CheckStatus run={run} count={lines.length} onTryAgain={checkAgain} />
      {health.isPending ? (
        <PageSkeleton label={W.checking} panels={1} />
      ) : health.isError ? (
        <div className="flex flex-col gap-2" data-testid="health-failed">
          <p className="font-medium">{W.couldNotCheck}</p>
          <ErrorBox error={health.error} onRetry={() => void health.refetch()} />
        </div>
      ) : (
        <HealthLines lines={lines} onCheckAgain={checkAgain} checking={checking} />
      )}
      <p className="text-sm text-subtle">{W.footnote}</p>
    </div>
  );
}

/**
 * Where "Check again" says how it goes: always mounted, one polite live region, so a screen reader hears "Checking…"
 * when it starts and the result when it ends. "Checked … just now" only once the answering reports arrived.
 */
function CheckStatus({ run, count, onTryAgain }: { run: CheckRun; count: number; onTryAgain: () => void }) {
  const retry = run.status === 'no_answer' || run.status === 'failed';
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <p role="status" aria-live="polite" data-testid="check-status">
        {run.status === 'checking' ? (
          <CheckingIndicator announce={false} />
        ) : run.status === 'answered' ? (
          W.checked(count)
        ) : run.status === 'no_answer' ? (
          W.notAnswered
        ) : run.status === 'none' ? (
          W.noneOnline
        ) : run.status === 'failed' ? (
          W.couldNotCheck
        ) : null}
      </p>
      {retry && (
        <Button size="sm" onClick={onTryAgain}>
          {W.tryAgain}
        </Button>
      )}
    </div>
  );
}
