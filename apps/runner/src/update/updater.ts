import { dirname, join } from 'node:path';
import type { RunnerUpdateCheckResult, RunnerUpdateState } from '@aom/shared';
import type { Logger } from '../log.ts';
import type { Policy } from '../policy/schema.ts';
import {
  type Fetcher,
  fetchVerifiedRelease,
  planRebuildSwap,
  pruneVersions,
  type ServiceMode,
  scheduleRestart,
  stageRelease,
  swapRebuild,
  switchBack,
  switchTo,
  UntrustedReleaseError,
  type VerifiedRelease,
} from './apply.ts';
import {
  type BuildId,
  decideOffer,
  describeBuild,
  folderVersion,
  liveFolder,
  readInstalledBuild,
} from './build.ts';
import { atOrAboveFloor, MIN_TRUSTED_RUNNER } from './floor.ts';
import {
  type FailedUpdate,
  type InstallLayout,
  type PendingUpdate,
  readFailed,
  readPending,
  removeFile,
  writeFailed,
  writePending,
} from './layout.ts';
import { RELEASE_PUBKEY } from './release-key.ts';
import { decideProbation, PROBATION_SEC } from './rollback.ts';
import { isNewer } from './semver.ts';
import { acceptablePin } from './verify.ts';

export interface UpdateStatus {
  state: RunnerUpdateState;
  latestVersion: string | null;
  lastCheckedAt: string | null;
  detail: string | null;
}

export interface UpdateTiming {
  /** The first check happens a random time in [min, max] after start, so a fleet restarted together does not stampede. */
  firstCheckMinMs: number;
  firstCheckMaxMs: number;
  /** Time between checks (a day), with +-10% jitter. */
  intervalMs: number;
  /** While a downloaded update waits for the runner to be idle, how often idleness is looked at. */
  idlePollMs: number;
  /** After this long without ever being idle the update is applied anyway. */
  maxIdleWaitMs: number;
}

export const DEFAULT_TIMING: UpdateTiming = {
  firstCheckMinMs: 60_000,
  firstCheckMaxMs: 10 * 60_000,
  intervalMs: 24 * 3_600_000,
  idlePollMs: 30_000,
  maxIdleWaitMs: 6 * 3_600_000,
};

export interface UpdaterOptions {
  /** Null when this process is not running from the installer's layout: the updater then only reports `unmanaged`. */
  layout: InstallLayout | null;
  /** The version of this process. */
  version: string;
  serverUrl: () => string | null;
  /** True when no agent job or chat is running on this machine. */
  isIdle: () => boolean;
  /** Ends this process cleanly so the service manager (or the fallback helper) starts the new version. */
  restart: () => void;
  /** Called with the new status whenever it changes. */
  report: (s: UpdateStatus) => void;
  log: Logger;
  mode: ServiceMode | null;
  /** Local off switch (`AOM_RUNNER_AUTO_UPDATE=0`). */
  disabled?: boolean;
  fetch?: Fetcher;
  now?: () => number;
  random?: () => number;
  timing?: Partial<UpdateTiming>;
  /** The local policy (re-read at every check): which origins may serve unsigned updates (R18-U, R29). */
  policy?: () => Pick<Policy, 'allowUnsignedUpdatesFrom' | 'legacyUpdateOrigin'>;
  /** The release key this runner trusts (default: the compiled-in key, `update/release-key.ts`). */
  trustedKey?: string;
  /**
   * tool-pin-lib review S6: called right before the switch and restart; waits (bounded) for a running environment
   * preparation and keeps it from starting, so a restart never leaves a half-written tool folder. Returns a release for
   * when the switch fails.
   */
  quiesce?: () => Promise<() => void>;
  /** The build this process runs (default: read from the install folder at start). Tests inject it. */
  installedBuild?: BuildId | null;
  /** Test seams. */
  stage?: typeof stageRelease;
  scheduleRestartFn?: typeof scheduleRestart;
}

/**
 * The runner's self-update (docs/RUNNER.md "Updates"). A day-long cycle of: ask the server for the current release,
 * download and verify the newer one, wait until no agent job is running, switch the `current` link, and restart. The new
 * version is on probation for `PROBATION_SEC`: it clears the marker when it connects; if it does not, it (or the launcher
 * script, when the new version cannot even start) switches `current` back to the previous version.
 */
