import type { PushDevice } from '@aom/shared';
import { CheckCircle2, ShieldAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../api/client.ts';
import { useCreatePairing, useDevicePairing } from '../api/queries/devices.ts';
import { usePushDevices, useSendPushTest, useUpdatePushDevice } from '../api/queries/push.ts';
import { QrCode } from '../components/security/QrCode.tsx';
import {
  Badge,
  Button,
  ButtonLink,
  ErrorBox,
  PageHeader,
  Panel,
  Skeleton,
  useToast,
} from '../components/ui.tsx';
import { DEVICE_WORDS as W } from '../lib/device-words.ts';
import { usePageTitle } from '../lib/usePageTitle.ts';
import { WristPolicyCard } from './settings/Devices.tsx';

/**
 * `/start/devices` (d-01..d-03): add a phone by scanning a code, turn on the watch, and choose what the wrist may decide.
 * The code is single use and lives five minutes; the page asks every 2 s whether the phone is connected.
 */
export function StartDevices() {
  usePageTitle(W.setupTitle);
  const create = useCreatePairing();
  const [pairingId, setPairingId] = useState<string | null>(null);
  const state = useDevicePairing(pairingId);
  const started = useRef(false);

  const newCode = () =>
    create.mutate(undefined, {
      onSuccess: (p) => setPairingId(p.id),
    });

  // biome-ignore lint/correctness/useExhaustiveDependencies: one code when the page opens
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    newCode();
  }, []);

  const s = state.data?.state;
  const failed = s === 'expired' || s === 'used';
  const connected = s === 'connected' ? state.data?.device : undefined;

  return (
    <div className="mx-auto max-w-3xl" data-testid="start-devices">
      <PageHeader title={W.setupTitle} sub={W.setupSub} back={{ to: '/settings/devices', label: W.title }} />
      <div className="space-y-4">
        <Panel>
          <h2 className="text-lg font-semibold text-fg">{W.scanTitle}</h2>
          <p className="mt-1 text-sm text-muted">{W.scanHint}</p>
          <div className="mt-4 flex flex-col items-start gap-3">
            {connected ? (
              <p className="flex items-center gap-2 text-base text-fg" data-testid="pair-connected">
                <CheckCircle2 aria-hidden className="size-5 text-success" />
                {W.connected(connected.label)}
              </p>
            ) : create.isError ? (
              <ErrorBox error={create.error} onRetry={newCode} />
            ) : failed ? (
              <div className="flex flex-col items-start gap-3" data-testid="pair-code-failed">
                <p className="flex items-center gap-2 text-sm text-fg">
                  <ShieldAlert aria-hidden className="size-5 text-warning" />
                  {W.codeFailed}
                </p>
                <Button onClick={newCode} loading={create.isPending}>
                  {W.newCode}
                </Button>
              </div>
            ) : create.data && !create.isPending ? (
              <div data-testid="pair-qr">
                <QrCode value={create.data.url} label={W.codeLabel} size={200} />
              </div>
            ) : (
              <div role="status" aria-live="polite">
                <span className="sr-only">Loading</span>
                <Skeleton className="size-[200px]" />
              </div>
            )}
          </div>
        </Panel>
        <WatchStep phone={connected} />
        <WristPolicyCard />
        <div className="flex flex-wrap justify-end gap-2">
          <ButtonLink to="/settings/devices" variant="ghost">
            {W.skip}
          </ButtonLink>
          <ButtonLink to="/settings/devices" variant="primary">
            {W.done}
          </ButtonLink>
        </div>
      </div>
    </div>
  );
}

/** d-02: the watch mirrors the phone. Wear OS gets buttons; Apple Watch shows and opens on the iPhone. */
function WatchStep({ phone }: { phone: PushDevice | undefined }) {
  const devices = usePushDevices();
  const update = useUpdatePushDevice();
  const test = useSendPushTest();
  const toast = useToast();
  const phones = (devices.data?.devices ?? []).filter((d) => d.kind !== 'computer');
  const target = phone ?? phones[0];
  const on = target?.watch === 'wear_os';

  const sendTest = () =>
    test.mutate(target ? { deviceId: target.id } : {}, {
      onSuccess: (r) => (r.sent > 0 ? toast.success(W.testSent(r.sent)) : toast.error(W.testFailed)),
      onError: (e) => toast.error(errorMessage(e)),
    });

  return (
    <Panel>
      <h2 className="text-lg font-semibold text-fg">{W.watchTitle}</h2>
      <p className="mt-1 text-sm text-muted">{W.watchHint}</p>
      <ul className="mt-4 divide-y divide-line">
        <li className="flex items-center gap-3 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-base text-fg">{W.wearOs}</p>
            <p className="text-sm text-muted">{W.wearOsHint}</p>
          </div>
          {on ? (
            <Badge tone="success">{W.on}</Badge>
          ) : (
            <Button
              size="sm"
              disabled={!target}
              loading={update.isPending}
              onClick={() => target && update.mutate({ id: target.id, update: { watch: 'wear_os' } })}
            >
              {W.turnOn}
            </Button>
          )}
        </li>
        <li className="flex items-center gap-3 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-base text-fg">{W.appleWatch}</p>
            <p className="text-sm text-muted">{W.appleWatchHint}</p>
          </div>
          <Badge tone="neutral">{W.appleWatchChip}</Badge>
        </li>
      </ul>
      <Button
        className="mt-3"
        variant="secondary"
        disabled={!target}
        loading={test.isPending}
        onClick={sendTest}
      >
        {W.testWrist}
      </Button>
    </Panel>
  );
}
