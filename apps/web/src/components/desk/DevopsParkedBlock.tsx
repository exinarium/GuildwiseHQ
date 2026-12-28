import type { DevopsFixPlace } from '@aom/shared';
import { localCommandOk } from '@aom/shared';
import { Link } from 'react-router';
import { LocalCommand } from '../LocalCommand.tsx';

/**
 * A12.3: DevOps work waits on a workstation because the grant or the DevOps box setup is missing. The item says what is
 * missing and where the owner fixes it; it never approves or grants anything itself, and it closes by itself once the
 * work resumes.
 */
export function DevopsParkedBlock({ data }: { data: Record<string, unknown> }) {
  const cause = data.cause === 'box' ? 'box' : 'grant';
  const place: DevopsFixPlace =
    data.fixPlace === 'workstations_page' || data.fixPlace === 'approvals_page' ? data.fixPlace : 'terminal';
  const command = typeof data.command === 'string' && localCommandOk(data.command) ? data.command : null;
  const count = typeof data.parkedCount === 'number' ? data.parkedCount : 0;
  const workstationId = typeof data.workstationId === 'string' ? data.workstationId : null;
  return (
    <div className="mt-3 flex flex-col gap-2" data-testid="desk-devops-parked">
      {typeof data.missing === 'string' && (
        <p className="text-sm" data-testid="desk-devops-parked-missing">
          {data.missing}
        </p>
      )}
      {place === 'terminal' && (
        <LocalCommand
          command={command}
          kind={cause === 'grant' ? 'devops.grant' : 'setup'}
          testId="desk-devops-parked-command"
        />
      )}
      {place === 'workstations_page' && (
        <Link
          to={workstationId ? `/settings/computers?open=${workstationId}` : '/settings/computers'}
          className="text-brand-text underline"
          data-testid="desk-devops-parked-link"
        >
          Open the workstation
        </Link>
      )}
      {place === 'approvals_page' && (
        <p className="text-sm text-muted" data-testid="desk-devops-parked-approvals">
          Open Approvals on this computer, “The most DevOps may get”.
        </p>
      )}
      <p className="text-xs text-muted" data-testid="desk-devops-parked-note">
        {count > 0
          ? `${count} DevOps request${count === 1 ? ' waits' : 's wait'}; `
          : 'DevOps requests wait; '}
        they go on by themselves within about a minute after the fix. Nothing is cancelled.
      </p>
    </div>
  );
}
