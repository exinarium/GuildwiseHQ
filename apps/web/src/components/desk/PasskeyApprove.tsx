import type { DeskPasskeyAssertion, DeskPasskeyChallengeRequest } from '@aom/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Fingerprint, Lock } from 'lucide-react';
import { useEffect } from 'react';
import { Link } from 'react-router';
import { useDeskPasskeyApproval, useMyApprovalPasskeys } from '../../api/queries/desk-passkey.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import {
  PASSKEY_WORDS,
  passkeyMethodLabel,
  passkeySheetTitle,
  shortVersion,
} from '../../lib/passkey-words.ts';
import { Button, Callout, Dialog, Spinner, useToast } from '../ui.tsx';

/** Where a person adds a passkey: the approvals page of their workstation (the list when there are several). */
function useAddPasskeyPath(): string {
  const ws = useWorkstations({ refetchInterval: false });
  const mine = ws.data ?? [];
  return mine.length === 1 && mine[0] ? `/settings/computers/${mine[0].id}/approvals` : '/settings/computers';
}

/** No passkey yet: the way to add one, and no other way to approve (never a password or code). */
export function PasskeyEmptyState({ testId = 'passkey-empty' }: { testId?: string }) {
  const path = useAddPasskeyPath();
  return (
    <Callout tone="warning" role="status" data-testid={testId} title={PASSKEY_WORDS.emptyTitle}>
      <p>{PASSKEY_WORDS.emptyText}</p>
      <Link to={path} className="mt-1 inline-block font-medium underline" data-testid="passkey-add-link">
        {PASSKEY_WORDS.addPasskey}
      </Link>
    </Callout>
  );
}

/**
 * Approves one Desk item with a passkey bound to its exact version: the button, the sheet (waiting for the passkey,
 * cancelled, failed, stale) and the empty state when the person has no passkey yet. `submit` is the item's own request
 * with the signed assertion; the server decides, the browser only asks for the passkey.
 */
export function PasskeyApprove({
  itemId,
  title,
  label,
  versionLabel,
  release,
  disabled,
  askedBy,
  submit,
  onStale,
  onApproved,
  className,
  testId = 'passkey-approve',
}: {
  itemId: string;
  /** The item's title, shown in the sheet. */
  title: string;
  /** The button words: "Approve with passkey" or "Release with passkey". */
  label: string;
  /** The version the item shows now (7 characters of the commit), when it has one. */
  versionLabel: string | null | undefined;
  /** A release: the version, components and notes the owner chose (what the passkey signs). */
  release?: DeskPasskeyChallengeRequest['release'];
  disabled?: boolean;
  /** Who asked, for "Approved. {name} carries on." */
  askedBy?: string | null;
  submit: (assertion: DeskPasskeyAssertion) => Promise<unknown>;
  /** The item changed after it was shown: read it again. */
  onStale?: () => void;
  onApproved?: () => void;
  className?: string;
  testId?: string;
}) {
  const mine = useMyApprovalPasskeys();
  const toast = useToast();
  const qc = useQueryClient();
  const addPath = useAddPasskeyPath();
  const { state, open, sign, retry, close } = useDeskPasskeyApproval({
    itemId,
    ...(release ? { release } : {}),
    submit,
    // the item changed after it was shown: read it again, so the Desk shows the new version
    onStale: () => {
      for (const key of ['desk', 'board', 'card']) void qc.invalidateQueries({ queryKey: [key] });
      onStale?.();
    },
  });
  useEffect(() => {
    if (state.phase !== 'done') return;
    toast.success(PASSKEY_WORDS.approved(askedBy ?? null));
    onApproved?.();
    close();
  }, [state.phase, askedBy, onApproved, close, toast]);

  if (mine.data && mine.data.passkeys.length === 0) return <PasskeyEmptyState testId={`${testId}-empty`} />;

  const shown = shortVersion(state.versionLabel ?? versionLabel);
  const method = passkeyMethodLabel();
  const sheetOpen = state.phase !== 'idle' && state.phase !== 'done';
  const waiting = state.phase === 'prompting' || state.phase === 'submitting';
  const text = shown ? PASSKEY_WORDS.withVersion(title, shown) : PASSKEY_WORDS.withoutVersion(title);
  return (
    <>
      <div className={className}>
        <Button
          variant="primary"
          className="min-h-11 sm:min-h-0"
          disabled={disabled || mine.isPending}
          onClick={open}
          data-testid={testId}
        >
          {label}
        </Button>
        {shortVersion(versionLabel) && (
          <p className="mt-1 text-xs text-subtle" data-testid="passkey-exact-version">
            {PASSKEY_WORDS.exactVersion(shortVersion(versionLabel) as string)}
          </p>
        )}
      </div>
      <Dialog
        open={sheetOpen}
        onOpenChange={(o) => {
          if (!o) close();
        }}
        title={passkeySheetTitle(method)}
        description={text}
        dismissible={!waiting}
        footer={
          <Button onClick={close} data-testid="passkey-cancel">
            {PASSKEY_WORDS.cancel}
          </Button>
        }
      >
        <div className="flex flex-col items-center gap-4 py-2 text-center" data-testid="passkey-sheet">
          <p className="flex items-center gap-1 text-xs text-subtle">
            <Lock aria-hidden="true" className="size-3" />
            {typeof window === 'undefined' ? '' : window.location.host}
          </p>
          {(state.phase === 'ready' || waiting || state.phase === 'loading') && (
            <>
              <button
                type="button"
                aria-label={PASSKEY_WORDS.useButton}
                disabled={state.phase !== 'ready'}
                onClick={sign}
                data-testid="passkey-use"
                className="flex size-20 items-center justify-center rounded-full bg-brand text-brand-fg disabled:opacity-70"
              >
                {state.phase === 'ready' ? (
                  <Fingerprint aria-hidden="true" className="size-9" />
                ) : (
                  <Spinner label={PASSKEY_WORDS.useButton} />
                )}
              </button>
            </>
          )}
          {state.phase === 'cancelled' && (
            <Callout tone="warning" role="alert" data-testid="passkey-cancelled">
              <p>{PASSKEY_WORDS.cancelled}</p>
              <Button className="mt-2" onClick={retry} data-testid="passkey-retry">
                {PASSKEY_WORDS.tryAgain}
              </Button>
            </Callout>
          )}
          {state.phase === 'failed' && (
            <Callout tone="danger" role="alert" data-testid="passkey-failed">
              <p>{PASSKEY_WORDS.failed}</p>
              {state.message && <p className="mt-1 text-sm">{state.message}</p>}
              <div className="mt-2 flex flex-wrap items-center justify-center gap-3">
                {!state.noMatchingPasskey && (
                  <Button onClick={retry} data-testid="passkey-retry">
                    {PASSKEY_WORDS.tryAgain}
                  </Button>
                )}
                <Link to={addPath} className="font-medium underline" data-testid="passkey-add-link">
                  {PASSKEY_WORDS.addPasskey}
                </Link>
              </div>
            </Callout>
          )}
          {state.phase === 'stale' && (
            <Callout tone="warning" role="alert" data-testid="passkey-stale">
              <p>{PASSKEY_WORDS.stale(shortVersion(state.versionLabel))}</p>
              <Button className="mt-2" onClick={close} data-testid="passkey-look-again">
                {PASSKEY_WORDS.lookAgain}
              </Button>
            </Callout>
          )}
        </div>
      </Dialog>
    </>
  );
}
