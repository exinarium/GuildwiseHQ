import { type FirmwareGuide, firmwareGuideFor, WIN_SETUP_TEXT, type WinFacts } from '@aom/shared';
import {
  initialWinState,
  type LineState,
  resumeWinState,
  type WinAction,
  type WinAdminOutcome,
  type WinEffect,
  type WinPhase,
  type WinSetupState,
  winLines,
  winTransition,
} from './windows-setup.ts';

/** What the window draws for Windows setup (fr-04, fr-05, fr-09, fr-10 and their waiting and failed states). */
export interface WinSetupView {
  phase: WinPhase;
  lines: { computer: LineState; separation: LineState; space: LineState };
  /** Line 1 once the PC is checked: "Windows 11, 16 GB memory, 212 GB free". */
  computerDetail: string | null;
  /** fr-09: the guide for this PC's maker and model (generic when not recognised). */
  guide: FirmwareGuide | null;
  /** The server sent the guide to the person's phone (e-mail and push). */
  guideSent: boolean;
  /** Why it failed, in plain words. */
  detail: string | null;
  /** Office work only can start from here (the office runner is available and a link token is held). */
  officeReady: boolean;
}

/** Line 1's sentence: "Windows 11" from build 22000 on, otherwise the caption Windows gives. */
export function computerDetail(f: WinFacts): string {
  const name =
    f.build >= 22000
      ? 'Windows 11'
      : f.caption.replace(/^Microsoft\s+/i, '').replace(/\s+(Home|Pro|Enterprise|Education).*$/i, '');
  return WIN_SETUP_TEXT.computerOk(name || 'Windows', f.memoryGb, f.freeGb);
}

export function winView(s: WinSetupState, guideSent: boolean, officeReady: boolean): WinSetupView {
  const f = s.facts;
  return {
    phase: s.phase,
    lines: winLines(s.phase),
    computerDetail: f ? computerDetail(f) : null,
    guide:
      f && s.phase === 'virtualization-off'
        ? firmwareGuideFor({ maker: f.maker, model: f.model, modelName: f.modelName, cpuVendor: f.cpuVendor })
        : null,
    guideSent,
    detail:
      s.phase === 'older-runner' && f?.olderRunner ? WIN_SETUP_TEXT.olderRunner(f.olderRunner) : s.detail,
    officeReady: officeReady && !!f?.officeAvailable,
  };
}

/** needs_you reports (a problem screen or the restart), and 'continuing': setup goes on again, the notice goes away. */
export type WinReport = 'virtualization_off' | 'no_admin' | 'restart' | 'continuing';

/** The phases that keep the download page's notice (fr-09, fr-10, fr-05, and the check that may lead back to them). */
const NOTICE_PHASES: readonly WinPhase[] = ['virtualization-off', 'no-admin', 'restart-needed', 'checking'];

export interface WindowsFlowDeps {
  /** The hidden preflight phase's facts (its script from `server`), or null when it printed none. */
  preflight(server: string): Promise<WinFacts | null>;
  /** The one UAC prompt: `Guildwise.exe --admin fix turn-on-windows-feature install-wsl2`. */
  elevate(): Promise<WinAdminOutcome>;
  /** The hidden continue phase (its script from `server`). */
  build(server: string): Promise<{ ok: true } | { ok: false; detail: string }>;
  arm(): Promise<void>;
  disarm(): Promise<void>;
  /** Saves the state, the server (and the encrypted link) while the resume entry is armed. */
  save(state: WinSetupState, server: string): Promise<void>;
  /** Deletes the saved state and any saved link. */
  forget(): Promise<void>;
  /** Tells the server (with the link token, when there is one); true when the guide reached the phone. */
  report(kind: WinReport, facts: WinFacts | null): Promise<boolean>;
  /** A link token is held (office work only can pair with it). */
  hasLink(): boolean;
  onChange(view: WinSetupView): void;
}

/** Runs the Windows setup state machine: each transition's effects, in order, until setup waits for the person. */
export class WindowsFlow {
  private s: WinSetupState = initialWinState();
  /** The server this setup runs for: the one the person chose, or the download link's. */
  private srv = '';
  private guideSent = false;
  private running = false;
  /** The server holds a needs_you step for this setup (the download page shows its notice). */
  private noticeOpen = false;

  constructor(private readonly d: WindowsFlowDeps) {}

