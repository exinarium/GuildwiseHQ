import { useDevOpsRequests } from '../../api/queries/devops.ts';
import { formatDateTime } from '../../lib/time.ts';
import { useCeoName } from '../ceo/useCeoName.ts';
import { FreeShiftWait } from '../FreeShiftWait.tsx';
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

const CLOSED = {
  fixed: 'fixed',
  not_fixed: 'not fixed',
  superseded: 'replaced by a new request',
  not_needed: 'no longer needed',
} as const;

const GROUND = {
  stuck: 'was stuck',
  offline: 'was offline',
  devops_problem: 'was itself the problem',
} as const;

/** The DevOps requests of one card, with Cancel and Retry. Nothing renders when the card has none. */
export function CardDevOpsRequests({ cardId }: { cardId: string }) {
  const q = useDevOpsRequests({ cardId });
  const ceoName = useCeoName();
  const requests = q.data ?? [];
  if (requests.length === 0) return null;
  return (
    <Panel title="DevOps requests" data-testid="card-devops-requests">
      <ul className="flex flex-col gap-2">
        {requests.map((r) => (
          <li key={r.id} className="flex flex-col gap-1 text-sm" data-testid={`card-devops-${r.id}`}>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={TONE[r.status]}>{LABEL[r.status]}</Badge>
              {r.status === 'queued' && <FreeShiftWait wait={r.wait} testId={`card-devops-wait-${r.id}`} />}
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
            {r.repairs?.map((x) => (
              <p key={x.ref} className="text-xs text-subtle" data-testid={`devops-repair-${x.ref}`}>
                {`${r.closedByAda?.byName ?? ceoName} ran ${x.action} (DevOps ${GROUND[x.ground]}: ${x.why})`}
                {x.decision ? `: ${x.decision.replaceAll('_', ' ')}` : ''}
                {x.report ? `. ${x.report}` : ''}
              </p>
            ))}
            {r.closedByAda && (
              <p className="text-xs text-subtle" data-testid={`devops-closed-${r.id}`}>
                {`Closed by ${r.closedByAda.byName}: ${CLOSED[r.closedByAda.outcome]}. ${r.closedByAda.note}`}
              </p>
            )}
            <DevOpsRequestActions request={r} source="card" />
          </li>
        ))}
      </ul>
    </Panel>
  );
}
