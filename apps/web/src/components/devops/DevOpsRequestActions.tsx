import type { CancelDevOpsRequest, DevOpsRequestDto } from '@aom/shared';
import { useState } from 'react';
import {
  useCancelDevOpsRequest,
  useDevOpsRequest,
  useRetryDevOpsRequest,
} from '../../api/queries/devops.ts';
import { Button, ConfirmDialog } from '../ui.tsx';

type Source = CancelDevOpsRequest['source'];

/**
 * Cancel and Retry for one DevOps request. The server decides what the viewer may do (`actions`): Cancel for a request
 * that is queued, running or waiting for a yes, Retry for a failed or cancelled one. Nothing renders when neither applies.
 * The same component sits on the card page, the Desk, the DevOps requests list and the approvals page.
 */
export function DevOpsRequestActions({
  request,
  requestId,
  source,
}: {
  request?: DevOpsRequestDto;
  requestId?: string;
  source: Source;
}) {
  const loaded = useDevOpsRequest(request ? null : (requestId ?? null));
  const r = request ?? loaded.data?.request;
  const cancel = useCancelDevOpsRequest();
  const retry = useRetryDevOpsRequest();
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  if (!r) return null;
  const actions = r.actions ?? { cancel: false, retry: false, retryBlocked: null };
  if (!actions.cancel && !actions.retry && !actions.retryBlocked && !message) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid={`devops-actions-${r.id}`}>
      {actions.cancel && (
        <Button
          variant="danger"
          data-testid={`devops-cancel-${r.id}`}
          disabled={cancel.isPending}
          onClick={() => setConfirm(true)}
        >
          Cancel request
        </Button>
      )}
      {actions.retry && (
        <Button
          data-testid={`devops-retry-${r.id}`}
          disabled={retry.isPending}
          onClick={() => retry.mutate({ id: r.id, source }, { onSuccess: (x) => setMessage(x.message) })}
        >
          Retry
        </Button>
      )}
      {!actions.retry && actions.retryBlocked && (
        <span className="text-xs text-subtle" data-testid={`devops-retry-blocked-${r.id}`}>
          {actions.retryBlocked}
        </span>
      )}
      {message && (
        <span className="text-xs text-subtle" role="status" data-testid={`devops-action-message-${r.id}`}>
          {message}
        </span>
      )}
      {(cancel.error || retry.error) && (
        <span className="text-xs text-danger" role="alert">
          {((cancel.error ?? retry.error) as Error).message}
        </span>
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Cancel this DevOps request?"
        description="The workstation drops it and nothing more runs for it. You can retry it later."
        confirmLabel="Cancel request"
        pending={cancel.isPending}
        onConfirm={() =>
          cancel.mutate(
            { id: r.id, source },
            {
              onSuccess: (x) => setMessage(x.message),
              onSettled: () => setConfirm(false),
            },
          )
        }
      />
    </div>
  );
}
