import { type Command, type OsKind, WSL_DISTRO } from './elevate.ts';
import { type SetupView, STATE_LABELS, type StepLine } from './setup-steps.ts';
import { passkeyWords } from './words.ts';

/** What the passkey row shows: empty (none yet), waiting, failed or done. */
export type PasskeyView =
  | { state: 'empty' }
  | { state: 'waiting'; opened: boolean }
  | { state: 'failed'; reason: string }
  | { state: 'done'; name: string };

export const PASSKEY_EMPTY: PasskeyView = { state: 'empty' };

/** One JSON line of `approvals passkey add --json`. */
export type PasskeyEvent =
  | { state: 'waiting'; url: string }
  | { state: 'opened' }
  | { state: 'done'; name: string }
  | { state: 'failed'; reason: string };

/** The page of this computer's own runner: the only address the app opens for the passkey. */
export const PASSKEY_URL = /^http:\/\/localhost:\d{2,5}\/#passkey-new=[A-Za-z0-9_-]{8,200}$/;

export function parsePasskeyLine(line: string): PasskeyEvent | null {
  try {
    const r = JSON.parse(line) as Record<string, unknown>;
    if (r.state === 'waiting' && typeof r.url === 'string') return { state: 'waiting', url: r.url };
    if (r.state === 'opened') return { state: 'opened' };
    if (r.state === 'done') return { state: 'done', name: typeof r.name === 'string' ? r.name : '' };
    if (r.state === 'failed')
      return { state: 'failed', reason: typeof r.reason === 'string' ? r.reason : 'refused' };
  } catch {
    // a line still being written, or not ours
  }
  return null;
}

/** The runner's own account (common.sh DEDICATED_USER); the desktop app always installs the runner under it. */
export const RUNNER_USER = 'guildwise-runner';

function runnerBin(os: OsKind): string {
  return `${os === 'darwin' ? '/Users' : '/home'}/${RUNNER_USER}/.local/bin/guildwise-runner`;
}

/**
 * The runner's own command, run as the runner's account: its policy folder and its command live there, not in the
 * person's profile. Windows: inside the runner's WSL distribution as that user (no prompt). Linux: `pkexec --user`
 * asks the system password once. macOS: `sudo -u` as the runner account.
 */
export function passkeyCommand(os: OsKind, computer: string): Command {
  const args = ['approvals', 'passkey', 'add', '--json', '--name', computer.slice(0, 80)];
  const bin = runnerBin(os);
  if (os === 'win32')
    return { file: 'wsl.exe', args: ['-d', WSL_DISTRO, '-u', RUNNER_USER, '--', bin, ...args] };
  if (os === 'darwin') return { file: '/usr/bin/sudo', args: ['-u', RUNNER_USER, '-H', bin, ...args] };
  return { file: 'pkexec', args: ['--user', RUNNER_USER, bin, ...args] };
}

/** The view after one more event of a run. */
export function passkeyAfter(view: PasskeyView, e: PasskeyEvent): PasskeyView {
  switch (e.state) {
    case 'waiting':
      return { state: 'waiting', opened: false };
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