export class Updater {
  private readonly timing: UpdateTiming;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly f: Fetcher;
  private timers = new Set<NodeJS.Timeout>();
  private stopped = false;
  private connected = false;
  private checking: Promise<UpdateStatus> | null = null;
  /** The build (`<version>@<sha256>`) that is downloaded and waiting for the runner to be idle. */
  private waitingFor: string | null = null;
  /** The build this process runs; null when unknown (then a same-version rebuild is never installed). */
  private installed: BuildId | null = null;
  /** Why the last check could not read the release (null: it could). */
  private lastCheckError: string | null = null;
  /** Safe mode: the version the platform team pinned this workstation to (null: follow the latest release). */
  private pin: string | null = null;
  private status: UpdateStatus = {
    state: 'up_to_date',
    latestVersion: null,
    lastCheckedAt: null,
    detail: null,
  };

  constructor(private readonly opts: UpdaterOptions) {
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.f = opts.fetch ?? fetch;
  }

  get current(): UpdateStatus {
    return this.status;
  }

  start(): void {
    const { layout, log } = this.opts;
    this.stopped = false;
    this.installed =
      this.opts.installedBuild !== undefined
        ? this.opts.installedBuild
        : layout
          ? readInstalledBuild(layout, this.opts.version)
          : null;
    const why = this.unmanagedReason();
    if (why || !layout) {
      this.set({ state: 'unmanaged', detail: why });
      log.info(`self-update is off: ${why}`);
      return;
    }
    const failed = readFailed(layout);
    if (failed && this.failedIsAhead(failed)) {
      this.set({
        state: 'rolled_back',
        latestVersion: failed.version,
        detail: `${failed.version} did not connect and was rolled back${failed.reason ? ` (${failed.reason})` : ''}`,
      });
    } else this.set({});
    void this.probation();
    const first =
      this.timing.firstCheckMinMs +
      this.random() * (this.timing.firstCheckMaxMs - this.timing.firstCheckMinMs);
    this.later(first, () => void this.cycle());
  }

