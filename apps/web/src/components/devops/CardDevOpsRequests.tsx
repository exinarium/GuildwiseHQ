import { useDevOpsRequests } from '../../api/queries/devops.ts';
import { formatDateTime } from '../../lib/time.ts';
import { Badge, Panel } from '../ui.tsx';
import { DevOpsRequestActions } from './DevOpsRequestActions.tsx';

const TONE = {
  queued: 'neutral',
  running: 'blue',
  needs_approval: 'amber',
  done: 'green',
  failed: 'red',
  cancelled: 'neutral',
} as const;

const LABEL = {
  queued: 'queued',
  running: 'running',
  needs_approval: 'needs approval',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
} as const;

/** The DevOps requests of one card, with Cancel and Retry. Nothing renders when the card has none. */
export function CardDevOpsRequests({ cardId }: { cardId: string }) {
  const q = useDevOpsRequests({ cardId });
  const requests = q.data ?? [];
  if (requests.length === 0) return null;
  return (
    <Panel title="DevOps requests" data-testid="card-devops-requests">
      <ul className="flex flex-col gap-2">
        {requests.map((r) => (
          <li key={r.id} className="flex flex-col gap-1 text-sm" data-testid={`card-devops-${r.id}`}>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={TONE[r.status]}>{LABEL[r.status]}</Badge>
              <span className="min-w-0 flex-1 truncate font-medium">{r.summary}</span>
              {r.held && <span className="text-xs text-subtle">held on {r.workstationName}</span>}
              {(r.attempt ?? 1) > 1 && <span className="text-xs text-subtle">attempt {r.attempt}</span>}
            </div>
            {r.cancelled && (
              <p className="text-xs text-subtle">
                {r.cancelled.reason === 'no_longer_needed'
                  ? `No longer needed (checked by ${r.cancelled.byName}, ${formatDateTime(r.cancelled.at)})`
                  : `Cancelled by ${r.cancelled.byName}, ${formatDateTime(r.cancelled.at)}`}
                {r.cancelled.reason === 'no_longer_needed' && r.resultSummary && (
                  <span className="block" data-testid="devops-checked-note">
                    {r.resultSummary}
                  </span>
                )}
              </p>
            )}
            <DevOpsRequestActions request={r} source="card" />
          </li>
        ))}
      </ul>
    </Panel>
  );
}
