import { useEffect, useState } from 'react';
import { useRecheckGit } from '../../api/queries/forges.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { githubConnectionOf } from '../../lib/integrations.ts';
import { useWaitTimeout } from '../../lib/useAnswerWait.ts';
import { Button } from '../ui.tsx';
import { WaitStatus } from '../ui/WaitStatus.tsx';
import { GitHubAccessCard } from './GitHubAccessCard.tsx';
import { GITHUB_ACCESS_WORDS as G } from './words.ts';

/**
 * The step straight after a GitHub sign-in in the browser: both questions (where the team may work, where new
 * repositories go), filled in with the current answers. Skip sends nothing, so the safe default (or an earlier
 * confirmed choice) stays as it is.
 */
export function GitHubAfterSignIn({
  workstationId,
  workstationName,
  host,
  onDone,
}: {
  workstationId: string;
  workstationName: string;
  host: string;
  onDone: () => void;
}) {
  const ws = useWorkstations();
  const recheck = useRecheckGit();
  // ask the computer once, so the access facts of the new sign-in arrive quickly
  // biome-ignore lint/correctness/useExhaustiveDependencies: ask once per computer
  useEffect(() => {
    recheck.mutate(workstationId);
  }, [workstationId]);
  const c = githubConnectionOf(
    ws.data?.find((w) => w.id === workstationId),
    host,
  );
  const [retry, setRetry] = useState(0);
  const waiting = !c?.access || c.state !== 'connected';
  const late = useWaitTimeout(waiting ? `access:${workstationId}:${retry}` : null);
  const tryAgain = () => {
    setRetry((n) => n + 1);
    recheck.mutate(workstationId);
  };
  if (!c?.access || c.state !== 'connected')
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="github-after-sign-in">
        <p className="text-muted" data-testid="github-after-sign-in-waiting">
          <WaitStatus
            phase={late ? 'no_answer' : 'waiting'}
            label={G.waiting(workstationName)}
            computer={workstationName}
            onTryAgain={tryAgain}
          />
        </p>
        <Button size="sm" variant="ghost" data-testid="github-access-skip" onClick={onDone}>
          {G.skip}
        </Button>
      </div>
    );
  return (
    <div data-testid="github-after-sign-in">
      <GitHubAccessCard
        key={c.account ?? ''}
        workstationId={workstationId}
        host={c.host}
        access={c.access}
        onSkip={onDone}
        workstationName={workstationName}
        onAnswered={onDone}
      />
    </div>
  );
}
