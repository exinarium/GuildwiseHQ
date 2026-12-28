import { GITHUB_ACCESS_WORDS, type IntegrationSessionMsg, type IntegrationStatus } from '@aom/shared';
import { type RunnerUserMode, signInRoute } from '../integrations/ai-connect.ts';
import type { LoginSpawner } from '../integrations/pty.ts';
import { LoginSession, type LoginSpec } from '../integrations/session.ts';
import type { IntegrationFailure } from '../integrations/types.ts';
import { cliHint } from '../policy/local-command.ts';

/** What `connect <target> --terminal` signs in to. */
export type ConnectTarget = 'ai' | 'github';

/** The step names, as the installer prints them. */
export const CONNECT_STEP: Record<ConnectTarget, string> = {
  ai: 'Sign in to your AI',
  github: 'Connect your code',
};

/** Exit codes: 0 signed in, 2 failed or denied, 3 took too long, 4 no keyboard to approve or paste. */
export const CONNECT_EXIT = { ok: 0, failed: 2, timeout: 3, noTty: 4 } as const;

export const MAX_TRIES = 3;

/** The one AI sign-in method `connect ai --terminal` starts: the one that can work for this mode and platform. */
export const aiSignInMethod = (mode: RunnerUserMode, platform: NodeJS.Platform): string =>
  signInRoute('claude-code', mode, platform).method;

/** Whether the AI CLI runs on this very terminal: macOS with a person at it (input and output both a terminal). */
export const terminalOwnsSignIn = (
  platform: NodeJS.Platform,
  stdinTty: boolean,
  stdoutTty: boolean,
): boolean => platform === 'darwin' && stdinTty && stdoutTty;

export interface TerminalLoginDeps {
  target: ConnectTarget;
  /** Whether it is already signed in (asks nothing then). */
  status(): Promise<IntegrationStatus>;
  /** Starts one sign-in: the adapter's spec, or why it cannot start. */
  begin(): Promise<LoginSpec | IntegrationFailure>;
  spawn: LoginSpawner;
  /** Prints one line. */
  out(line: string): void;
  /** A keyboard is there to answer (false over a pipe with no terminal). */
  interactive: boolean;
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
  /** Reads a pasted value without echo. */
  secret(question: string): Promise<string>;
  limitMs?: number;
  /** The integration instance the sign-in is for (GitHub: the host `begin` signs in to); default github.com, or '' for the AI. */
  instance?: string;
  /**
   * The CLI runs on this very terminal and reads the code itself (macOS: `script` on the person's terminal): the link is
   * not printed again and nothing is read here, so two readers never fight over one terminal.
   */
  terminalOwnsInput?: boolean;
  /**
   * After a sign-in (`fresh`) or when already signed in: GitHub's questions of where the team may work. A failure is
   * one line and never changes the exit code (the sign-in itself worked).
   */
  afterSignIn?(fresh: boolean): Promise<unknown>;
}

const signedInDetail = (target: ConnectTarget, st: IntegrationStatus): string =>
  target === 'github'
    ? `signed in${st.account ? ` as ${st.account}` : ''}`
    : `${st.account ? `${st.account}, ` : ''}signed in for this computer`;

/**
 * One sign-in in the terminal for a computer with no screen: the same `LoginSession` and adapter spec the web uses, run
 * locally. It prints one plain line per step; the link and the code are shown only here, never reported anywhere. A
 * device code (GitHub) is approved in any browser; the AI shows a link and reads the code the page shows back.
 */
export async function runTerminalLogin(d: TerminalLoginDeps): Promise<number> {
  const step = CONNECT_STEP[d.target];
  const later = `${step} … waiting: sign in later with ${cliHint(`connect ${d.target} --terminal`)}`;
  try {
    const st = await d.status();
    if (st.state === 'connected') {
      d.out(`${step} … done (already signed in)`);
      await after(d, step, false);
      return CONNECT_EXIT.ok;
    }
  } catch {
    // unknown: sign in
  }
  if (!d.interactive) {
    d.out(later);
    return CONNECT_EXIT.noTty;
  }
  let last: number = CONNECT_EXIT.failed;
  for (let attempt = 1; attempt <= MAX_TRIES; attempt += 1) {
    d.out(`${step} … starting`);
    const r = await oneTry(d, step);
    if (r.code === CONNECT_EXIT.ok) {
      d.out(`${step} … done (${r.detail})`);
      await after(d, step, true);
      return CONNECT_EXIT.ok;
    }
    last = r.code;
    d.out(`${step} … failed: ${r.detail}`);
    if (attempt === MAX_TRIES || !(await d.confirm('Try again?', true))) break;
  }
  d.out(later);
  return last;
}

async function after(d: TerminalLoginDeps, step: string, fresh: boolean): Promise<void> {
  if (!d.afterSignIn) return;
  try {
    await d.afterSignIn(fresh);
  } catch (err) {
    const why = (err instanceof Error ? err.message : String(err)).split('\n')[0]?.trim().replace(/\.$/, '');
    d.out(
      `${step} … where the team may work is not saved: ${why}. Choose it in ${GITHUB_ACCESS_WORDS.settingsPlace}.`,
    );
  }
}

async function oneTry(d: TerminalLoginDeps, step: string): Promise<{ code: number; detail: string }> {
  const spec = await d.begin();
  if ('error' in spec) return { code: CONNECT_EXIT.failed, detail: spec.error };
  let shown = '';
  let asking = false;
  let waitingShown = false;
  let session: LoginSession | undefined;
  if (d.terminalOwnsInput)
    d.out(
      `${step} … Claude opens in this terminal: open the link it shows on any phone or computer, sign in, and paste the code there`,
    );
  const onMsg = (m: IntegrationSessionMsg): void => {
    if (d.terminalOwnsInput) return;
    const p = m.prompt;
    if (p?.url && !shown) {
      shown = p.url;
      if (p.userCode) d.out(`${step} … open ${p.url} on any phone or computer and enter ${p.userCode}`);
      else d.out(`${step} … open this link on any phone or computer and sign in:\n    ${p.url}`);
    }
    if (m.state === 'awaiting_user' && !waitingShown) {
      waitingShown = true;
      d.out(`${step} … waiting for your approval`);
    }
    if (m.state === 'awaiting_code' && !asking && session) {
      asking = true;
      const s = session;
      if (m.error) d.out(`${step} … failed: ${m.error}`);
      void d.secret('Paste the code the page shows:').then((v) => {
        asking = false;
        const r = s.input(v);
        if (!r.accepted) d.out(`${step} … failed: ${r.reason}`);
      });
    }
  };
  let final: IntegrationSessionMsg | undefined;
  session = new LoginSession(
    `terminal-${d.target}`,
    d.target === 'ai' ? 'claude-code' : 'github',
    d.instance ?? (d.target === 'ai' ? '' : 'github.com'),
    spec,
    d.spawn,
    (m) => {
      final = m;
      onMsg(m);
    },
    d.limitMs ? { limitMs: d.limitMs } : {},
  );
  session.start();
  await session.ended;
  const end = final;
  if (end?.state === 'connected')
    return { code: CONNECT_EXIT.ok, detail: end.status ? signedInDetail(d.target, end.status) : 'signed in' };
  if (end?.state === 'expired')
    return { code: CONNECT_EXIT.timeout, detail: end.error ?? 'it took too long' };
  return { code: CONNECT_EXIT.failed, detail: end?.error ?? 'denied' };
}