  /** The failed build is newer than the one running: this process is the rollback target (or the failure is still current). */
  private failedIsAhead(failed: FailedUpdate): boolean {
    const { version } = this.opts;
    if (isNewer(failed.version, version)) return true;
    if (failed.version !== version) return false;
    if (!failed.sha) return true; // a record from before builds were told apart: the whole version failed
    if (!this.installed || failed.sha === this.installed.sha256) return true;
    return (failed.stamp ?? Number.POSITIVE_INFINITY) > (this.installed.stamp ?? 0);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /**
   * Safe mode (`welcome.runnerPin`, the `runner.pin` command): run exactly this version, an older one too, and do not
   * follow newer releases while it is set. Null ends it. A change starts a check at once.
   */
  setPin(version: string | null): void {
    const ok = acceptablePin(version);
    if (!ok.ok) {
      // below the floor: refused even while updates are paused, and the current pin (if any) stays
      this.opts.log.warn(ok.reason);
      return;
    }
    if (version === this.pin) return;
    this.pin = version;
    this.waitingFor = null;
    if (!this.stopped && this.status.state !== 'unmanaged') void this.check().catch(() => undefined);
  }

  /** A pairing completed the handshake: a version on probation has proven it can connect. */
  noteConnected(): void {
    this.connected = true;
    void this.probation();
  }

  /** One check now (used by the daily cycle and by tests). Concurrent calls share one run. */
  check(): Promise<UpdateStatus> {
    this.checking ??= this.doCheck().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  /**
   * "Check for updates" (the `runner.update.check` command): the same check as the daily timer, now. It goes through the
   * same pipeline (download, verify, wait for idle, switch), never restarts a busy runner, and respects the kill switches.
   * A check or download already running is joined, not repeated. The answer says what was found.
   */
  async checkNow(): Promise<RunnerUpdateCheckResult> {
    const { log } = this.opts;
    const result = await this.runCheckNow();
    log.info(
      `update check on request: ${result.outcome}${result.version ? ` ${result.version}` : ''}${result.detail ? ` (${result.detail})` : ''}`,
    );
    return result;
  }

  private async runCheckNow(): Promise<RunnerUpdateCheckResult> {
    const out = (
      outcome: RunnerUpdateCheckResult['outcome'],
      version: string | null,
      detail: string | null,
    ): RunnerUpdateCheckResult => ({ outcome, version, detail: detail ? detail.slice(0, 300) : null });
    if (this.stopped || this.status.state === 'unmanaged' || !this.opts.layout)
      return out('disabled', null, this.status.detail ?? this.unmanagedReason());
    if (!this.opts.serverUrl()) return out('failed', null, 'this Guildwise app has no server to ask');
    let status: UpdateStatus;
    try {
      status = await this.check();
    } catch (err) {
      return out('failed', null, String(err));
    }
    if (this.lastCheckError) return out('failed', null, this.lastCheckError);
    const version = status.latestVersion;
    switch (status.state) {
      case 'up_to_date':
        return out('up_to_date', version ?? this.opts.version, status.detail);
      case 'pending':
      case 'updating':
        return out('update_found', version, status.detail);
      case 'paused':
        return out('paused', version, status.detail);
      case 'unmanaged':
        return out('disabled', null, status.detail);
      case 'failed':
      case 'rolled_back':
        return out('failed', version, status.detail);
    }
  }

  private unmanagedReason(): string | null {
    const { layout, mode, version } = this.opts;
    if (this.opts.disabled) return 'turned off on this machine (AOM_RUNNER_AUTO_UPDATE=0)';
    if (!layout)
      return 'this Guildwise app was not started from the layout setup installs (a checkout or a hand-made copy)';
    // `<version>/` or, after a rollback of a same-version rebuild, its kept `<version>~<sha8>/`
    if (
      layout.packageDir !== join(layout.versionDir(liveFolder(layout)), 'aom-runner') ||
      folderVersion(liveFolder(layout)) !== version
    )
      return `the folder ${layout.packageDir} does not match version ${version}`;
    if (!mode) return 'this Guildwise app was not started by a service manager, so nothing would restart it';
    return null;
  }

  private set(patch: Partial<UpdateStatus>): void {
    const next: UpdateStatus = { ...this.status, detail: null, ...patch };
    const changed = JSON.stringify(next) !== JSON.stringify(this.status);
    this.status = next;
    if (changed) this.opts.report(next);
  }

  private later(ms: number, fn: () => void): void {
    if (this.stopped) return;
    const t = setTimeout(
      () => {
        this.timers.delete(t);
        fn();
      },
      Math.max(0, ms),
    );
    t.unref?.();
    this.timers.add(t);
  }

  private async cycle(): Promise<void> {
    try {
      await this.check();
    } catch (err) {
      this.opts.log.warn(`update check failed: ${String(err)}`);
    }
    this.later(this.timing.intervalMs * (0.9 + this.random() * 0.2), () => void this.cycle());
  }

  private async serverReachable(): Promise<boolean> {
    const url = this.opts.serverUrl();
    if (!url) return false;
    try {
      await this.f(new URL('/api/runner/release', url), { signal: AbortSignal.timeout(10_000) });
      return true;
    } catch {
      return false;
    }
  }

  /** The probation of a freshly switched version: confirm it once connected, roll back when it never does. */
  private async probation(): Promise<void> {
    const { layout, version, log } = this.opts;
    if (!layout || this.stopped) return;
    const pending = readPending(layout);
    const nowSec = Math.floor(this.now() / 1000);
    const overdue = !!pending && nowSec >= pending.deadline && !this.connected;
    const decision = decideProbation({
      pending,
      running: version,
      ...(this.installed ? { runningSha: this.installed.sha256 } : {}),
      connected: this.connected,
      nowSec,
      serverReachable: overdue ? await this.serverReachable() : true,
    });
    switch (decision.action) {
      case 'none':
        return;
      case 'stale':
        removeFile(layout.pendingFile);
        return;
      case 'confirm': {
        removeFile(layout.pendingFile);
        // the previous version stays for a rollback only when it is at or above the floor; copies below it go
        const live = liveFolder(layout);
        const from = pending?.from;
        const keepFrom = from && atOrAboveFloor(folderVersion(from) ?? '') ? from : live;
        const removed = pruneVersions(layout, [live, keepFrom]);
        log.info(
          `updated to ${describeBuild(version, this.installed?.sha256)} (from ${from}); removed old versions: ${removed.join(', ') || 'none'}`,
        );
        this.set({ state: 'up_to_date', detail: `updated from ${pending?.from}` });
        return;
      }
      case 'wait':
        if (decision.reason === 'server_unreachable')
          log.warn(`${version} has not connected and the server cannot be reached: not rolling back yet`);
        this.later(Math.max(1000, decision.untilSec * 1000 - this.now()), () => void this.probation());
        return;
      case 'rollback':
        this.rollback(pending?.from ?? '', pending?.to ?? version, pending ?? undefined);
    }
  }

  private rollback(from: string, to: string, pending?: PendingUpdate): void {
    const { layout, log } = this.opts;
    if (!layout) return;
    if (!atOrAboveFloor(folderVersion(from) ?? '')) {
      // never back below the floor (R18-U): keep the new version and say so
      removeFile(layout.pendingFile);
      log.error(
        `${to} did not connect, but ${from} is below the floor ${MIN_TRUSTED_RUNNER}: not rolling back`,
      );
      this.set({
        state: 'failed',
        latestVersion: to,
        detail: `${to} did not connect; ${from} is below the floor ${MIN_TRUSTED_RUNNER}, so there is no rollback`,
      });
      return;
    }
    try {
      switchBack(layout, join(layout.versionDir(from), 'aom-runner'));
    } catch (err) {
      log.error(`rollback to ${from} failed: ${String(err)}`);
      this.set({
        state: 'failed',
        detail: `${to} did not connect and the rollback to ${from} failed: ${String(err)}`,
      });
      return;
    }
    writeFailed(layout, {
      version: to,
      ...(pending?.toSha ? { sha: pending.toSha } : {}),
      ...(pending?.toStamp ? { stamp: pending.toStamp } : {}),
      at: Math.floor(this.now() / 1000),
      reason: `no connection within ${PROBATION_SEC / 60} minutes`,
    });
    removeFile(layout.pendingFile);
    log.warn(
      `${to} did not connect within ${PROBATION_SEC / 60} minutes: rolled back to ${from}, restarting`,
    );
    this.set({
      state: 'rolled_back',
      latestVersion: to,
      detail: `${to} did not connect and was rolled back to ${from}`,
    });
    this.restartNow();
  }

  private restartNow(): void {
    const { layout, mode } = this.opts;
    if (layout && mode) (this.opts.scheduleRestartFn ?? scheduleRestart)(layout, mode);
    this.stop();
    this.opts.restart();
  }

  private async doCheck(): Promise<UpdateStatus> {
    const { layout, version, log } = this.opts;
    const server = this.opts.serverUrl();
    this.lastCheckError = null;
    if (!layout || this.status.state === 'unmanaged' || !server) return this.status;
    let release: VerifiedRelease;
    try {
      release = await this.fetchOffer(server);
    } catch (err) {
      if (err instanceof UntrustedReleaseError) {
        log.warn(`update check: the release from ${server} is refused: ${err.message}`);
        this.set({
          state: 'failed',
          lastCheckedAt: new Date(this.now()).toISOString(),
          detail: `the offered release is refused: ${err.message}`.slice(0, 280),
        });
        this.lastCheckError = `the offered release is refused: ${err.message}`;
        return this.status;
      }
      log.warn(`update check: could not read the release from ${server}: ${String(err)}`);
      this.lastCheckError = `could not read the release from the server: ${err instanceof Error ? err.message : String(err)}`;
      return this.status;
    }
    const checkedAt = new Date(this.now()).toISOString();
    // A pin is an explicit order of the platform team: it is followed even while automatic updates are paused.
    if (this.pin && release.version === version) {
      this.waitingFor = null;
      this.set({
        state: 'up_to_date',
        latestVersion: release.version,
        lastCheckedAt: checkedAt,
        detail: `Pinned to ${release.version} by the platform team (safe mode)`,
      });
      return this.status;
    }
    if (release.autoUpdatePaused && !this.pin) {
      this.waitingFor = null;
      this.set({
        state: 'paused',
        latestVersion: release.version,
        lastCheckedAt: checkedAt,
        detail: 'Auto-updates are paused by the platform administrator.',
      });
      return this.status;
    }
    const verdict = decideOffer(
      { version: release.version, sha256: release.sha256, stamp: release.stamp, signed: release.signed },
      this.installed,
      version,
    );
    if (!this.pin && verdict.update === null) {
      this.waitingFor = null;
      this.set({ state: 'up_to_date', latestVersion: release.version, lastCheckedAt: checkedAt });
      return this.status;
    }
    const kind = verdict.update ?? 'version';
    const key = `${release.version}@${release.sha256}`;
    const failed = readFailed(layout);
    if (failed && failed.version === release.version && (!failed.sha || failed.sha === release.sha256)) {
      this.set({
        state: 'rolled_back',
        latestVersion: release.version,
        lastCheckedAt: checkedAt,
        detail: `${failed.version} did not connect on this machine and was rolled back; waiting for a newer release`,
      });
      return this.status;
    }
    const pending = readPending(layout);
    // this build is still on probation
    if (pending && pending.to === version && (!pending.toSha || pending.toSha === this.installed?.sha256))
      return this.status;
    if (this.waitingFor === key) {
      this.set({ lastCheckedAt: checkedAt, detail: this.status.detail });
      return this.status;
    }
    let pkg: string;
    try {
      pkg = await (this.opts.stage ?? stageRelease)(
        layout,
        release,
        this.f,
        undefined,
        kind === 'rebuild' ? { rebuild: true } : undefined,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`update to ${release.version} failed: ${msg}`);
      this.set({
        state: 'failed',
        latestVersion: release.version,
        lastCheckedAt: checkedAt,
        detail: `could not install ${release.version}: ${msg}`.slice(0, 280),
      });
      return this.status;
    }
    this.waitingFor = key;
    this.set({
      state: 'pending',
      latestVersion: release.version,
      lastCheckedAt: checkedAt,
      detail: `${kind === 'rebuild' ? describeBuild(release.version, release.sha256) : release.version} is downloaded and installs as soon as this Guildwise app is idle`,
    });
    this.waitForIdle(key, pkg, this.now(), kind);
    return this.status;
  }

  /** The offered release, verified (signature or allowed unsigned origin, floor, no downgrade). */
  private fetchOffer(server: string): Promise<VerifiedRelease> {
    return fetchVerifiedRelease(server, {
      current: this.opts.version,
      pin: this.pin,
      trustedKey: this.opts.trustedKey ?? RELEASE_PUBKEY,
      policy: this.opts.policy?.() ?? { allowUnsignedUpdatesFrom: [] },
      fetch: this.f,
    });
  }

  private waitForIdle(target: string, pkg: string, since: number, kind: 'version' | 'rebuild'): void {
    const tick = (): void => {
      if (this.stopped || this.waitingFor !== target) return;
      const waited = this.now() - since;
      const forced = waited >= this.timing.maxIdleWaitMs;
      if (this.opts.isIdle() || forced) {
        if (forced && !this.opts.isIdle())
          this.opts.log.warn(`runner stayed busy for ${Math.round(waited / 60000)} min: updating anyway`);
        void this.apply(target, pkg, kind).then((done) => {
          if (!done) this.later(this.timing.idlePollMs, tick);
        });
        return;
      }
      this.later(this.timing.idlePollMs, tick);
    };
    this.later(this.timing.idlePollMs, tick);
  }

  /** Last look at the kill switch, then switch and restart. Returns false when it should be tried again later. */
  private async apply(key: string, pkg: string, kind: 'version' | 'rebuild'): Promise<boolean> {
    const { layout, version, log } = this.opts;
    const server = this.opts.serverUrl();
    if (!layout || !server) return true;
    let offered: VerifiedRelease;
    try {
      const release = await this.fetchOffer(server);
      offered = release;
      if (release.autoUpdatePaused && !this.pin) {
        this.waitingFor = null;
        this.set({
          state: 'paused',
          latestVersion: release.version,
          detail: 'Auto-updates are paused by the platform administrator.',
        });
        return true;
      }
      if (`${release.version}@${release.sha256}` !== key) {
        this.waitingFor = null;
        void this.check();
        return true;
      }
    } catch {
      return false; // the server is unreachable: the new version could not prove itself, so wait
    }
    const target = offered.version;
    const release = this.opts.quiesce ? await this.opts.quiesce() : () => {};
    try {
      // a same-version rebuild moves the running folder aside and takes its place: only now, right before the restart
      const plan = kind === 'rebuild' ? planRebuildSwap(layout, target, dirname(pkg)) : null;
      writePending(layout, {
        from: plan ? plan.previousFolder : liveFolder(layout),
        to: target,
        deadline: Math.floor(this.now() / 1000) + PROBATION_SEC,
        ...(this.installed ? { fromSha: this.installed.sha256 } : {}),
        toSha: offered.sha256,
        ...(offered.stamp ? { toStamp: offered.stamp } : {}),
      });
      if (plan) swapRebuild(layout, plan);
      else switchTo(layout, pkg, layout.packageDir);
    } catch (err) {
      release();
      removeFile(layout.pendingFile);
      this.waitingFor = null;
      this.set({
        state: 'failed',
        latestVersion: target,
        detail: `could not switch to ${target}: ${String(err)}`.slice(0, 280),
      });
      return true;
    }
    log.info(
      `switched ${describeBuild(version, this.installed?.sha256)} -> ${describeBuild(target, offered.sha256)}; restarting`,
    );
    this.set({
      state: 'updating',
      latestVersion: target,
      detail: `restarting into ${kind === 'rebuild' ? describeBuild(target, offered.sha256) : target}`,
    });
    this.restartNow();
    return true;
  }
}
