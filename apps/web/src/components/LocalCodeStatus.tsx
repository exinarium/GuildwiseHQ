import type { ProjectRepoDto } from '@aom/shared';
import { Link } from 'react-router';
import { useMoveRepoToHost } from '../api/queries/projects.ts';
import { integrationsLink } from '../lib/integrations.ts';
import {
  CODE_ON_COMPUTER_TEXT,
  CONNECT_GITHUB,
  keepSummary,
  MOVE_FAILED,
  MOVE_FAILED_TEXT,
  MOVING,
  MOVING_TEXT,
  NO_PULL_REQUESTS,
  TRY_AGAIN,
  WAITING_FOR_SIGN_IN,
} from '../words/local-code.ts';
import { ErrorBox } from './ui.tsx';

/**
 * A project repository whose code is kept on a computer: where it lives, the drawn "connect a git host" state, and the
 * waiting (moving) and failed states of moving it to GitHub. Replaces the controls that need a git host.
 */
export function LocalCodeStatus({
  projectId,
  projectName,
  repo,
  canMove,
}: {
  projectId: string;
  projectName: string;
  repo: ProjectRepoDto;
  canMove: boolean;
}) {
  const move = useMoveRepoToHost();
  if (!repo.local) return null;
  const computer = repo.local.workstationName || 'this computer';
  const status = repo.move?.status;
  const open = status === 'waiting_for_host' || status === 'waiting_for_team' || status === 'moving';
  const start = () => move.mutate({ projectId, repoId: repo.id });
  return (
    <div className="mt-2 flex flex-col gap-2 text-sm" data-testid={`local-code-${repo.name}`}>
      <p className="font-medium text-fg">{keepSummary(computer)}</p>
      {!open && (
        <>
          <p className="text-muted">{CODE_ON_COMPUTER_TEXT}</p>
          <p className="text-subtle" data-testid="no-pull-requests">
            {NO_PULL_REQUESTS}
          </p>
        </>
      )}
      {status === 'moving' || status === 'waiting_for_team' ? (
        <p role="status" data-testid="move-moving">
          <span className="font-medium text-fg">{MOVING}</span>{' '}
          <span className="text-muted">{MOVING_TEXT}</span>
        </p>
      ) : null}
      {status === 'waiting_for_host' && (
        <p role="status" data-testid="move-waiting">
          <span className="font-medium text-fg">{WAITING_FOR_SIGN_IN}</span>{' '}
          <Link
            className="underline"
            to={integrationsLink(repo.local.workstationId, 'github', { connect: true })}
          >
            {CONNECT_GITHUB}
          </Link>
        </p>
      )}
      {status === 'failed' && (
        <div role="alert" data-testid="move-failed" className="rounded-card border border-line p-2">
          <p className="font-medium text-fg">{MOVE_FAILED(projectName)}</p>
          <p className="text-muted">{repo.move?.error}</p>
          <p className="text-muted">{MOVE_FAILED_TEXT(computer)}</p>
        </div>
      )}
      <ErrorBox error={move.error} />
      {canMove && !open && (
        <div>
          <button
            type="button"
            className="rounded-card border border-control px-3 py-1.5 text-sm font-medium"
            disabled={move.isPending}
            onClick={start}
          >
            {status === 'failed' ? TRY_AGAIN : CONNECT_GITHUB}
          </button>
        </div>
      )}
    </div>
  );
}
