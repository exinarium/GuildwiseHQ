import type {
  AppChecks,
  AppStatus,
  FixResult,
  LinkPairRequest,
  PairRequest,
  PairResult,
  PasskeyRegistration,
  PasskeyStart,
  SafetyPreset,
} from '@aom/shared';
import { INVOLVEMENT_WORDS, OFFICE_TEXT } from '@aom/shared';
import type { Command, Elevated, OsKind } from './elevate.ts';
import { planFixes, runPlan } from './fix-plan.ts';
import { installView, type ProgressRecord, parseProgress } from './installer.ts';
import {
  type AppInvolvement,
  ceoNameOf,
  INVOLVEMENT_UNKNOWN,
  type InvolvementStepView,
  involvementFailure,
  involvementViewOf,
  laterOfferShown,
  withInvolvement,
} from './involvement-step.ts';
import { hostOf, type LinkView, linkFailure, type PendingLink } from './link-pairing.ts';
import { codeRoute, normalizePairInput, type PairOutcome } from './pairing.ts';
import {
  PASSKEY_EMPTY,
  PASSKEY_GIVE_UP_MS,
  PASSKEY_POLL_MS,
  PASSKEY_URL,
  type PasskeyView,
  passkeyAfter,
  withPasskey,
} from './passkey-setup.ts';
import {
  type AppSafety,
  chooseFailure,
  SAFETY_UNKNOWN,
  type SafetyStepView,
  safetyViewOf,
  withSafety,
} from './safety-step.ts';
import {
  type CaInfo,
  type CaRefusal,
  httpsOrigin,
  isExpired,
  readCaFile,
  type SavedCa,
  type TlsFailure,
} from './server-ca.ts';
import { ServerCaError } from './server-fetch.ts';
import type { ServiceState } from './service.ts';
import { type FixMemory, type FixWeb, type SetupView, setupView } from './setup-steps.ts';
import type { WindowsAdminFix } from './windows-admin.ts';
import type { WinSetupView } from './windows-flow.ts';
import type { WinAction, WinAdminOutcome, WinPhase, WinSetupState } from './windows-setup.ts';
import { WORDS } from './words.ts';

export type Phase = 'not-installed' | 'installing' | 'loading' | 'ready';

export interface ControllerState {
  phase: Phase;
  service: ServiceState;
  checks: AppChecks | null;
  status: AppStatus | null;
  memory: FixMemory;
  view: SetupView;
  /** A failed install, service action or pairing: the callout over the list. */
  banner: { title: string; body?: string; retry: 'install' | 'service' | 'pair' } | null;
  busy: boolean;
  /** What the installer reported so far, while it runs (null otherwise): the six lines move by it. */
  install: ProgressRecord[] | null;
  /** A download link the app was opened with: its host and state only (the token never leaves the main process). */
  link: LinkView | null;
  /** The approval passkey row: empty, waiting, failed or done. */
  passkey: PasskeyView;
  /** A6: the safety line: unknown (older runner), waiting for pairing, choose, saving, failed or done. */
  safety: SafetyStepView;
  /** The involvement question: an app-only line after the safety choice (unknown on an older runner or server). */
  involvement: InvolvementStepView;
  /** GW2-07 8.1: the accepted "Start without asking" came too late, so DevOps on this computer still asks first. */
  devopsTooLate: boolean;
  /** Windows setup in the app (fr-04, fr-05, fr-09, fr-10): null on Linux and macOS and when it is not running. */
  windows: WinSetupView | null;
  /** Office work only is installing from the Windows problem screens (the waiting line instead of the prompt note). */
  office?: boolean;
  /** A server whose certificate this computer does not trust: what to say and the choice to make (never a way to skip). */
  serverCa: ServerCaView | null;
  /** The certificate authorities saved per server (list fields only, never the certificate itself). */
  savedCas: SavedCaView[];
}

export type ServerCaView =
  | { state: 'untrusted' | 'expired' | 'changed'; server: string; host: string; expiredOn?: string }
  | {
      state: 'confirm';
      server: string;
      host: string;
      subject: string;
      validTo: string;
      fingerprint256: string;
    }
  | { state: 'checking'; server: string; host: string }
  | {
      state: 'refused';
      server: string;
      host: string;
      reason: CaRefusal | 'no-match' | 'hostname' | 'unreachable';
      date?: string;
    };

export type SavedCaView = Pick<SavedCa, 'origin' | 'subject' | 'validTo' | 'fingerprint256'>;

