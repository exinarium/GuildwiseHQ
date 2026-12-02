import { type ApprovalItemDto, type DeskItemDto, holdAgeText } from '@aom/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { errorMessage } from '../api/client.ts';
import { passkeySupport, usePasskeyHeldApproval } from '../api/queries/passkey-approval.ts';
import { useDenyHeldItem, useWorkstationApprovals, useWorkstationPasskeys } from '../api/queries/passkeys.ts';
import { DevOpsRequestActions } from './devops/DevOpsRequestActions.tsx';
import { LocalCommand } from './LocalCommand.tsx';
import { Badge, Button, Callout, ConfirmDialog } from './ui.tsx';

/**
 * A24: the Desk item of something a workstation holds until its owner decides. The decision stays on the workstation:
 * Deny is relayed (it can only refuse), Approve exists only for a passkey kind with a live challenge and goes through the
 * passkey relay, and the approvals page is always one click away. This item never approves anything on its own.
 */
export function WorkstationHoldDeskItem({ item }: { item: DeskItemDto }) {
  const hold = item.hold;
  const wsId = hold?.workstationId ?? '';
  const live = hold?.open === true && hold.online;
  // The live list tells whether a passkey can approve this one right now; only polled for a passkey kind.
  const approvals = useWorkstationApprovals(live && hold?.passkeyKind ? wsId : undefined);
  const passkeys = useWorkstationPasskeys(live && hold?.passkeyKind ? wsId : undefined);
  const { approve, busy, error } = usePasskeyHeldApproval(wsId, passkeys.data?.rpId);
  const deny = useDenyHeldItem(wsId);
  const [confirming, setConfirming] = useState(false);
  if (!hold) return null;
  const live2: ApprovalItemDto | undefined = approvals.data?.items.find((i) => i.id === hold.holdId);
  const support = passkeySupport(passkeys.data?.origin);
  const canApprove = live && hold.passkeyKind && !!live2?.passkeyApprovable && !support;
  const approvalsPage = `/workstations/${hold.workstationId}/approvals`;
  const sent = !!hold.denyRequestedAt;
  const ageMinutes = Math.max(0, Math.floor((Date.now() - Date.parse(hold.heldAt)) / 60_000));

  return (
    <div className="mt-2 flex flex-col gap-3" data-testid="workstation-hold-item">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
        <Badge tone="warning">{hold.kind}</Badge>
        <span data-testid="hold-for">
          {hold.card ? (
            <>
              for{' '}
              <Link to={`/cards/${hold.card.id}`} className="font-medium text-brand-text underline">
                {hold.card.ref}
              </Link>
            </>
          ) : hold.devopsRequestId ? (
            'for a DevOps request'
          ) : (
            'for this workstation'
          )}
        </span>
        <span>
          on{' '}
          <Link
            to={`/workstations?open=${hold.workstationId}`}
            className="font-medium text-brand-text underline"
            data-testid="hold-workstation"
          >
            {hold.workstationName}
          </Link>
        </span>
        <span data-testid="hold-age">waiting {holdAgeText(ageMinutes)}</span>
      </div>
      <p className="text-sm break-words text-fg" data-testid="hold-summary">
        {hold.summary}
      </p>
      {!hold.online && hold.open && (
        <Callout tone="warning" role="status" data-testid="hold-offline">
          Workstation offline: it still waits there and shows here until the workstation reports again.
        </Callout>
      )}
      <LocalCommand
        command={hold.approveCommand}
        kind="held"
        heldId={hold.holdId}
        testId="hold-approve-command"
      />
      {sent && (
        <p className="text-sm text-muted" data-testid="hold-deny-sent">
          Refusal sent to {hold.workstationName}…
        </p>
      )}
      {hold.denyError && (
        <p className="text-sm text-danger" role="alert" data-testid="hold-deny-error">
          {hold.denyError}
        </p>
      )}
      {error && error.itemId === hold.holdId && (
        <p className="text-sm text-danger" role="alert" data-testid="hold-approve-error">
          {error.message}
        </p>
      )}
      {deny.error && (
        <p className="text-sm text-danger" role="alert">
          {errorMessage(deny.error)}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {canApprove && live2 && (
          <Button
            variant="primary"
            loading={busy === hold.holdId}
            onClick={() => void approve(live2)}
            data-testid="hold-approve"
          >
            Approve with passkey
          </Button>
        )}
        <Button
          variant="secondary"
          disabled={sent || deny.isPending}
          onClick={() => setConfirming(true)}
          data-testid="hold-deny"
        >
          Deny
        </Button>
        {hold.devopsRequestId && <DevOpsRequestActions requestId={hold.devopsRequestId} source="desk" />}
        <Link
          to={approvalsPage}
          className="text-sm font-medium text-brand-text underline"
          data-testid="hold-open-approvals"
        >
          Open approvals page
        </Link>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Refuse this request?"
        description={
          hold.canRelayDeny
            ? `${hold.workstationName} will refuse it. This cannot be undone.`
            : `${hold.workstationName} cannot be told from here right now. On that computer run the command below to refuse it.`
        }
        confirmLabel={hold.canRelayDeny ? 'Deny' : 'Close'}
        pending={deny.isPending}
        onConfirm={() => {
          setConfirming(false);
          if (hold.canRelayDeny) deny.mutate(hold.holdId);
        }}
      >
        {!hold.canRelayDeny && (
          <LocalCommand
            command={hold.denyCommand}
            kind="held"
            heldId={hold.holdId}
            sentence="Refuse it on that computer:"
            testId="hold-deny-command"
          />
        )}
      </ConfirmDialog>
    </div>
  );
}
