import { ArrowRight, CheckCircle2, Circle, CircleAlert, CircleHelp, Clock } from 'lucide-react';

/** What the server posts with a delegated request's route line and result line. */
export interface DelegationData {
  id?: string;
  taskId?: string;
  attempt?: number;
  route?: string;
  who?: string;
  status?: string;
  exhausted?: boolean;
  final?: boolean;
}

/** The message's delegation data, or null when it is not a route or result line. */
export function delegationOf(data: Record<string, unknown>): DelegationData | null {
  const d = data.delegation;
  return d && typeof d === 'object' ? (d as DelegationData) : null;
}

const STATUS: Record<string, { label: string; tone: string }> = {
  active: { label: 'working', tone: 'text-info' },
  done: { label: 'done', tone: 'text-success' },
  failed: { label: 'failed', tone: 'text-danger' },
  no_answer: { label: 'no answer', tone: 'text-warning' },
  timed_out: { label: 'timed out', tone: 'text-warning' },
  cancelled: { label: 'stopped', tone: 'text-subtle' },
  waiting_owner: { label: 'needs you', tone: 'text-warning' },
};

function StatusIcon({ status }: { status: string }) {
  const cls = 'size-3.5 shrink-0';
  if (status === 'done') return <CheckCircle2 aria-hidden="true" className={cls} />;
  if (status === 'failed') return <CircleAlert aria-hidden="true" className={cls} />;
  if (status === 'waiting_owner') return <CircleHelp aria-hidden="true" className={cls} />;
  if (status === 'timed_out' || status === 'no_answer') return <Clock aria-hidden="true" className={cls} />;
  if (status === 'active') return <ArrowRight aria-hidden="true" className={cls} />;
  return <Circle aria-hidden="true" className={cls} />;
}

/**
 * One line in Ada's chat for a request she handed on: who does it and why, or how it ended. A result written by DevOps
 * or a colleague is shown apart, folded, and marked as not checked.
 */
export function RouteLine({
  body,
  delegation,
  result,
  untrusted,
}: {
  body: string;
  delegation: DelegationData;
  result?: string | undefined;
  untrusted?: boolean | undefined;
}) {
  const status = delegation.exhausted ? 'waiting_owner' : (delegation.status ?? 'active');
  const s = STATUS[status] ?? { label: status, tone: 'text-subtle' };
  const from =
    delegation.route === 'consult' ? `Advice from ${delegation.who ?? 'a colleague'}` : 'Reported by DevOps';
  return (
    <li
      data-testid="chat-route-line"
      data-route={delegation.route ?? ''}
      data-status={status}
      className="mx-auto flex w-full max-w-2xl flex-col gap-1 rounded-md border border-line bg-sunken px-3 py-2 text-sm"
    >
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 ${s.tone}`}>
          <StatusIcon status={status} />
        </span>
        <span className="min-w-0 flex-1 break-words text-fg">{body}</span>
        <span data-testid="chat-route-status" className={`shrink-0 text-xs font-medium ${s.tone}`}>
          {s.label}
        </span>
      </div>
      {result && (
        <details className="text-xs text-muted">
          <summary className="cursor-pointer select-none">
            {untrusted ? `${from} (not checked)` : 'Result'}
          </summary>
          <p data-testid="chat-route-result" className="mt-1 whitespace-pre-wrap break-words">
            {result}
          </p>
        </details>
      )}
    </li>
  );
}