/** The certificate authority choice, done in the main process (the file dialog, the handshake and the store). */
export interface ServerCaDriver {
  /** The file dialog: null when cancelled, 'too-large' for a file over the limit (never read), else its bytes. */
  pick(): Promise<{ bytes: Uint8Array } | 'too-large' | null>;
  /** One handshake with the origin, with this authority or (none given) the saved one or the computer's own trust. */
  probe(origin: string, pem?: string): Promise<'ok' | TlsFailure | 'unreachable'>;
  list(): SavedCa[];
  save(origin: string, ca: CaInfo): SavedCa;
  remove(origin: string): void;
}

const day = (iso: string): string => iso.slice(0, 10);
const viewOfSaved = (c: SavedCa): SavedCaView => ({
  origin: c.origin,
  subject: c.subject,
  validTo: c.validTo,
  fingerprint256: c.fingerprint256,
});

/** Runs Windows setup (core/windows-flow.ts); its views come back through Controller.showWindows. */
export interface WindowsSetupDriver {
  start(server: string): Promise<WinPhase>;
  resume(saved: WinSetupState, server: string): Promise<WinPhase>;
  act(a: WinAction): Promise<WinPhase>;
}

export interface ControllerDeps {
  os: OsKind;
  adminTool: string;
  elevate(cmd: Command, prompt: string): Promise<Elevated>;
  readService(): Promise<ServiceState>;
  /** The app API client, or null while there is no app link (not installed or not linked yet). */
  api(): {
    status(): Promise<AppStatus>;
    checks(): Promise<AppChecks>;
    fix(ids: string[]): Promise<FixResult[]>;
    pair(r: PairRequest | LinkPairRequest): Promise<PairResult>;
    /** The runner, as its own account, starts the approval passkey registration (older runners: absent or 404). */
    passkeyStart?(name?: string): Promise<PasskeyStart>;
    passkeyState?(id: string): Promise<PasskeyRegistration>;
    /** A6: the safety choice (older runners: absent or 404). */
    safety?(): Promise<AppSafety>;
    safetyChoose?(
      preset: SafetyPreset,
    ): Promise<{ ok: true } | { ok: false; reason?: string; detail?: string }>;
    /** The involvement question (older runners: absent or 404). */
    involvement?(): Promise<AppInvolvement>;
    involvementChoose?(answer: {
      orgId: string;
      level: string;
      kinds?: Record<string, string>;
      goWithRecommendations?: boolean;
      devopsRequests?: 'auto' | 'ask';
    }): Promise<
      { ok: true; devopsOffer?: 'auto' | 'ask' | 'closed' } | { ok: false; reason?: string; detail?: string }
    >;
    /** A later computer's row-2 answer (older runners: absent or 404); it stays on this computer. */
    devopsOfferChoose?(
      devopsRequests: 'auto' | 'ask',
    ): Promise<
      { ok: true; devopsOffer: 'auto' | 'ask' | 'closed' } | { ok: false; reason?: string; detail?: string }
    >;
  } | null;
  /**
   * Fetches the app-mode installer and returns the elevated command that runs it, with the name of the progress file it
   * writes (empty when the installer writes none, as on Windows).
   */
  prepareInstall(o: {
    server: string;
    pairingCode?: string;
  }): Promise<{ command: Command; progress: string }>;
  /** The progress file's text so far ('' while it does not exist). */
  readProgress(name: string): Promise<string>;
  /** After a successful install (the login item). */
  onInstalled?(): void | Promise<void>;
  /** How often the progress file is read while the installer runs (default 1 s). */
  progressEveryMs?: number;
  /**
   * Makes the app link when an installed runner has none the app can read (Windows: `guildwise-admin app-link --stdout`
   * inside the runner's WSL distribution, no prompt). True when a link was written.
   */
  link?(): Promise<boolean>;
  /** Waits between two looks at a passkey registration (default: a real timer; tests make it instant). */
  sleep?(ms: number): Promise<void>;
  /** Opens a link in the default browser (never a window of the app). */
  openUrl?(url: string): void | Promise<void>;
  now?(): number;
  /** Servers a download link may name without asking first (the build's default and trusted list). */
  trusted?: readonly string[];
  /** Windows: the setup flow that replaces the one elevated installer run (one prompt, one restart, resume). */
  windowsSetup?: WindowsSetupDriver;
  /** Windows: the one UAC prompt for the Windows fix ids (`Guildwise.exe --admin fix …`). */
  windowsAdmin?(ids: WindowsAdminFix[]): Promise<WinAdminOutcome>;
  /** A server with its own certificate authority: absent in tests and builds that do not offer it. */
  serverCa?: ServerCaDriver;
}

/** Windows setup phases after which the app goes back to "Set up". */
const WIN_GONE: ReadonlySet<WinPhase> = new Set(['cancelled', 'other-way']);
/** Windows setup phases that end it with a failed line and Try again. */
const WIN_FAILED: ReadonlySet<WinPhase> = new Set(['failed', 'older-runner']);

