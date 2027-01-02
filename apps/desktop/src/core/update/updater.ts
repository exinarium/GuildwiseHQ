import type { DesktopArch, DesktopFile, DesktopFileKind, DesktopOs } from '@aom/shared';
import type { OsKind } from '../elevate.ts';
import { desktopReleaseUrl, type Fetch, fetchSignedManifest } from './check.ts';
import type { DownloadResult } from './download.ts';
import type { GateResult } from './gate.ts';
import { planUpdate } from './plan.ts';
import type { UpdateState } from './state.ts';

/**
 * The app's own update cycle: check (signed manifest) → download (sha256) → gate (sha256 at rest, publisher) → ready.
 * Kept apart from A4a's controller. A refusal anywhere deletes the file and records it; nothing is ever handed to an
 * installer before the gate passed, so the running app keeps its version.
 */
export type UpdateView =
  | { state: 'unmanaged' }
  /** `applied`: the version this app updated itself to, shown for a week after it started. */
  | { state: 'idle'; paused: boolean; applied?: { version: string; at: string } }
  | { state: 'checking' }
  | { state: 'downloading'; version: string }
  | { state: 'ready'; version: string }
  | { state: 'refused'; version: string; reason: string }
  | { state: 'failed'; version: string; reason: string };

export interface UpdaterDeps {
  server: () => string | null;
  /** The compiled-in release key (null: placeholder, updates are off). */
  pubkey: string | null;
  current: string;
  os: OsKind;
  arch: DesktopArch;
  pkg?: 'deb' | 'rpm';
  /** Linux without `pkg`: how the app was installed; null means not by a package, and the app does not update. */
  detectPackage?: () => Promise<'deb' | 'rpm' | null>;
  fetch: Fetch;
  download: (
    url: string,
    file: import('@aom/shared').DesktopFile,
    version: string,
  ) => Promise<DownloadResult>;
  /**
   * The gate for the downloaded file (macOS: the caller extracts the .app first). Runs at download and again just
   * before install; `install` is what the installer is given (macOS: the freshly extracted .app), default `path`.
   */
  gate: (
    path: string,
    expected: Pick<DesktopFile, 'sha256' | 'kind'>,
  ) => Promise<GateResult & { install?: string }>;
  remove: (path: string) => Promise<void>;
  load: () => Promise<UpdateState>;
  save: (s: UpdateState) => Promise<void>;
  now: () => Date;
}

const DESKTOP_OS: Record<OsKind, DesktopOs> = { win32: 'windows', darwin: 'macos', linux: 'linux' };

export class Updater {
  private view: UpdateView;
  private running: Promise<UpdateView> | null = null;
  private listeners = new Set<(v: UpdateView) => void>();
  private pkg: 'deb' | 'rpm' | undefined;
  private managing: Promise<boolean> | null = null;
  private applied: { version: string; at: string } | null = null;

  constructor(private readonly deps: UpdaterDeps) {
    this.view = deps.pubkey ? { state: 'idle', paused: false } : { state: 'unmanaged' };
    this.pkg = deps.pkg;
  }

  /** The Linux package this app came in (after the first check or restore). */
  get linuxPackage(): 'deb' | 'rpm' | undefined {
    return this.pkg;
  }

  /** Whether this app updates itself: a trusted key, and on Linux an install by deb or rpm. */
  private managed(): Promise<boolean> {
    if (!this.deps.pubkey) return Promise.resolve(false);
    if (this.deps.os !== 'linux' || this.pkg) return Promise.resolve(true);
    const detect = this.deps.detectPackage;
    this.managing ??= (detect ? detect().catch(() => null) : Promise.resolve(null)).then((p) => {
      if (p) this.pkg = p;
      return Boolean(p);
    });
    return this.managing;
  }

  get current(): UpdateView {
    return this.view;
  }

