import { MAINTENANCE_WORDS, type OrgMaintenanceResponse } from '@aom/shared';
import { Link } from 'react-router';
import { Badge, ErrorBox, ListSkeleton, Panel } from '../ui.tsx';

type Computer = OrgMaintenanceResponse['computers'][number];

/**
 * The maintenance permission per computer serving this organization, read-only: it is switched only on the computer
 * itself. Each row links to that computer's DevOps log when the viewer owns the computer (nobody else may open it).
 */
export function MaintenanceComputers({
  query,
}: {
  query: { data?: Computer[] | undefined; isPending: boolean; error: unknown; refetch: () => unknown };
}) {
  return (
    <Panel title={MAINTENANCE_WORDS.webSection}>
      <p className="mb-3 text-sm text-muted">{MAINTENANCE_WORDS.webNote}</p>
      {query.isPending && <ListSkeleton label="Loading computers" rows={2} />}
      {query.error ? <ErrorBox error={query.error} onRetry={() => query.refetch()} /> : null}
      {query.data && query.data.length === 0 && (
        <p className="text-sm text-subtle">{MAINTENANCE_WORDS.webNone}</p>
      )}
      {query.data && query.data.length > 0 && (
        <ul className="divide-y divide-line text-sm" data-testid="maintenance-computers">
          {query.data.map((c) => (
            <li
              key={c.workstationId}
              className="flex flex-wrap items-center gap-2 py-2"
              data-testid="maintenance-computer"
            >
              <span className="font-medium text-fg">{c.name}</span>
              <Badge tone={c.on ? 'success' : 'neutral'}>
                {c.on === null
                  ? MAINTENANCE_WORDS.notReported
                  : c.on
                    ? MAINTENANCE_WORDS.on
                    : MAINTENANCE_WORDS.off}
              </Badge>
              {c.ownedByMe ? (
                <Link
                  to={`/settings/computers/${c.workstationId}/devops-log`}
                  className="text-xs text-accent underline"
                  data-testid="maintenance-devops-log"
                >
                  {MAINTENANCE_WORDS.webLog}
                </Link>
              ) : (
                <span className="text-xs text-subtle">{MAINTENANCE_WORDS.webNotOwner}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