/** A link attempt restarts the runner: at most one a minute. */
export const LINK_RETRY_MS = 60_000;

const EMPTY: FixMemory = { results: {}, refused: [], inFlight: [] };

/** The runner refused the app's token (the API client's error carries the HTTP status). */
/** The first organization that names its server and this computer's id there (older runners name neither). */
function fixWebOf(status: AppStatus | null): FixWeb | undefined {
  const org = status?.organizations.find((o) => o.server && o.computerId);
  return org?.server && org.computerId ? { server: org.server, computerId: org.computerId } : undefined;
}

const isUnauthorized = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as { status?: unknown }).status === 401;

/** The app's state machine: not-installed → installing → loading → ready; Fix / Fix all / re-check loops. */
export class Controller {
  private state: ControllerState;
  private readonly listeners = new Set<(s: ControllerState) => void>();
  private lastLinkAt: number | null = null;
  /** The download link's server and token, kept here only (never in the state the window gets). */
  private pending: PendingLink | null = null;
  private linkPairing = false;
  /** The install a certificate question interrupted, and the authority chosen and waiting for a yes (never in the state). */
  private caRetry: { server: string; code: string | undefined; origin: string } | null = null;
  private caChosen: CaInfo | null = null;

  constructor(private readonly d: ControllerDeps) {
    this.state = {
      phase: 'loading',
      service: { state: 'not-installed' },
      checks: null,
      status: null,
      memory: EMPTY,
      view: setupView(null, {}, d.os),
      banner: null,
      busy: false,
      install: null,
      link: null,
      passkey: PASSKEY_EMPTY,
      safety: SAFETY_UNKNOWN,
      involvement: INVOLVEMENT_UNKNOWN,
      devopsTooLate: false,
      windows: null,
      serverCa: null,
      savedCas: (d.serverCa?.list() ?? []).map(viewOfSaved),
    };
  }

  get(): ControllerState {
    return this.state;
  }

