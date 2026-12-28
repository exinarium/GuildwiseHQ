import { type ApprovalItemDto, type DeskItemDto, holdAgeText, type WorkstationHoldDto } from '@aom/shared';
import { type ReactNode, useState } from 'react';
import { Link } from 'react-router';
import { errorMessage } from '../api/client.ts';
import { passkeySupport, usePasskeyHeldApproval } from '../api/queries/passkey-approval.ts';
import { useDenyHeldItem, useWorkstationApprovals, useWorkstationPasskeys } from '../api/queries/passkeys.ts';
import { requestCode } from '../lib/approval-challenge.ts';
import { DevOpsRequestActions } from './devops/DevOpsRequestActions.tsx';
import { LocalCommand } from './LocalCommand.tsx';
import { Badge, Button, Callout, ConfirmDialog } from './ui.tsx';

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 50) : [];

/** A grouped approval: every step one yes runs, in order, and what runs without a yes. Nothing for a single hold. */
export function GroupSteps({ actions, ranWithout }: { actions: string[]; ranWithout: string[] }) {
  if (actions.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 text-sm text-fg" data-testid="hold-group-steps">
      <ol className="list-decimal pl-5">
        {actions.map((a, i) => (
          // the same label can appear twice; the position keeps the order
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed, ordered list of labels
          <li key={i}>{a}</li>
        ))}
      </ol>
      {ranWithout.length > 0 && (
        <>
          <p className="text-xs text-subtle">Runs without your yes:</p>
          <ul className="list-disc pl-5 text-xs text-subtle">
            {ranWithout.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/**
 * How to approve one hold on its computer: the approve command for that computer and, for a passkey kind with a live
 * challenge, "Approve with passkey" (the computer checks the passkey itself). `notes` show under the command, `children`
 * are further buttons in the same row. Used by the hold's own item and by a tool item that waits on the computer.
 */
export function HeldApproveControls({
  hold,
  notes,
  children,
}: {
  hold: WorkstationHoldDto;
  notes?: ReactNode;
  children?: ReactNode;
}) {
  const wsId = hold.workstationId;
  const live = hold.open && hold.online;
  // The live list tells whether a passkey can approve this one right now; only polled for a passkey kind.
  const approvals = useWorkstationApprovals(live && hold.passkeyKind ? wsId : undefined);
  const passkeys = useWorkstationPasskeys(live && hold.passkeyKind ? wsId : undefined);
  const { approve, busy, error } = usePasskeyHeldApproval(wsId, passkeys.data?.rpId);
  const [approving, setApproving] = useState(false);
  const live2: ApprovalItemDto | undefined = approvals.data?.items.find((i) => i.id === hold.holdId);
  const support = passkeySupport(passkeys.data?.origin);
  const canApprove = live && hold.passkeyKind && !!live2?.passkeyApprovable && !support;
  return (
    <>
      <LocalCommand
        command={hold.approveCommand}
        kind="held"
        heldId={hold.holdId}
        testId="hold-approve-command"
      />
      {notes}
      {error && error.itemId === hold.holdId && (
        <p className="text-sm text-danger" role="alert" data-testid="hold-approve-error">
          {error.message}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {canApprove && live2 && (
          <Button
            variant="primary"
            loading={busy === hold.holdId}
            onClick={() => setApproving(true)}
            data-testid="hold-approve"
          >
            Approve with passkey
          </Button>
        )}
        {children}
      </div>
      {live2 && (
        <ConfirmDialog
          open={approving}
          onOpenChange={setApproving}
          title="Approve with your passkey?"
          description={`${hold.workstationName} runs exactly this, and nothing else. It checks your passkey itself.`}
          confirmLabel="Approve with passkey"
          tone="primary"
          pending={busy === hold.holdId}
          onConfirm={() => {
            setApproving(false);
            void approve(live2);
          }}
        >
          <div className="flex flex-col gap-2 text-sm" data-testid="hold-approve-confirm">
            <p className="break-words text-fg">{live2.summary}</p>
            {live2.group ? (
              <GroupSteps actions={live2.group.actions} ranWithout={live2.group.ranWithout} />
            ) : (
              live2.detail && (
                <pre
                  className="max-h-64 overflow-auto rounded bg-surface-2 p-2 text-xs whitespace-pre-wrap"
                  data-testid="hold-approve-detail"
                >
                  {live2.detail}
                </pre>
              )
            )}
            {requestCode(live2.requestHash) && (
              <p className="text-xs text-muted" data-testid="hold-request-code">
                Request code <code>{requestCode(live2.requestHash)}</code>
                {live2.passkey
                  ? `, valid until ${new Date(live2.passkey.expiresAt).toLocaleTimeString()}`
                  : ''}
                . The workstation's own Approvals page shows the same code.
              </p>
            )}
          </div>
        </ConfirmDialog>
      )}
    </>
  );
}

/**
 * A24: the Desk item of something a workstation holds until its owner decides. The decision stays on the workstation:
 * Deny is relayed (it can only refuse), Approve exists only for a passkey kind with a live challenge and goes through the
 * passkey relay, and the approvals page is always one click away. This item never approves anything on its own.
 */
export function WorkstationHoldDeskItem({ item }: { item: DeskItemDto }) {
  const hold = item.hold;
  const deny = useDenyHeldItem(hold?.workstationId ?? '');
  const [confirming, setConfirming] = useState(false);
  if (!hold) return null;
  const approvalsPage = `/settings/computers/${hold.workstationId}/approvals`;
  const sent = !!hold.denyRequestedAt;
  // the hold's own request, and every DevOps request waiting in a grouped hold: each gets its own Cancel
  const requestIds = [
    ...new Set([
      ...(hold.devopsRequestId ? [hold.devopsRequestId] : []),
      ...stringList(item.data?.devopsRequestIds),
    ]),
  ];
  const ageMinutes = Math.max(0, Math.floor((Date.now() - Date.parse(hold.heldAt)) / 60_000));

  return (
    <div className="mt-2 flex flex-col gap-3" data-testid="workstation-hold-item">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
        {hold.kindLabel && (
          <Badge tone="warning" data-testid="hold-kind">
            {hold.kindLabel}
          </Badge>
        )}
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
            to={`/settings/computers?open=${hold.workstationId}`}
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
      <GroupSteps actions={stringList(item.data?.actions)} ranWithout={stringList(item.data?.ranWithout)} />
      {!hold.online && hold.open && (
        <Callout tone="warning" role="status" data-testid="hold-offline">
          Workstation offline: it still waits there and shows here until the workstation reports again.
        </Callout>
      )}
      <HeldApproveControls
        hold={hold}
        notes={
          <>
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
          </>
        }
      >
        <Button
          variant="secondary"
          disabled={sent || deny.isPending}
          onClick={() => setConfirming(true)}
          data-testid="hold-deny"
        >
          Deny
        </Button>
        {requestIds.map((id) => (
          <DevOpsRequestActions key={id} requestId={id} source="desk" />
        ))}
        <Link
          to={approvalsPage}
          className="text-sm font-medium text-brand-text underline"
          data-testid="hold-open-approvals"
        >
          Open approvals page
        </Link>
      </HeldApproveControls>
      {deny.error && (
        <p className="text-sm text-danger" role="alert">
          {errorMessage(deny.error)}
        </p>
      )}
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
