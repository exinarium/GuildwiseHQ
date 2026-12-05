import type { CiFixSplit, EnvCiManualDto } from '@aom/shared';
import { useState } from 'react';
import { runCiNowText, useCreateCiFixCard, useRunCiNow } from '../../api/queries/ci-manual.ts';
import { Button, ButtonLink, Dialog, ErrorBox, useToast } from '../ui.tsx';

/**
 * Run CI now, Create a card to fix CI / Open fix card: the same actions on the environment card and on the "is blocked"
 * Desk item. Read from the live status (never from the Desk item's stored data). Renders nothing for other roles.
 */
export function CiManualActions({
  projectId,
  env,
  ciManual,
  failingRepos,
  showRun = true,
}: {
  projectId: string;
  env: string;
  ciManual: EnvCiManualDto | null | undefined;
  /** The failing repositories of the held deploy (the split question only shows with more than one). */
  failingRepos: string[];
  showRun?: boolean;
}) {
  const toast = useToast();
  const run = useRunCiNow(projectId);
  const create = useCreateCiFixCard(projectId);
  const [asking, setAsking] = useState(false);
  if (!ciManual?.canRunCi) return null;
  const check = ciManual.manualCheck;
  const running = !!check && !check.settled;
  const doRun = () => run.mutate(env, { onSuccess: (r) => toast.success(runCiNowText(r)) });
  const doCreate = (split: CiFixSplit) =>
    create.mutate(
      { env, split },
      {
        onSuccess: (r) => {
          setAsking(false);
          const refs = r.cards.map((c) => c.ref).join(', ');
          toast.success(r.created ? `Created ${refs}` : `The fix card is ${refs}`);
        },
      },
    );
  const onCreate = () => (failingRepos.length > 1 ? setAsking(true) : doCreate('one'));
  return (
    <div className="mt-2 flex flex-col gap-2" data-testid={`ci-manual-${env}`}>
      <div className="flex flex-wrap items-center gap-2">
        {showRun && (
          <Button
            size="sm"
            variant="secondary"
            onClick={doRun}
            disabled={running || run.isPending}
            data-testid={`ci-run-now-${env}`}
          >
            Run CI now
          </Button>
        )}
        {ciManual.streak && ciManual.fixCards.length === 0 && (
          <Button
            size="sm"
            variant="secondary"
            onClick={onCreate}
            disabled={create.isPending}
            data-testid={`ci-fix-create-${env}`}
          >
            Create a card to fix CI
          </Button>
        )}
        {ciManual.fixCards.map((c) => (
          <ButtonLink
            key={c.id}
            size="sm"
            variant="secondary"
            to={`/cards/${c.ref}`}
            data-testid={`ci-fix-open-${env}`}
          >
            Open fix card{ciManual.fixCards.length > 1 ? ` ${c.ref}` : ''}
          </ButtonLink>
        ))}
      </div>
      {running && showRun && (
        <p className="text-sm text-muted">CI is running{check.by ? ` (started by ${check.by})` : ''}.</p>
      )}
      {ciManual.fixCards.length > 0 && (
        <p className="text-sm text-muted" data-testid={`ci-fix-line-${env}`}>
          Fix card{ciManual.fixCards.length > 1 ? 's' : ''}:{' '}
          {ciManual.fixCards.map((c) => `${c.ref} (${c.status})`).join(', ')}
        </p>
      )}
      <ErrorBox error={run.error ?? create.error} />
      <Dialog
        open={asking}
        onOpenChange={setAsking}
        title="Create a card to fix CI"
        description={`CI fails in ${failingRepos.join(', ')}.`}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => doCreate('per_repo')}
              data-testid={`ci-fix-per-repo-${env}`}
            >
              One card per repository
            </Button>
            <Button variant="primary" onClick={() => doCreate('one')} data-testid={`ci-fix-one-${env}`}>
              One card for all
            </Button>
          </>
        }
      >
        <p className="text-sm">
          One card for all failing repositories is recommended: one builder fixes them together. Choose one
          card per repository when different people fix them.
        </p>
      </Dialog>
    </div>
  );
}

/** The line of a settled manual check when no deploy is held. */
export function lastManualCheckText(ciManual: EnvCiManualDto | null | undefined): string | null {
  const c = ciManual?.manualCheck;
  if (!c?.settled || !c.verdict) return null;
  if (c.verdict === 'passed') return 'Last manual check: passed.';
  if (c.verdict === 'failed') return 'Last manual check: failed (the next deploy waits for CI).';
  return 'Last manual check: CI could not run.';
}
