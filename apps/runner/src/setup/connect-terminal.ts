import { GITHUB_ACCESS_WORDS, type IntegrationSessionMsg, type IntegrationStatus } from '@aom/shared';
import { type RunnerUserMode, signInRoute } from '../integrations/ai-connect.ts';
import type { LoginSpawner } from '../integrations/pty.ts';
import { LoginSession, type LoginSpec } from '../integrations/session.ts';
import type { IntegrationFailure } from '../integrations/types.ts';
import { cliHint } from '../policy/local-command.ts';
import type { SkipWatch } from './skip-key.ts';

/** What `connect <target> --terminal` signs in to. */
export type ConnectTarget = 'ai' | 'github';

/** The step names, as the installer prints them. */
export const CONNECT_STEP: Record<ConnectTarget, string> = {
  ai: 'Sign in to your AI',
  github: 'Connect your code',
};

/**
 * Exit codes: 0 signed in, 2 failed or denied, 3 the approval took too long, 4 no keyboard to approve or paste, 5 skipped
 * with S, 6 no sign-in code or link came (GitHub did not answer).
 */
export const CONNECT_EXIT = { ok: 0, failed: 2, timeout: 3, noTty: 4, skipped: 5, noAnswer: 6 } as const;

/** How long the step waits for the sign-in link or device code. */
export const CODE_LIMIT_MS: Record<ConnectTarget, number> = { github: 30_000, ai: 60_000 };
/** How long the step waits for the approval (or the pasted code) once the link is shown. */
export const APPROVAL_LIMIT_MS: Record<ConnectTarget, number> = { github: 5 * 60_000, ai: 10 * 60_000 };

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
  /** Reads a pasted value without echo; the signal closes the prompt (time limit or skip), which then answers ''. */
  secret(question: string, signal?: AbortSignal): Promise<string>;
  /** How long to wait for the link or code (default CODE_LIMIT_MS[target]). */
  codeLimitMs?: number;
  /** How long to wait for the approval once the link is shown (default APPROVAL_LIMIT_MS[target]). */
  limitMs?: number;
  /** Starts watching for S; absent (no keyboard, tests): never pressed. */
  watchSkip?: () => SkipWatch;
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

/** 30000 -> "30 seconds"; 60000 -> "1 minute"; 300000 -> "5 minutes". */
export function humanLimit(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s >= 60 && s % 60 === 0) return s === 60 ? '1 minute' : `${s / 60} minutes`;
  return s === 1 ? '1 second' : `${s} seconds`;
}

/** What to do later, after a skip or a time limit. */
const laterHint = (target: ConnectTarget): string =>
  target === 'github'
    ? `Connect it later: ${cliHint('connect github --terminal')}, or in the app under Settings > Code hosting.`
    : `Sign in later: ${cliHint('connect ai --terminal')}, or on the Computers page.`;

/** The words after "Press S to skip and …". */
const SKIP_HINT: Record<ConnectTarget, string> = {
  github: 'connect your code later',
  ai: 'sign in later',
};

type Outcome = { code: number; detail: string };

