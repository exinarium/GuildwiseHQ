import type { AppChecks, AppStatus, FixResult } from '@aom/shared';
import type { Command, Elevated, OsKind } from './elevate.ts';
import { planFixes, runPlan } from './fix-plan.ts';
import { codeRoute, normalizePairInput, type PairOutcome } from './pairing.ts';
import type { ServiceState } from './service.ts';
import { type FixMemory, type SetupView, setupView } from './setup-steps.ts';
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
    pair(r: { server: string; code: string }): Promise<{ ok: boolean; detail: string }>;
  } | null;
  /** Fetches the app-mode installer and returns the elevated command that runs it. */
  prepareInstall(o: { server: string; pairingCode?: string }): Promise<Command>;
}

const EMPTY: FixMemory = { results: {}, refused: [], inFlight: [] };

/** The app's state machine: not-installed → installing → loading → ready; Fix / Fix all / re-check loops. */
export class Controller {
  private state: ControllerState;
  private readonly listeners = new Set<(s: ControllerState) => void>();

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
    );
    this.state = next;
    for (const fn of this.listeners) fn(next);
  }

  /** Reads the service state and, when the runner answers, its status and checks. */
  async refresh(): Promise<void> {
    const service = await this.d.readService();
    if (service.state === 'not-installed') return this.set({ service, phase: 'not-installed' });
    const api = this.d.api();
    if (!api || service.state !== 'running') return this.set({ service, phase: 'ready' });
    try {
      const [status, checks] = await Promise.all([api.status(), api.checks()]);
      this.set({ service, status, checks, phase: 'ready' });
    } catch {
      this.set({ service, phase: 'ready' });
    }
  }

  /** Fix (one line: its record id) or Fix all ('all'): at most ONE system prompt, then re-check. */
  async fix(selection: string | 'all'): Promise<void> {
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

  /** Not installed: ONE prompt runs the installer in app mode (with the pairing code when one was typed). */
  async install(server: string, code?: string): Promise<void> {
    const input = code ? normalizePairInput(server, code) : null;
    this.set({ phase: 'installing', busy: true, banner: null });
    const cmd = await this.d.prepareInstall({ server, ...(input ? { pairingCode: input.code } : {}) });
    const r = await this.d.elevate(cmd, WORDS.installPromptMac);
    if (!r.ok) {
      this.set({
        phase: 'not-installed',
        busy: false,
        banner:
          r.reason === 'refused'
            ? { title: WORDS.refusedTitle, body: WORDS.refusedBody, retry: 'install' }
            : { title: WORDS.installFailed, body: r.detail || WORDS.failedOther, retry: 'install' },
      });
      return;
    }
    this.set({ busy: false, phase: 'loading' });
    await this.refresh();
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