  subscribe(fn: (s: ControllerState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<ControllerState>): void {
    const next = { ...this.state, ...patch };
    next.view = setupView(
      next.checks?.report ?? null,
      next.checks?.fixes ?? {},
      this.d.os,
      next.memory,
      next.status?.organizations[0]?.name,
      fixWebOf(next.status),
    );
    if (next.install) next.view = installView(next.view, next.install);
    else
      next.view = withInvolvement(
        withSafety(withPasskey(next.view, next.passkey), next.safety),
        next.involvement,
      );
    this.state = next;
    for (const fn of this.listeners) fn(next);
  }

  /** Reads the service state and, when the runner answers, its status and checks. */
  async refresh(): Promise<void> {
    // while the installer runs, the service comes and goes: the install sets the phase when it ends
    if (this.state.phase === 'installing') return;
    const service = await this.d.readService();
    if (service.state === 'not-installed') return this.set({ service, phase: 'not-installed' });
    let api = this.d.api();
    if (!api && (await this.tryLink())) api = this.d.api();
    if (!api || service.state !== 'running') return this.set({ service, phase: 'ready' });
    try {
      const [status, checks] = await Promise.all([api.status(), api.checks()]);
      this.set({
        service,
        status,
        checks,
        phase: 'ready',
        ...(await this.readSafety(api)),
        ...(await this.readInvolvement(api)),
      });
      return await this.pairByLink();
    } catch (e) {
      // a stale link (the runner's own link was replaced, for example by a reinstall): make a new one and read again
      const fresh = isUnauthorized(e) && (await this.tryLink()) ? this.d.api() : null;
      if (fresh) {
        try {
          const [status, checks] = await Promise.all([fresh.status(), fresh.checks()]);
          return this.set({ service, status, checks, phase: 'ready' });
        } catch {
          // still not readable: shown as not loaded
        }
      }
      this.set({ service, phase: 'ready' });
    }
  }

  /** A6: what the runner says about the safety choice. A save in flight keeps its line; an older runner stays unknown. */
  private async readSafety(
    api: NonNullable<ReturnType<ControllerDeps['api']>>,
  ): Promise<Partial<ControllerState>> {
    if (!api.safety || this.state.safety.state === 'saving') return {};
    try {
      const s = await api.safety();
      // a failed save stays on screen with its reason while the choice is still open
      if (this.state.safety.state === 'failed' && s.choiceOpen) return {};
      return { safety: safetyViewOf(s) };
    } catch {
      return { safety: SAFETY_UNKNOWN };
    }
  }

  /**
   * What the runner says about the involvement question; an older runner stays unknown. A save in flight stays
   * `saving` only while the runner also says so: a stored level shows as set, and a question asked again means the
   * server did not take the answer.
   */
  private async readInvolvement(
    api: NonNullable<ReturnType<ControllerDeps['api']>>,
  ): Promise<Partial<ControllerState>> {
    if (!api.involvement) return {};
    try {
      const s = await api.involvement();
      const cur = this.state.involvement;
      if (cur.state === 'saving' && s.state === 'ask' && s.orgId === cur.orgId)
        return { involvement: { ...cur, state: 'failed', detail: '' } };
      // a failed save stays on screen with its reason while the question is still open
      if (cur.state === 'failed' && s.state === 'ask') return {};
      const next = involvementViewOf(s, cur.state === 'dismissed' ? cur.orgId : null);
      // a later computer's failed row-2 answer keeps its reason while the offer is still open
      if (cur.state === 'set' && cur.detail && laterOfferShown(next))
        return { involvement: { ...next, detail: cur.detail } as InvolvementStepView };
      return { involvement: next };
    } catch {
      return { involvement: INVOLVEMENT_UNKNOWN };
    }
  }

  /** The first involvement answer: sent as clicked. "Not now" never reaches here and stores nothing. */
  async chooseInvolvement(answer: {
    level: string;
    kinds?: Record<string, string>;
    goWithRecommendations?: boolean;
    devopsRequests?: 'auto' | 'ask';
  }): Promise<void> {
    const api = this.d.api();
    const cur = this.state.involvement;
    if (!api?.involvementChoose || (cur.state !== 'choose' && cur.state !== 'failed')) return;
    const { orgId, orgName, level } = cur;
    // the organization's CEO name stays on screen while the answer is saving and after a failure
    const named = cur.ceoName ? { ceoName: cur.ceoName } : {};
    this.set({ involvement: { state: 'saving', orgId, orgName, level, ...named } });
    const r = await api.involvementChoose({ ...answer, orgId }).catch(() => ({ ok: false as const }));
    if (!r.ok) {
      const detail = involvementFailure(
        'reason' in r ? r.reason : undefined,
        'detail' in r ? r.detail : undefined,
        ceoNameOf(cur),
      );
      return this.set({ involvement: { state: 'failed', orgId, orgName, level, detail, ...named } });
    }
    // an accept that came too late (passkey made, 7 days passed): the answer is saved, row 2 stays "Ask me first"
    this.set({ devopsTooLate: answer.devopsRequests === 'auto' && r.devopsOffer === 'closed' });
    void this.refresh();
  }

  /**
   * A later computer's answer to "Start without asking" (GWP-569): only while the offer is shown under the set line.
   * Only the row-2 value is sent, and the runner writes it on this computer alone.
   */
  async answerDevopsOffer(devopsRequests: 'auto' | 'ask'): Promise<void> {
    const api = this.d.api();
    const cur = this.state.involvement;
    if (!api?.devopsOfferChoose || cur.state !== 'set' || !laterOfferShown(cur)) return;
    const r = await api.devopsOfferChoose(devopsRequests).catch(() => ({ ok: false as const }));
    if (!r.ok) {
      const detail =
        involvementFailure(
          'reason' in r ? r.reason : undefined,
          'detail' in r ? r.detail : undefined,
          ceoNameOf(cur),
        ) || INVOLVEMENT_WORDS.failed;
      return this.set({ involvement: { ...cur, detail } });
    }
    // an accept that came too late (passkey made, 7 days passed): row 2 stays "Ask me first"
    this.set({ devopsTooLate: devopsRequests === 'auto' && r.devopsOffer === 'closed' });
    void this.refresh();
  }

  /** "Not now": hides the question in this window and sends nothing; the organization stays on Check-ins. */
  dismissInvolvement(): void {
    const cur = this.state.involvement;
    if (cur.state === 'choose' || cur.state === 'failed')
      this.set({ involvement: { state: 'dismissed', orgId: cur.orgId } });
  }

  /** A6: the one click. Only the preset the person clicked is sent; there is no default. */
  async chooseSafety(preset: SafetyPreset): Promise<void> {
    const api = this.d.api();
    const cur = this.state.safety;
    if (!api?.safetyChoose || (cur.state !== 'choose' && cur.state !== 'failed')) return;
    const safety = cur.safety;
    this.set({ safety: { state: 'saving', safety } });
    const r = await api.safetyChoose(preset).catch(() => ({ ok: false as const }));
    if (!r.ok) {
      const detail = chooseFailure(
        'reason' in r ? r.reason : undefined,
        'detail' in r ? r.detail : undefined,
      );
      return this.set({ safety: { state: 'failed', safety, detail } });
    }
    this.set({
      safety: { state: 'done', preset, ...(safety.maintenance ? { maintenance: safety.maintenance } : {}) },
    });
    void this.refresh();
  }

  /**
   * The app was opened with a download link. A runner that is already paired ignores it; a server outside the trusted
   * list is asked about first; otherwise the link waits until the runner answers (now, after Set up, or after Start).
   */
  async acceptLink(link: PendingLink): Promise<void> {
    const host = hostOf(link.server);
    if (this.state.status?.paired) {
      this.pending = null;
      return this.set({ link: { host, server: link.server, state: 'already' } });
    }
    this.pending = link;
    const trusted = (this.d.trusted ?? []).includes(link.server);
    this.set({ link: { host, server: link.server, state: trusted ? 'waiting' : 'confirm' } });
    if (trusted) await this.refresh();
  }

  /** The person's answer to "Connect this computer to {host}?". */
  async linkDecision(decision: 'connect' | 'cancel'): Promise<void> {
    if (this.state.link?.state !== 'confirm') return;
    if (decision === 'cancel') {
      this.pending = null;
      return this.set({ link: null });
    }
    this.set({ link: { ...this.state.link, state: 'waiting' } });
    await this.refresh();
  }

  /**
   * Back after the restart: the link saved (encrypted) before it, without asking "Connect to …?" again; the person
   * answered that before the restart.
   */
  restoreLink(link: PendingLink): void {
    this.pending = link;
    this.set({ link: { host: hostOf(link.server), server: link.server, state: 'waiting' } });
  }

  /** The waiting link (main process only: Windows setup reports with it and office work pairs with it). */
  pendingLink(): PendingLink | null {
    return this.pending;
  }

  /** The Windows setup flow's view changed. */
  showWindows(view: WinSetupView | null): void {
    this.set({ windows: view });
  }

  /** An action on the Windows setup screens (Try again as administrator, check again, other way, cancel). */
  async windowsAction(a: WinAction): Promise<void> {
    const driver = this.d.windowsSetup;
    if (!driver || !this.state.windows) return;
    await this.runWindows(() => driver.act(a));
  }

  /** Setup reopened after sign-in (`--resume-setup`): carries on where it stopped, for the same server. */
  async resumeWindows(saved: WinSetupState, link: PendingLink | null, server: string): Promise<void> {
    const driver = this.d.windowsSetup;
    if (!driver) return;
    if (link) this.restoreLink(link);
    await this.runWindows(() => driver.resume(saved, server));
  }

  /**
   * Office work only from the Windows problem screens: the waiting screen while the office runner installs and pairs,
   * then the computer's checks, or a banner that says why it did not (Set up again stays).
   */
  async runOffice(go: () => Promise<{ ok: true } | { ok: false; detail: string }>): Promise<void> {
    if (this.state.phase === 'installing') return;
    this.set({ phase: 'installing', busy: true, banner: null, install: null, windows: null, office: true });
    let r: { ok: true } | { ok: false; detail: string };
    try {
      r = await go();
    } catch {
      r = { ok: false, detail: WORDS.installNoServer };
    }
    if (r.ok) {
      this.set({ busy: false, phase: 'loading', office: false });
      return this.refresh();
    }
    this.set({
      phase: 'not-installed',
      busy: false,
      office: false,
      banner: {
        title: OFFICE_TEXT.states.notConnected,
        body: r.detail || WORDS.failedOther,
        retry: 'install',
      },
    });
  }

  private async runWindows(go: () => Promise<WinPhase>): Promise<void> {
    this.set({ phase: 'installing', busy: true, banner: null, install: null });
    let phase: WinPhase;
    try {
      phase = await go();
    } catch {
      phase = 'failed';
    }
    if (phase === 'done') {
      this.set({ busy: false, phase: 'loading', windows: null });
      try {
        await this.d.onInstalled?.();
      } catch {
        // the login item is a convenience
      }
      return this.refresh();
    }
    if (WIN_GONE.has(phase)) return this.set({ busy: false, phase: 'not-installed', windows: null });
    if (WIN_FAILED.has(phase)) return this.set({ busy: false, phase: 'not-installed' });
    // waiting for the person (fr-05, fr-09, fr-10, refused): the screen stays
    this.set({ busy: false });
  }

  /** The server a waiting link names (the code panel and Set up use it); null when none waits. */
  linkServer(): string | null {
    return this.pending?.server ?? null;
  }

  /** Pairs with the waiting link once the runner answers and is not paired yet. Every outcome forgets the token. */
  private async pairByLink(): Promise<void> {
    const link = this.pending;
    const view = this.state.link;
    if (!link || view?.state !== 'waiting' || this.linkPairing) return;
    const api = this.d.api();
    if (!api || this.state.service.state !== 'running') return;
    if (this.state.status?.paired) {
      this.pending = null;
      return this.set({ link: { ...view, state: 'already' } });
    }
    this.linkPairing = true;
    this.set({ link: { ...view, state: 'pairing' } });
    let r: PairResult;
    try {
      r = await api.pair({ server: link.server, linkToken: link.token });
    } catch {
      // an older runner (400) or no answer: the code is the way on
      r = { ok: false, detail: '' };
    } finally {
      this.linkPairing = false;
    }
    this.pending = null;
    if (!r.ok) return this.set({ link: { ...view, state: 'failed', reason: linkFailure(r) } });
    this.set({ link: null });
    await this.refresh();
  }

  /** Makes the app link where the app can (Windows), at most once a minute because it restarts the runner. */
  private async tryLink(): Promise<boolean> {
    if (!this.d.link) return false;
    const now = this.d.now?.() ?? Date.now();
    if (this.lastLinkAt !== null && now - this.lastLinkAt < LINK_RETRY_MS) return false;
    this.lastLinkAt = now;
    return this.d.link().catch(() => false);
  }

  /** Fix (one line: its record id) or Fix all ('all'): at most ONE system prompt, then re-check. */
  async fix(selection: string | 'all'): Promise<void> {
    // a fix the person does: Open takes them to its web page, nothing runs here
    const open = [...this.state.view.steps.flatMap((s) => s.checks), ...this.state.view.more].find(
      (l) => l.id === selection && l.button === 'open',
    );
    if (open?.href) {
      await Promise.resolve(this.d.openUrl?.(open.href)).catch(() => {});
      return;
    }
    const api = this.d.api();
    const checks = this.state.checks;
    if (!api || !checks) return;
    const plan = planFixes(checks.report.checks, checks.fixes, selection);
    const ids = [...plan.admin, ...plan.runner];
    if (!ids.length) return;
    this.set({ busy: true, memory: { ...this.state.memory, inFlight: ids } });
    const outcome = await runPlan(plan, {
      adminTool: this.d.adminTool,
      elevate: (cmd) => this.d.elevate(cmd, WORDS.fixPromptMac),
      runnerFix: (r) => api.fix(r),
      ...(this.d.os === 'win32' && this.d.windowsAdmin ? { windowsAdmin: this.d.windowsAdmin } : {}),
    });
    const results = { ...this.state.memory.results };
    for (const id of ids) delete results[id];
    for (const r of outcome.results) results[r.id] = r;
    const refused = [...this.state.memory.refused.filter((id) => !ids.includes(id)), ...outcome.refused];
    let next = checks;
    try {
      next = await api.checks();
    } catch {
      // keep the last report; the lines show the fix results
    }
    // a fix that passed on re-check needs no callout any more
    for (const c of next.report.checks)
      if (c.fixId && c.state === 'ok' && results[c.fixId]?.ok === false) delete results[c.fixId];
    this.set({ busy: false, checks: next, memory: { results, refused, inFlight: [] } });
  }

  /** Start, Stop or Restart: one system prompt each for the dedicated service. */
  async service(verb: 'start' | 'stop' | 'restart'): Promise<void> {
    this.set({ busy: true, banner: null });
    const r = await this.d.elevate({ file: this.d.adminTool, args: ['service', verb] }, WORDS.fixPromptMac);
    if (!r.ok)
      this.set({
        banner:
          r.reason === 'refused'
            ? { title: WORDS.refusedTitle, body: WORDS.refusedBody, retry: 'service' }
            : { title: WORDS.failed, body: r.detail || WORDS.failedOther, retry: 'service' },
      });
    this.set({ busy: false });
    await this.refresh();
  }

  /**
   * Creates the approval passkey through the runner's app API: the runner (already its own account, so the app needs no
   * elevation or path of its own) makes a one-time link, the app opens it in the default browser and asks the runner
   * where it stands until done or failed. A failed or cancelled run stores nothing; the button runs it again.
   */
  async createPasskey(): Promise<void> {
    const api = this.d.api();
    if (this.state.passkey.state === 'waiting') return;
    this.set({ passkey: { state: 'waiting', opened: false } });
    const waiting = (): boolean => this.state.passkey.state === 'waiting';
    const fail = (reason: string): void => {
      if (waiting()) this.set({ passkey: { state: 'failed', reason } });
    };
    const now = this.d.now ?? Date.now;
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    try {
      if (!api?.passkeyStart || !api.passkeyState) return fail('unavailable');
      const name = this.state.status?.computerName ?? 'This computer';
      let start: PasskeyStart;
      try {
        start = await api.passkeyStart(name);
      } catch {
        return fail('unavailable');
      }
      // only this computer's own runner page; anything else is never opened
      if (!PASSKEY_URL.test(start.url)) return fail('refused');
      void Promise.resolve(this.d.openUrl?.(start.url)).catch(() => {});
      const until = now() + PASSKEY_GIVE_UP_MS;
      let misses = 0;
      while (waiting()) {
        if (now() > until) return fail('timed_out');
        await sleep(PASSKEY_POLL_MS);
        let st: PasskeyRegistration;
        try {
          st = await api.passkeyState(start.id);
          misses = 0;
        } catch {
          // the runner restarting: a few missed looks are fine; then it did not answer
          if (++misses >= 5) return fail('unavailable');
          continue;
        }
        this.set({ passkey: passkeyAfter(this.state.passkey, st) });
      }
    } finally {
      await this.refresh();
    }
  }

  /** Not installed: ONE prompt runs the installer in app mode (with the pairing code when one was typed). */
  async install(server: string, code?: string): Promise<void> {
    const input = code ? normalizePairInput(server, code) : null;
    if (this.state.phase === 'installing') return;
    if (await this.certificateStops(input?.server ?? server, server, code)) return;
    // Windows: the setup flow (one prompt, one restart, resume), not one elevated installer run
    const win = this.d.os === 'win32' ? this.d.windowsSetup : undefined;
    if (win) {
      // the server the person typed (or a code names), the same one the other systems install from
      const target = input?.server ?? server;
      await this.runWindows(() => win.start(target));
      // a typed code pairs once the runner answers (a download link pairs by itself on refresh)
      if (input && !this.state.windows && this.state.phase !== 'not-installed')
        await this.pair(input.server, input.code);
      return;
    }
    this.set({ phase: 'installing', busy: true, banner: null, install: [] });
    let prepared: { command: Command; progress: string };
    try {
      prepared = await this.d.prepareInstall({ server, ...(input ? { pairingCode: input.code } : {}) });
    } catch (e) {
      // the certificate changed between the look and the fetch: the same questions as before
      if (e instanceof ServerCaError) {
        this.set({ phase: 'not-installed', busy: false, install: null });
        this.askAboutCertificate(
          e.kind === 'untrusted' ? 'untrusted' : e.kind === 'ca-expired' ? 'expired' : 'changed',
          input?.server ?? server,
          server,
          code,
        );
        return;
      }
      // no network, a wrong address or a server error: nothing ran, the button stays to try again
      this.set({
        phase: 'not-installed',
        busy: false,
        install: null,
        banner: { title: WORDS.installFailed, body: WORDS.installNoServer, retry: 'install' },
      });
      return;
    }
    const watch = this.watchProgress(prepared.progress);
    let r: Elevated;
    try {
      r = await this.d.elevate(prepared.command, WORDS.installPromptMac);
    } finally {
      await watch.stop();
    }
    if (!r.ok) {
      this.set({
        phase: 'not-installed',
        busy: false,
        install: null,
        banner:
          r.reason === 'refused'
            ? { title: WORDS.refusedTitle, body: WORDS.refusedBody, retry: 'install' }
            : { title: WORDS.installFailed, body: r.detail || WORDS.failedOther, retry: 'install' },
      });
      return;
    }
    this.set({ busy: false, phase: 'loading', install: null });
    try {
      await this.d.onInstalled?.();
    } catch {
      // the login item is a convenience: the install itself is done
    }
    await this.refresh();
  }

  /**
   * Before anything is fetched or run: looks at the server's certificate (every system; the Windows flow swallows errors
   * of its own). True when the person has a certificate question to answer first. Other failures keep their messages.
   */
  private async certificateStops(target: string, server: string, code: string | undefined): Promise<boolean> {
    const ca = this.d.serverCa;
    const origin = httpsOrigin(target);
    if (!ca || !origin) return false;
    const saved = ca.list().find((c) => c.origin === origin);
    if (saved && isExpired(saved, this.clock())) {
      this.askAboutCertificate('expired', target, server, code, day(saved.validTo));
      return true;
    }
    const r = await ca.probe(origin);
    if (r !== 'untrusted') return false;
    this.askAboutCertificate(saved ? 'changed' : 'untrusted', target, server, code);
    return true;
  }

  private clock(): Date {
    return new Date(this.d.now?.() ?? Date.now());
  }

  private askAboutCertificate(
    kind: 'untrusted' | 'expired' | 'changed',
    target: string,
    server: string,
    code: string | undefined,
    expiredOn?: string,
  ): void {
    const origin = httpsOrigin(target) ?? target;
    const saved = this.d.serverCa?.list().find((c) => c.origin === origin);
    const on = expiredOn ?? (saved ? day(saved.validTo) : undefined);
    this.caRetry = { server, code, origin };
    this.caChosen = null;
    this.set({
      banner: null,
      serverCa: {
        state: kind,
        server: origin,
        host: new URL(origin).host,
        ...(kind === 'expired' && on ? { expiredOn: on } : {}),
      },
    });
  }

  /** "Choose certificate file…": the file dialog, then what the file is, asked about before anything is saved. */
  async chooseServerCa(): Promise<void> {
    const ca = this.d.serverCa;
    const cur = this.state.serverCa;
    const retry = this.caRetry;
    if (!ca || !cur || !retry || cur.state === 'confirm' || cur.state === 'checking') return;
    const picked = await ca.pick();
    if (!picked) return;
    const base = { server: cur.server, host: cur.host };
    if (picked === 'too-large')
      return this.set({ serverCa: { state: 'refused', ...base, reason: 'too-large' } });
    const r = readCaFile(picked.bytes, this.clock());
    if (!r.ok) {
      this.caChosen = null;
      return this.set({
        serverCa: {
          state: 'refused',
          ...base,
          reason: r.reason,
          ...(r.validTo ? { date: day(r.validTo) } : {}),
        },
      });
    }
    this.caChosen = r.ca;
    this.set({
      serverCa: {
        state: 'confirm',
        ...base,
        subject: r.ca.subject,
        validTo: day(r.ca.validTo),
        fingerprint256: r.ca.fingerprint256,
      },
    });
  }

  /** The yes: the server must accept this authority, and only then is it saved; the install carries on. */
  async confirmServerCa(): Promise<void> {
    const ca = this.d.serverCa;
    const cur = this.state.serverCa;
    const retry = this.caRetry;
    const chosen = this.caChosen;
    if (!ca || cur?.state !== 'confirm' || !retry || !chosen) return;
    const base = { server: cur.server, host: cur.host };
    this.set({ serverCa: { state: 'checking', ...base } });
    const r = await ca.probe(retry.origin, chosen.pem).catch(() => 'unreachable' as const);
    if (r !== 'ok') {
      this.caChosen = null;
      const reason = r === 'untrusted' ? 'no-match' : r === 'hostname' ? 'hostname' : 'unreachable';
      return this.set({ serverCa: { state: 'refused', ...base, reason } });
    }
    ca.save(retry.origin, chosen);
    this.caChosen = null;
    this.caRetry = null;
    this.set({ serverCa: null, savedCas: ca.list().map(viewOfSaved) });
    await this.install(retry.server, retry.code);
  }

  /** "Cancel": nothing is saved and the server stays untrusted. */
  cancelServerCa(): void {
    this.caChosen = null;
    this.caRetry = null;
    if (this.state.serverCa) this.set({ serverCa: null });
  }

  /** Removes the saved authority of one server: it is untrusted again. */
  removeServerCa(origin: string): void {
    const ca = this.d.serverCa;
    if (!ca) return;
    ca.remove(origin);
    this.set({ savedCas: ca.list().map(viewOfSaved) });
  }

  /** Reads the installer's progress file every second while it runs, and once more when it ends. */
  private watchProgress(name: string): { stop(): Promise<void> } {
    if (!name) return { stop: async () => {} };
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const text = await this.d.readProgress(name).catch(() => '');
      if (this.state.phase === 'installing') this.set({ install: parseProgress(text) });
    };
    const tick = async () => {
      await read();
      if (!stopped) timer = setTimeout(tick, this.d.progressEveryMs ?? 1000);
    };
    timer = setTimeout(tick, 0);
    return {
      stop: async () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        await read();
      },
    };
  }

  /** Pairs with the 6-character code: through the install, the app API or an elevated `guildwise-admin pair`. */
  async pair(server: string, code: string): Promise<PairOutcome> {
    const input = normalizePairInput(server, code);
    if (!input) return { ok: false, detail: WORDS.badCode };
    const route = codeRoute(
      this.state.service.state === 'not-installed'
        ? 'not-installed'
        : this.state.service.state === 'running'
          ? 'running'
          : 'other',
    );
    if (route === 'install') {
      await this.install(input.server, input.code);
      return { ok: this.state.phase !== 'not-installed', detail: '' };
    }
    let out: PairOutcome;
    const api = this.d.api();
    if (route === 'app-api' && api) {
      try {
        out = await api.pair(input);
      } catch {
        out = { ok: false, detail: WORDS.runnerNoAnswer };
      }
    } else {
      const r = await this.d.elevate(
        { file: this.d.adminTool, args: ['pair', '--server', input.server, '--code', input.code] },
        WORDS.fixPromptMac,
      );
      out = r.ok
        ? { ok: true, detail: '' }
        : { ok: false, detail: r.reason === 'refused' ? WORDS.refusedTitle : r.detail || WORDS.failedOther };
    }
    this.set({ banner: out.ok ? null : { title: out.detail, retry: 'pair' } });
    await this.refresh();
    return out;
  }
}
