import { type SetupView, STATE_LABELS, type StepLine } from './setup-steps.ts';
import { passkeyWords } from './words.ts';

/** What the passkey row shows: empty (none yet), waiting, failed or done. */
export type PasskeyView =
  | { state: 'empty' }
  | { state: 'waiting'; opened: boolean }
  | { state: 'failed'; reason: string }
  | { state: 'done'; name: string };

export const PASSKEY_EMPTY: PasskeyView = { state: 'empty' };

/** One state of a registration, as the runner's app API reports it (`GET /app/v1/passkey/<id>`). */
export type PasskeyEvent =
  | { state: 'waiting'; url?: string }
  | { state: 'opened' }
  | { state: 'done'; name: string }
  | { state: 'failed'; reason: string };

/** The page of this computer's own runner: the only address the app opens for the passkey. */
export const PASSKEY_URL = /^http:\/\/localhost:\d{2,5}\/#passkey-new=[A-Za-z0-9_-]{8,200}$/;

/** How often the app asks the runner while the browser prompt is open, and when it stops asking (runner TTL + 1 min). */
export const PASSKEY_POLL_MS = 1000;
export const PASSKEY_GIVE_UP_MS = 11 * 60_000;

/** The view after one more event of a run. */
export function passkeyAfter(view: PasskeyView, e: PasskeyEvent): PasskeyView {
  switch (e.state) {
    case 'waiting':
      return view.state === 'waiting' ? view : { state: 'waiting', opened: false };
    case 'opened':
      return { state: 'waiting', opened: true };
    case 'done':
      return { state: 'done', name: e.name };
    case 'failed':
      return view.state === 'done' ? view : { state: 'failed', reason: e.reason };
  }
}

/**
 * The passkey step of the setup view, as the app's own run moves it. A step the runner already reports ok stays ok;
 * otherwise the line shows empty (with its button), waiting, failed (with Try again) or done.
 */
export function withPasskey(view: SetupView, passkey: PasskeyView): SetupView {
  let changed = false;
  const steps = view.steps.map((s): StepLine => {
    if (s.step !== 'passkey' || s.state === 'not_checked' || (s.state === 'ok' && passkey.state !== 'done'))
      return s;
    const { button: _b, callout: _c, ...rest } = s;
    const to = (state: StepLine['state'], detail: string, extra: Partial<StepLine> = {}): StepLine => {
      changed = true;
      return { ...rest, state, stateLabel: STATE_LABELS[state], detail, ...extra };
    };
    switch (passkey.state) {
      case 'waiting':
        return to('running', passkey.opened ? passkeyWords.opened : passkeyWords.waiting);
      case 'done':
        return to('ok', passkey.name ? passkeyWords.done(passkey.name) : passkeyWords.doneNoName);
      case 'failed':
        return to('failed', s.sentence ?? '', {
          button: 'try-again',
          callout: { title: passkeyWords.failed(passkey.reason) },
        });
      default:
        return to('needs_you', s.sentence ?? s.detail, { button: 'create-passkey' });
    }
  });
  if (!changed) return view;
  const connected = steps.every((s) => s.state === 'ok' || (s.step === 'safety' && s.state === 'waiting'));
  return { ...view, steps, connected: view.connected || connected };
}
