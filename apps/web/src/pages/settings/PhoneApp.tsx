import type { PhoneKey } from '@aom/shared';
import { Smartphone } from 'lucide-react';
import { useState } from 'react';
import { errorMessage } from '../../api/client.ts';
import {
  cancelPhonePairing,
  usePhoneKeys,
  usePhonePairing,
  usePhonePairingState,
  useRemovePhoneKey,
} from '../../api/queries/phone.ts';
import { useCeoName } from '../../components/ceo/useCeoName.ts';
import { QrCode } from '../../components/security/QrCode.tsx';
import { Badge, Button, ConfirmDialog, Dialog, Panel, useToast } from '../../components/ui.tsx';
import { DEVICE_WORDS } from '../../lib/device-words.ts';

const W = DEVICE_WORDS.phoneApp;
const day = (iso: string) => new Date(iso).toLocaleDateString();
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * Settings > Phones and watches: the Guildwise app on a phone. Pairing needs a passkey on this device before a code is
 * made; the code is shown as a QR code (server address and one-time code). Removing a phone needs no passkey.
 */
export function PhoneApp() {
  const phones = usePhoneKeys();
  const ceoName = useCeoName();
  const [pairing, setPairing] = useState(false);
  const list = phones.data?.phones ?? [];
  return (
    <Panel title={W.title} padding="none" data-testid="phone-app">
      <p className="px-4 pt-3 text-sm text-muted">{W.sub(ceoName)}</p>
      {phones.isError ? (
        // A quiet line, not an alert: the rest of the page stays usable.
        <div className="flex flex-wrap items-center gap-3 px-4 pt-3" data-testid="phone-app-failed">
          <p className="text-sm text-muted">{W.listFailed}</p>
          <Button size="sm" variant="ghost" onClick={() => void phones.refetch()}>
            {W.retry}
          </Button>
        </div>
      ) : (
        list.length > 0 && (
          <ul className="divide-y divide-line" data-testid="phone-app-list">
            {list.map((p) => (
              <PhoneRow key={p.id} p={p} />
            ))}
          </ul>
        )
      )}
      <div className="px-4 py-3">
        <Button variant="primary" data-testid="phone-app-add" onClick={() => setPairing(true)}>
          {W.add}
        </Button>
      </div>
      {pairing && <PairPhoneSheet onClose={() => setPairing(false)} />}
    </Panel>
  );
}

function PhoneRow({ p }: { p: PhoneKey }) {
  const remove = useRemovePhoneKey();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3" data-testid="phone-app-row">
      <Smartphone aria-hidden="true" className="size-5 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p className="text-base text-fg">{W.row(p.label, p.organization.name)}</p>
        <p className="text-sm text-muted" data-testid="phone-app-used">
          {W.added(day(p.createdAt))} · {p.lastUsedAt ? W.lastUsed(day(p.lastUsedAt)) : W.neverUsed}
        </p>
        {p.state === 'expired' && (
          <p className="text-sm text-warning" data-testid="phone-app-ended">
            {W.ended}
          </p>
        )}
        {problem && (
          <p role="alert" className="text-sm text-danger">
            {problem}
          </p>
        )}
      </div>
      {p.state === 'expired' ? <Badge tone="warning">{W.endedBadge}</Badge> : null}
      <Button
        size="sm"
        data-testid="phone-app-remove"
        aria-label={`${W.remove} ${p.label}`}
        onClick={() => setConfirming(true)}
      >
        {W.remove}
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={W.removeTitle}
        description={W.removeBody}
        confirmLabel={W.remove}
        pending={remove.isPending}
        onConfirm={() =>
          remove.mutate(p.id, {
            onSuccess: () => {
              setConfirming(false);
              toast.success(W.removed);
            },
            onError: (e) => {
              setConfirming(false);
              setProblem(errorMessage(e));
            },
          })
        }
      />
    </li>
  );
}

/** The sheet: confirm with a passkey, then the QR code until the phone has paired or the code has ended. */
export function PairPhoneSheet({ onClose }: { onClose: () => void }) {
  const make = usePhonePairing();
  const code = make.data ?? null;
  const state = usePhonePairingState(code?.pairingId ?? null);
  const now = state.data?.state ?? 'waiting';
  const close = () => {
    // An unused code ends with the sheet.
    if (code && now === 'waiting') void cancelPhonePairing(code.pairingId).catch(() => undefined);
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) close();
      }}
      title={W.sheetTitle}
      description={W.advice}
    >
      <div className="space-y-4" data-testid="phone-app-sheet">
        {!code ? (
          <>
            <Button
              variant="primary"
              data-testid="phone-app-confirm"
              loading={make.isPending}
              onClick={() => make.mutate()}
            >
              {W.confirm}
            </Button>
            {make.isError && (
              <p role="alert" className="text-sm text-danger">
                {errorMessage(make.error)}
              </p>
            )}
          </>
        ) : (
          <>
            {now === 'waiting' && (
              <div className="space-y-2" data-testid="phone-app-qr">
                <QrCode value={code.qr} label={W.qrLabel} />
                <p className="text-sm text-muted">{W.address(code.base)}</p>
                <p className="text-sm text-muted">{W.codeHint}</p>
                <code
                  className="block break-all rounded-control bg-sunken px-3 py-2 text-sm text-fg"
                  data-testid="phone-app-code"
                >
                  {code.code}
                </code>
                <p className="text-xs text-subtle">{W.codeEnds(time(code.expiresAt))}</p>
              </div>
            )}
            {now === 'paired' ? (
              <p className="text-sm text-success" role="status" data-testid="phone-app-paired">
                {W.paired(state.data?.phone?.label ?? '')}
              </p>
            ) : now === 'expired' ? (
              <p className="text-sm text-warning" role="status" data-testid="phone-app-expired">
                {W.expired}
              </p>
            ) : (
              <p className="text-sm text-muted" role="status" data-testid="phone-app-waiting">
                {W.waiting}
              </p>
            )}
            <Button variant={now === 'paired' ? 'primary' : 'ghost'} onClick={close}>
              {W.done}
            </Button>
          </>
        )}
      </div>
    </Dialog>
  );
}
