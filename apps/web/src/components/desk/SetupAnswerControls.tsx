import { BOOTSTRAP_WORDS, DESK_SUBKIND, type DeskItemDto } from '@aom/shared';
import { useState } from 'react';
import { errorMessage } from '../../api/client.ts';
import { useResolveDeskItem } from '../../api/queries/desk.ts';
import { useDenyHeldItem } from '../../api/queries/passkeys.ts';
import { Button } from '../ui.tsx';
import { HeldApproveControls } from '../WorkstationHoldDeskItem.tsx';

/** What kind of answer a setup question takes, from the same fields the Desk reads. */
export type SetupAnswerKind = 'routine' | 'passkey' | 'computer' | 'notice' | 'read_only';

export function setupAnswerKind(item: DeskItemDto): SetupAnswerKind {
  if (item.subkind === 'workstation_local_step') return 'notice';
  if (item.subkind === DESK_SUBKIND.workstationHold) return item.hold ? 'computer' : 'read_only';
  if (!item.canAnswer) return 'read_only';
  if (item.data?.needsPasskey === true) return item.hold?.open ? 'passkey' : 'computer';
  return 'routine';
}

/**
 * The answer buttons of a Desk item shown on the setup page: the same routes, rights and passkey sheet as the Desk (Approve
 * through `/desk/:id/resolve`, a held step through the computer's approve command or the passkey relay, Not now through
 * `/resolve` or the relayed refusal). Not now first says what will not work and asks once more.
 */
export function SetupAnswerControls({
  item,
  computer,
  refusedText,
  onAnswered,
}: {
  item: DeskItemDto;
  computer: string;
  refusedText: string;
  onAnswered?: (answer: 'approved' | 'rejected') => void;
}) {
  const resolve = useResolveDeskItem();
  const deny = useDenyHeldItem(item.hold?.workstationId ?? '');
  const [confirming, setConfirming] = useState(false);
  const kind = setupAnswerKind(item);
  const hold = item.hold ?? null;
  const decide = (resolution: 'approved' | 'rejected') =>
    resolve.mutate({ id: item.id, body: { resolution } }, { onSuccess: () => onAnswered?.(resolution) });
  const refuse = () => {
    setConfirming(false);
    if (item.subkind === DESK_SUBKIND.workstationHold) {
      if (hold?.canRelayDeny) deny.mutate(hold.holdId, { onSuccess: () => onAnswered?.('rejected') });
    } else decide('rejected');
  };
  const canRefuse =
    item.subkind === DESK_SUBKIND.workstationHold
      ? !!hold?.canRelayDeny && !hold.denyRequestedAt
      : item.canAnswer;
  const busy = resolve.isPending || deny.isPending;

  if (kind === 'notice')
    return (
      <p className="text-sm" data-testid="setup-question-on-computer">
        {BOOTSTRAP_WORDS.setupPendingOnComputer(computer)}
      </p>
    );
  if (kind === 'read_only')
    return (
      <p className="text-sm text-muted" data-testid="setup-question-read-only">
        {BOOTSTRAP_WORDS.cannotAnswer(computer)}
      </p>
    );

  const notNow = canRefuse && (
    <Button
      variant="secondary"
      className="w-full sm:w-auto"
      disabled={busy}
      onClick={() => setConfirming(true)}
      data-testid="setup-question-not-now"
    >
      {BOOTSTRAP_WORDS.notNow}
    </Button>
  );

  return (
    <div className="flex flex-col gap-2">
      {(kind === 'computer' || kind === 'passkey') && (
        <p className="text-sm" data-testid="setup-question-on-computer">
          {BOOTSTRAP_WORDS.onComputerOnly(hold?.workstationName ?? computer)}
        </p>
      )}
      {confirming ? (
        // biome-ignore lint/a11y/useSemanticElements: a group of the confirmation's sentence and its two buttons
        <div
          role="group"
          aria-labelledby={`setup-refuse-${item.id}`}
          className="flex flex-col gap-2 rounded-card border border-line bg-warning-soft p-3"
          data-testid="setup-question-refuse"
        >
          <p id={`setup-refuse-${item.id}`} className="text-sm">
            {refusedText}
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              variant="secondary"
              className="w-full sm:w-auto"
              loading={busy}
              onClick={refuse}
              data-testid="setup-question-refuse-confirm"
            >
              {BOOTSTRAP_WORDS.notNow}
            </Button>
            <Button variant="ghost" className="w-full sm:w-auto" onClick={() => setConfirming(false)}>
              {BOOTSTRAP_WORDS.back}
            </Button>
          </div>
        </div>
      ) : kind === 'routine' ? (
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            variant="primary"
            className="w-full sm:w-auto"
            loading={resolve.isPending}
            onClick={() => decide('approved')}
            data-testid="setup-question-approve"
          >
            {BOOTSTRAP_WORDS.approve}
          </Button>
          {notNow}
        </div>
      ) : hold ? (
        <HeldApproveControls
          hold={hold}
          notes={
            hold.denyRequestedAt ? (
              <p className="text-sm text-muted" data-testid="hold-deny-sent">
                Refusal sent to {hold.workstationName}…
              </p>
            ) : undefined
          }
        >
          {notNow}
        </HeldApproveControls>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row">{notNow}</div>
      )}
      {(resolve.error || deny.error) && (
        <p className="text-sm text-danger" role="alert" data-testid="setup-question-error">
          {errorMessage(resolve.error ?? deny.error)}
        </p>
      )}
    </div>
  );
}
