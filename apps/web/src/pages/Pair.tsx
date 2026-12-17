import { Bell, Fingerprint, ShieldAlert, Smartphone } from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '../api/client.ts';
import { pairWithPasskey } from '../api/queries/devices.ts';
import { AuthFrame } from '../components/auth/AuthFrame.tsx';
import { Button, ButtonLink, EmptyState } from '../components/ui.tsx';
import { usePushSubscription } from '../hooks/usePushSubscription.ts';
import { DEVICE_WORDS as W } from '../lib/device-words.ts';
import { isIos, isStandalone, useInstallPrompt } from '../lib/pwa.ts';
import { usePageTitle } from '../lib/usePageTitle.ts';

/** Reads the token once and drops it from the address bar, so it is not kept in the history or shared by accident. */
function takeToken(): string {
  if (typeof window === 'undefined') return '';
  const token = window.location.hash.replace(/^#/, '');
  if (token) window.history.replaceState(null, '', window.location.pathname);
  return token;
}

let taken: string | null = null;

type Step = 'start' | 'busy' | 'signed_in' | 'failed' | 'cancelled';

/**
 * `/pair#<token>` (d-01, the phone side): the code shown on the computer. The phone makes a passkey for the person, is
 * signed in with it, is offered the install (only when not installed already) and turns on notifications. Not signed in.
 */
export function Pair() {
  usePageTitle(W.setupTitle);
  const [token] = useState(() => {
    taken ??= takeToken();
    return taken;
  });
  const [step, setStep] = useState<Step>(token ? 'start' : 'failed');
  const [name, setName] = useState('');

  const start = async () => {
    setStep('busy');
    try {
      const r = await pairWithPasskey(token);
      setName(r.name);
      setStep('signed_in');
    } catch (e) {
      // An expired, used or unknown code adds nothing; a cancelled prompt leaves the code usable.
      setStep(e instanceof ApiError && (e.status === 409 || e.status === 410) ? 'failed' : 'cancelled');
    }
  };

  if (step === 'failed')
    return (
      <AuthFrame>
        <div data-testid="pair-failed">
          <EmptyState bare icon={ShieldAlert} tone="warning" title={W.codeFailed} />
        </div>
      </AuthFrame>
    );

  if (step === 'signed_in')
    return (
      <AuthFrame>
        <SignedIn name={name} />
      </AuthFrame>
    );

  return (
    <AuthFrame>
      <div className="mb-6" data-testid="pair-start">
        <h1 className="text-3xl font-semibold tracking-tight text-fg">{W.setupTitle}</h1>
        <p className="mt-1.5 text-base text-muted">{W.scanHint}</p>
      </div>
      {step === 'cancelled' && (
        <p role="alert" className="mb-4 text-sm text-danger">
          {W.passkeyCancelled}
        </p>
      )}
      <Button className="w-full" loading={step === 'busy'} onClick={() => void start()}>
        <Fingerprint size={16} aria-hidden />
        {step === 'cancelled' ? W.tryAgain : W.usePasskey}
      </Button>
    </AuthFrame>
  );
}

/** After the passkey: the install offer (only when not installed) and "Allow notifications". */
function SignedIn({ name }: { name: string }) {
  const push = usePushSubscription();
  const install = useInstallPrompt();
  const standalone = isStandalone();
  const iosTab = isIos() && !standalone;
  const [allowed, setAllowed] = useState(false);

  return (
    <div className="flex flex-col gap-4" data-testid="pair-signed-in">
      <h1 className="text-2xl font-semibold tracking-tight text-fg">{W.connected(name)}</h1>
      {install.canInstall && (
        <Button variant="secondary" onClick={() => void install.install()} data-testid="pair-install">
          <Smartphone size={16} aria-hidden />
          {W.installApp}
        </Button>
      )}
      {iosTab ? (
        <p className="text-sm text-muted" data-testid="pair-ios-install">
          {W.iosInstall}
        </p>
      ) : allowed || push.here ? (
        <ButtonLink to="/desk">{W.done}</ButtonLink>
      ) : (
        <>
          <p className="text-sm text-muted">{W.allowHint}</p>
          <Button
            loading={push.busy}
            disabled={push.serverEnabled === false}
            onClick={async () => setAllowed(await push.enable())}
          >
            <Bell size={16} aria-hidden />
            {W.allowNotifications}
          </Button>
          {push.problem && (
            <p role="alert" className="text-sm text-danger">
              {push.problem}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** Test seam: forget the token read at load. */
export const resetPairToken = () => {
  taken = null;
};