  state(): WinSetupState {
    return this.s;
  }

  /** The server this setup runs for (empty before start). */
  server(): string {
    return this.srv;
  }

  view(): WinSetupView {
    return winView(this.s, this.guideSent, this.d.hasLink());
  }

  /** A new setup for `server`: checks the PC first, before anything changes. */
  async start(server: string): Promise<WinPhase> {
    this.srv = server;
    this.s = initialWinState();
    this.guideSent = false;
    this.noticeOpen = false;
    return this.loop(['run-preflight']);
  }

  /** Back after sign-in: the saved state, checked again (the resume entry is already gone). */
  async resume(saved: WinSetupState, server: string): Promise<WinPhase> {
    this.srv = server;
    this.s = { ...saved, phase: 'checking', detail: null };
    this.guideSent = false;
    // the page still shows what was reported before the restart (the restart, or virtualization off)
    this.noticeOpen = true;
    return this.loop(['run-preflight'], saved);
  }

  /** One of the person's actions (Try again as administrator, check again, other way, cancel). */
  async act(a: WinAction): Promise<WinPhase> {
    if (this.running) return this.s.phase;
    return this.apply(a);
  }

  private async apply(a: WinAction): Promise<WinPhase> {
    const [next, effects] = winTransition(this.s, a);
    if (next === this.s && effects.length === 0) return this.s.phase;
    this.s = next;
    return this.loop(effects);
  }

  private async loop(effects: WinEffect[], resumed?: WinSetupState): Promise<WinPhase> {
    this.running = true;
    try {
      this.d.onChange(this.view());
      await this.clearNotice();
      const queue = [...effects];
      while (queue.length) {
        const e = queue.shift() as WinEffect;
        const action = await this.effect(e, resumed);
        if (action) {
          const [next, more] = winTransition(this.s, action);
          this.s = next;
          this.d.onChange(this.view());
          await this.clearNotice();
          queue.push(...more);
        }
      }
      await this.clearNotice();
      return this.s.phase;
    } finally {
      this.running = false;
      this.d.onChange(this.view());
    }
  }

  /** Setup left fr-05, fr-09 or fr-10 (check again passed, the resume, the build): tells the server once. */
  private async clearNotice(): Promise<void> {
    if (!this.noticeOpen || NOTICE_PHASES.includes(this.s.phase)) return;
    this.noticeOpen = false;
    await this.d.report('continuing', this.s.facts).catch(() => false);
  }

  /** Runs one effect; returns the action it leads to, if any. */
  private async effect(e: WinEffect, resumed?: WinSetupState): Promise<WinAction | null> {
    switch (e) {
      case 'run-preflight': {
        const facts = await this.d.preflight(this.srv).catch(() => null);
        if (!facts) {
          this.s = { ...this.s, phase: 'failed', detail: WIN_SETUP_TEXT.featureNotFinished };
          await this.d.disarm().catch(() => {});
          await this.d.forget().catch(() => {});
          return null;
        }
        // after the restart: a restart that did not happen is not counted as spent (first reading only)
        if (resumed && this.s.facts === resumed.facts) this.s = resumeWinState(this.s, facts.bootTime);
        return { type: 'facts', facts };
      }
      case 'elevate':
        return { type: 'elevated', outcome: await this.d.elevate().catch(() => 'failed' as const) };
      case 'arm-resume':
        await this.d.arm().catch(() => {});
        await this.d.save(this.s, this.srv).catch(() => {});
        return null;
      case 'disarm-resume':
        await this.d.disarm().catch(() => {});
        await this.d.forget().catch(() => {});
        return null;
      case 'run-continue': {
        const r = await this.d.build(this.srv).catch(() => ({ ok: false as const, detail: '' }));
        return r.ok
          ? { type: 'built' }
          : { type: 'build-failed', detail: r.detail || WIN_SETUP_TEXT.featureNotFinished };
      }
      case 'report-virtualization-off':
        this.noticeOpen = true;
        this.guideSent = await this.d.report('virtualization_off', this.s.facts).catch(() => false);
        return null;
      case 'report-no-admin':
        this.noticeOpen = true;
        await this.d.report('no_admin', this.s.facts).catch(() => false);
        return null;
      case 'report-restart':
        this.noticeOpen = true;
        await this.d.report('restart', this.s.facts).catch(() => false);
        return null;
      case 'link':
        return null;
    }
  }
}