  onChange(fn: (v: UpdateView) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(v: UpdateView): UpdateView {
    if (v.state === 'idle' && this.applied && recentlyApplied(this.applied, this.deps.now()))
      v = { ...v, applied: this.applied };
    this.view = v;
    for (const fn of this.listeners) fn(v);
    return v;
  }

  /** Restores a `ready` or `refused` state from disk at start. */
  async restore(): Promise<UpdateView> {
    if (!(await this.managed())) return this.set({ state: 'unmanaged' });
    const s = await this.deps.load();
    this.applied = s.appliedAt && recentlyApplied(s.appliedAt, this.deps.now()) ? s.appliedAt : null;
    if (s.ready) return this.set({ state: 'ready', version: s.ready.version });
    if (s.failed) return this.set({ state: 'failed', version: s.failed.version, reason: s.failed.reason });
    return this.set(this.view.state === 'idle' ? { state: 'idle', paused: this.view.paused } : this.view);
  }

  /** One check; concurrent calls share it. */
  check(): Promise<UpdateView> {
    if (!this.deps.pubkey) return Promise.resolve(this.view);
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(): Promise<UpdateView> {
    const d = this.deps;
    const server = d.server();
    if (!server || !d.pubkey) return this.view;
    if (!(await this.managed())) return this.set({ state: 'unmanaged' });
    const before = this.view;
    this.set({ state: 'checking' });
    const state = await d.load();
    const m = await fetchSignedManifest(server, d.pubkey, d.fetch);
    const checked = { ...state, lastCheckedAt: d.now().toISOString() };
    if (!m.ok) {
      await d.save(checked);
      if (m.reason === 'unreachable' || m.reason === 'bad_manifest')
        return this.set(before.state === 'checking' ? { state: 'idle', paused: false } : before);
      // a manifest whose signature is missing or wrong: refused, the app keeps its version
      return this.set({ state: 'refused', version: '', reason: m.reason });
    }
    const plan = planUpdate(m.manifest, {
      current: d.current,
      os: DESKTOP_OS[d.os],
      arch: d.arch,
      pkg: this.pkg,
      paused: m.paused,
    });
    if (plan.kind === 'none') {
      await d.save(checked);
      if (state.ready && plan.why === 'paused') return this.set({ state: 'idle', paused: true });
      return this.set({ state: 'idle', paused: plan.why === 'paused' });
    }
    if (state.ready?.version === plan.version && state.ready.sha256 === plan.file.sha256) {
      await d.save(checked);
      return this.set({ state: 'ready', version: plan.version });
    }
    if (state.refused?.version === plan.version && state.refused.sha256 === plan.file.sha256) {
      await d.save(checked);
      return this.set({ state: 'refused', version: plan.version, reason: state.refused.reason });
    }
    this.set({ state: 'downloading', version: plan.version });
    const dl = await d.download(desktopReleaseUrl(server, plan.file.name), plan.file, plan.version);
    if (!dl.ok) {
      const refused = dl.reason === 'sha256' || dl.reason === 'size';
      if (refused) {
        await d.save({
          ...checked,
          refused: { version: plan.version, sha256: plan.file.sha256, reason: dl.reason },
        });
        return this.set({ state: 'refused', version: plan.version, reason: dl.reason });
      }
      await d.save(checked);
      return this.set({ state: 'failed', version: plan.version, reason: dl.reason });
    }
    const gate = await d.gate(dl.path, plan.file);
    if (!gate.ok) {
      await d.remove(dl.path);
      await d.save({
        ...checked,
        ready: null,
        refused: { version: plan.version, sha256: plan.file.sha256, reason: gate.reason },
      });
      return this.set({ state: 'refused', version: plan.version, reason: gate.reason });
    }
    await d.save({
      ...checked,
      refused: null,
      failed: null,
      ready: {
        version: plan.version,
        path: dl.path,
        sha256: plan.file.sha256,
        since: d.now().toISOString(),
        kind: plan.file.kind,
      },
    });
    return this.set({ state: 'ready', version: plan.version });
  }

  /**
   * The last step before an install: the gate runs again on the file as it is now (sha256, publisher or package
   * name; macOS extracts the zip again), because the ready file may have waited a day in a folder the user can
   * write. A file that no longer passes is deleted and refused; the running app keeps its version.
   */
  async prepareApply(): Promise<ApplyReady> {
    const d = this.deps;
    const s = await d.load();
    const r = s.ready;
    if (!r) return { ok: false, reason: 'none' };
    const kind = r.kind ?? defaultKind(d.os, this.pkg);
    let g: GateResult & { install?: string };
    try {
      g = await d.gate(r.path, { sha256: r.sha256, kind });
    } catch {
      g = { ok: false, reason: 'changed' };
    }
    if (!g.ok) {
      await d.remove(r.path);
      await d.save({
        ...s,
        ready: null,
        refused: { version: r.version, sha256: r.sha256, reason: g.reason },
      });
      this.set({ state: 'refused', version: r.version, reason: g.reason });
      return { ok: false, reason: g.reason };
    }
    return { ok: true, version: r.version, path: r.path, sha256: r.sha256, install: g.install ?? r.path };
  }
}

export type ApplyReady =
  | { ok: true; version: string; path: string; sha256: string; install: string }
  | { ok: false; reason: string };

/** The file kind for a ready update saved before the kind was recorded. */
export function defaultKind(os: OsKind, pkg?: 'deb' | 'rpm'): DesktopFileKind {
  return os === 'win32' ? 'nsis' : os === 'darwin' ? 'mac-zip' : (pkg ?? 'deb');
}

/** An applied update is shown for 7 days after it was applied (design 6.5). */
export function recentlyApplied(applied: { at: string }, now: Date): boolean {
  const age = now.getTime() - Date.parse(applied.at);
  return age >= 0 && age < 7 * 24 * 60 * 60 * 1000;
}

/** Whether a ready update may be applied without asking: ready for a day, window hidden, nothing running. */
export function autoApplyDue(
  ready: { since: string },
  now: Date,
  windowHidden: boolean,
  busy: boolean,
): boolean {
  return windowHidden && !busy && now.getTime() - Date.parse(ready.since) >= 24 * 60 * 60 * 1000;
}

/** First check 1-10 minutes after start, then every 6 hours ±10%; `rand` in [0, 1). */
export const firstCheckDelayMs = (rand: number): number => Math.round((1 + 9 * rand) * 60_000);
export const nextCheckDelayMs = (rand: number): number => Math.round(6 * 3600_000 * (0.9 + 0.2 * rand));
