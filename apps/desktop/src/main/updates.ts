import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import type { DesktopArch } from '@aom/shared';
import { app } from 'electron';
import type { Command, OsKind } from '../core/elevate.ts';
import { detectLinuxPackage, linuxApply, macApply, windowsApply } from '../core/update/apply.ts';
import { downloadUpdate, sha256OfFile } from '../core/update/download.ts';
import { gateInstall, type Run } from '../core/update/gate.ts';
import {
  readUpdateState,
  settleAfterStart,
  staleUpdateEntries,
  writeUpdateState,
} from '../core/update/state.ts';
import { DESKTOP_VERSION, desktopReleasePubkey } from '../core/update/trust.ts';
import {
  autoApplyDue,
  firstCheckDelayMs,
  nextCheckDelayMs,
  Updater,
  type UpdateView,
} from '../core/update/updater.ts';

/**
 * The Electron side of the updater: schedules checks, runs the gate's OS commands and applies a ready update. The core
 * decides; this file only runs what it planned.
 */
export interface UpdateHost {
  os: OsKind;
  server: () => string | null;
  run: Run;
  /** A4a's elevation (Linux package install). */
  elevate: (cmd: Command) => Promise<{ ok: boolean; refused?: boolean }>;
  windowHidden: () => boolean;
  busy: () => boolean;
  onChange: (v: UpdateView) => void;
  quit: () => void;
}

const arch = (): DesktopArch =>
  process.platform === 'darwin' ? 'universal' : process.arch === 'arm64' ? 'arm64' : 'x64';

/** The running bundle on macOS (`…/Guildwise.app`), else the executable. */
const runningPath = (os: OsKind): string =>
  os === 'darwin' ? dirname(dirname(dirname(process.execPath))) : process.execPath;

export function startUpdates(host: UpdateHost): { updater: Updater; applyNow: () => Promise<void> } {
  const userData = app.getPath('userData');
  const updatesDir = join(userData, 'updates');
  const updater = new Updater({
    server: host.server,
    pubkey: desktopReleasePubkey(),
    current: DESKTOP_VERSION,
    os: host.os,
    arch: arch(),
    // Linux: deb or rpm as installed; an app not installed by a package does not update itself
    ...(host.os === 'linux' ? { detectPackage: () => detectLinuxPackage(host.run) } : {}),
    fetch: (url) => fetch(url, { redirect: 'error' }),
    download: (url, file, version) =>
      downloadUpdate(url, file, updatesDir, version, async (u) => {
        const r = await fetch(u, { redirect: 'error' });
        return { status: r.status, chunks: r.body ? Readable.fromWeb(r.body as never) : Readable.from([]) };
      }),
    gate: async (path, file) => {
      let target = path;
      if (host.os === 'darwin') {
        // the update zip holds the .app: extract it into a fresh private folder and check the bundle itself. This
        // runs again just before install, so the bundle installed is always one extracted and checked right then.
        const dir = await mkdtemp(join(updatesDir, 'app-'));
        await host.run({ file: '/usr/bin/ditto', args: ['-x', '-k', path, dir] });
        target = join(dir, 'Guildwise.app');
      }
      const r = await gateInstall({
        os: host.os,
        path: target,
        expected: file,
        running: runningPath(host.os),
        sha256: async (p) => (p === target && host.os === 'darwin' ? file.sha256 : sha256OfFile(p)),
        run: host.run,
      });
      // macOS: the zip's sha256 was checked at download; check it again at rest here
      if (r.ok && host.os === 'darwin' && (await sha256OfFile(path)) !== file.sha256)
        return { ok: false, reason: 'changed' };
      return r.ok ? { ok: true, install: target } : r;
    },
    remove: (p) => rm(p, { force: true }),
    load: () => readUpdateState(userData),
    save: (s) => writeUpdateState(userData, s),
    now: () => new Date(),
  });
  updater.onChange(host.onChange);

  async function applyNow(): Promise<void> {
    const state = await readUpdateState(userData);
    if (!state.ready || host.busy()) return;
    // the platform pause stops a ready update: check once more just before
    const v = await updater.check();
    if (v.state !== 'ready') return;
    // the gate again on the file as it is now; a changed file is deleted and refused, nothing is installed
    const ready = await updater.prepareApply();
    if (!ready.ok) return;
    const fresh = await readUpdateState(userData);
    await writeUpdateState(userData, {
      ...fresh,
      applying: { from: DESKTOP_VERSION, to: ready.version },
    });
    if (host.os === 'win32') {
      const plan = windowsApply(ready.install);
      spawn(plan.command.file, plan.command.args, { detached: true, stdio: 'ignore' }).unref();
      host.quit();
    } else if (host.os === 'darwin') {
      const plan = macApply(
        process.pid,
        runningPath('darwin'),
        ready.install,
        join(updatesDir, 'backup.app'),
      );
      spawn(plan.command.file, plan.command.args, { detached: true, stdio: 'ignore' }).unref();
      host.quit();
    } else {
      // root checks the sha256 and the package name again on its own copy (see LINUX_INSTALL_SCRIPT)
      const plan = linuxApply(updater.linuxPackage ?? 'deb', ready.install, ready.sha256);
      const r = await host.elevate(plan.command);
      if (!r.ok) {
        await writeUpdateState(userData, { ...(await readUpdateState(userData)), applying: null });
        return;
      }
      app.relaunch();
      app.exit(0);
    }
  }

  void (async () => {
    const settled = settleAfterStart(await readUpdateState(userData), DESKTOP_VERSION, new Date());
    await writeUpdateState(userData, settled);
    // the old version folders, extracted bundles and the macOS backup are not needed once this version runs
    const entries = await readdir(updatesDir).catch(() => [] as string[]);
    for (const e of staleUpdateEntries(entries, settled))
      await rm(join(updatesDir, e), { recursive: true, force: true }).catch(() => undefined);
    await updater.restore();
  })();

  const tick = async () => {
    await updater.check().catch(() => undefined);
    const s = await readUpdateState(userData);
    if (s.ready && autoApplyDue(s.ready, new Date(), host.windowHidden(), host.busy())) await applyNow();
    setTimeout(tick, nextCheckDelayMs(Math.random()));
  };
  setTimeout(tick, firstCheckDelayMs(Math.random()));
  return { updater, applyNow };
}