/**
 * One sign-in in the terminal for a computer with no screen: the same `LoginSession` and adapter spec the web uses, run
 * locally. It prints one plain line per step; the link and the code are shown only here, never reported anywhere. A
 * device code (GitHub) is approved in any browser; the AI shows a link and reads the code the page shows back. Every
 * wait says what it waits for, its time limit and that S skips it; a skip or a time limit ends the step at once (no
 * "Try again?"), only a failed or denied sign-in offers another try.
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
    if (
      r.code === CONNECT_EXIT.skipped ||
      r.code === CONNECT_EXIT.timeout ||
      r.code === CONNECT_EXIT.noAnswer
    ) {
      d.out(`${step} … ${r.detail}. ${laterHint(d.target)}`);
      return r.code;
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

async function oneTry(d: TerminalLoginDeps, step: string): Promise<Outcome> {
  const spec = await d.begin();
  if ('error' in spec) return { code: CONNECT_EXIT.failed, detail: spec.error };
  const codeLimit = d.codeLimitMs ?? CODE_LIMIT_MS[d.target];
  const approvalLimit = d.limitMs ?? APPROVAL_LIMIT_MS[d.target];
  const hint = SKIP_HINT[d.target];
  let shown = '';
  let asking = false;
  let waitingShown = false;
  let ended = false;
  let outcome: Outcome | undefined;
  let session: LoginSession | undefined;
  let codeTimer: ReturnType<typeof setTimeout> | undefined;
  let approvalTimer: ReturnType<typeof setTimeout> | undefined;
  let watch: SkipWatch | undefined;
  let paste: AbortController | undefined;

  const stopWatch = (): void => {
    watch?.stop();
    watch = undefined;
  };
  const endWith = (o: Outcome): void => {
    if (ended || outcome) return;
    outcome = o;
    paste?.abort();
    stopWatch();
    session?.cancel();
  };
  const startWatch = (): void => {
    if (!d.watchSkip || watch || ended) return;
    const w = d.watchSkip();
    watch = w;
    void w.pressed.then(() => {
      if (watch === w) endWith({ code: CONNECT_EXIT.skipped, detail: 'skipped (you pressed S)' });
    });
  };

  if (d.terminalOwnsInput) {
    // Claude reads this terminal itself: no S key (a key watch would take its keys); one stated limit for the whole step
    const whole = codeLimit + approvalLimit;
    d.out(
      `${step} … Claude opens in this terminal: open the link it shows on any phone or computer, sign in, and paste the code there`,
    );
    d.out(
      `Waiting for you to sign in to Claude (at most ${humanLimit(whole)}). S cannot skip while Claude reads this terminal; after that the install goes on and you can ${hint}.`,
    );
    approvalTimer = setTimeout(
      () =>
        endWith({
          code: CONNECT_EXIT.timeout,
          detail: `not signed in within ${humanLimit(whole)}; skipped`,
        }),
      whole,
    );
  } else {
    d.out(
      d.target === 'github'
        ? `Waiting for GitHub to give a sign-in code (at most ${humanLimit(codeLimit)}). Press S to skip and ${hint}.`
        : `Waiting for the sign-in link (at most ${humanLimit(codeLimit)}). Press S to skip and ${hint}.`,
    );
    codeTimer = setTimeout(
      () =>
        endWith({
          code: CONNECT_EXIT.noAnswer,
          detail:
            d.target === 'github'
              ? `GitHub did not answer within ${humanLimit(codeLimit)}`
              : `the sign-in did not start within ${humanLimit(codeLimit)}`,
        }),
      codeLimit,
    );
    startWatch();
  }

  const onMsg = (m: IntegrationSessionMsg): void => {
    if (outcome || d.terminalOwnsInput) return;
    const p = m.prompt;
    if (p?.url && !shown) {
      shown = p.url;
      clearTimeout(codeTimer);
      if (p.userCode) d.out(`${step} … open ${p.url} on any phone or computer and enter ${p.userCode}`);
      else d.out(`${step} … open this link on any phone or computer and sign in:\n    ${p.url}`);
      approvalTimer = setTimeout(
        () =>
          endWith({
            code: CONNECT_EXIT.timeout,
            detail: `no approval within ${humanLimit(approvalLimit)}; skipped`,
          }),
        approvalLimit,
      );
    }
    if (m.state === 'awaiting_user' && !waitingShown) {
      waitingShown = true;
      d.out(
        `Waiting for your approval in the browser (at most ${humanLimit(approvalLimit)}). Press S to skip and ${hint}.`,
      );
    }
    if (m.state === 'awaiting_code' && !asking && session) {
      asking = true;
      const s = session;
      if (m.error) d.out(`${step} … failed: ${m.error}`);
      // the prompt reads a line: the key watch gives the terminal back while it asks
      stopWatch();
      const ac = new AbortController();
      paste = ac;
      void d
        .secret(
          `Paste the code the page shows, or type s and press Enter to skip (at most ${humanLimit(approvalLimit)}):`,
          ac.signal,
        )
        .then((v) => {
          asking = false;
          if (ac.signal.aborted || ended || outcome) return;
          if (v.trim().toLowerCase() === 's') {
            endWith({ code: CONNECT_EXIT.skipped, detail: 'skipped (you typed s)' });
            return;
          }
          const r = s.input(v);
          if (!r.accepted) d.out(`${step} … failed: ${r.reason}`);
          startWatch();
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
    // only an outer bound: the two timers above end the step first
    { limitMs: codeLimit + approvalLimit + 10_000 },
  );
  try {
    session.start();
    await session.ended;
  } finally {
    ended = true;
    clearTimeout(codeTimer);
    clearTimeout(approvalTimer);
    paste?.abort();
    stopWatch();
  }
  if (outcome) return outcome;
  const end = final as IntegrationSessionMsg | undefined;
  if (end?.state === 'connected')
    return { code: CONNECT_EXIT.ok, detail: end.status ? signedInDetail(d.target, end.status) : 'signed in' };
  if (end?.state === 'expired')
    return { code: CONNECT_EXIT.timeout, detail: `${end.error ?? 'it took too long'}; skipped` };
  return { code: CONNECT_EXIT.failed, detail: end?.error ?? 'denied' };
}
