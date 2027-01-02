import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { macBoxMissing, SANDBOX_EXEC } from '../box/macos-launch.ts';
import { cliHint } from '../policy/local-command.ts';
import { type RunnerChromiumStatus, runnerChromiumStatus } from '../toolchain/playwright.ts';
import { toolchainsRoot } from '../toolchain/user-install.ts';

/** Where the runner's verified Chromium is, or why there is none (the PDF renderer and the browser tool share it). */
export type RunnerBrowserBuild =
  | { ready: true; executablePath: string; browsersPath: string; browserVersion?: string }
  | {
      ready: false;
      reason: 'unpinned' | 'missing' | 'untrusted';
      /** One plain sentence for the person (doctor, status, installer). */
      detail: string;
      /** Why, for the runner log only. */
      internal?: string;
      browsersPath?: string;
    };

/** The customer sentence when the bundled browser build has no verified checksum: only a Guildwise update helps. */
export const PDF_UPDATE_NEEDED =
  'PDF copies of form answers are not available on this computer until Guildwise is updated. ' +
  'Update Guildwise to the latest version, or contact support if it is already up to date.';
export const pdfPlatformUnsupported = (key: string): string =>
  `PDF copies of form answers are not available on this kind of computer (${key}) until Guildwise is updated to support it.`;

/** Only a missing verified copy can be repaired here; everything else needs an update or another step. */
export const runnerBrowserRepairable = (b: RunnerBrowserBuild): boolean => !b.ready && b.reason === 'missing';

export interface ResolveBrowserOptions {
  /** The Guildwise tool folder: the browser is <root>/playwright-browsers/chromium_headless_shell-<rev>. */
  toolchainsRoot?: string;
  /** Why the shared copy must not be launched now (the tool folder changed), or null. */
  untrusted?: () => string | null;
  /** Test seam: where the runner's pinned build is (default runnerChromiumStatus). */
  locate?: () => RunnerChromiumStatus;
  /** Test seam: a browser binary at this path instead of the located one. */
  executablePath?: string;
}

/** The one place that decides where the runner's browser is: the verified shared copy, or why there is none. */
export function resolveRunnerBrowser(o: ResolveBrowserOptions = {}): RunnerBrowserBuild {
  const root = o.toolchainsRoot ?? toolchainsRoot();
  if (o.executablePath)
    return existsSync(o.executablePath)
      ? { ready: true, executablePath: o.executablePath, browsersPath: root }
      : { ready: false, reason: 'missing', detail: 'the browser binary is missing' };
  const s = (o.locate ?? (() => runnerChromiumStatus({ root })))();
  if (!s.supported) {
    return {
      ready: false,
      reason: 'unpinned',
      detail:
        s.cause === 'platform'
          ? pdfPlatformUnsupported(`${process.platform}-${process.arch}`)
          : PDF_UPDATE_NEEDED,
      internal: s.reason,
    };
  }
  if (!s.installed || !existsSync(s.executablePath))
    return {
      ready: false,
      reason: 'missing',
      detail: `the verified Chromium ${s.browserVersion} (revision ${s.revision}) is not in ${s.browsersPath} yet`,
      browsersPath: s.browsersPath,
    };
  const bad = o.untrusted?.();
  if (bad) return { ready: false, reason: 'untrusted', detail: bad, browsersPath: s.browsersPath };
  return {
    ready: true,
    executablePath: s.executablePath,
    browsersPath: s.browsersPath,
    browserVersion: s.browserVersion,
  };
}

/** The first `name` on PATH, or null. */
export function onPath(name: string, path = process.env.PATH ?? '', exists = existsSync): string | null {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    if (exists(p)) return p;
  }
  return null;
}

/** The Linux box (bubblewrap and socat) or the macOS box (sandbox-exec with a runner-generated Seatbelt profile). */
export type BoxTools = { bwrap: string; socat: string } | { sandboxExec: string };

/** True for the macOS (Seatbelt) box tools. */
export const seatbeltBox = (t: BoxTools): t is { sandboxExec: string } => 'sandboxExec' in t;

/**
 * The browser box needs Linux with bubblewrap and socat, or macOS with sandbox-exec: the tools, or why the box cannot run
 * here. `exists` is a test hook for the macOS check.
 */
export function browserBoxTools(
  platform: NodeJS.Platform = process.platform,
  find: (name: string) => string | null = (n) => onPath(n),
  exists: (p: string) => boolean = existsSync,
): { ok: true; tools: BoxTools } | { ok: false; reason: string; platform?: 'darwin' } {
  if (platform === 'darwin')
    return macBoxMissing(exists)
      ? {
          ok: false,
          reason: `the Guildwise app's browser on macOS needs ${SANDBOX_EXEC}, which is missing on this computer`,
          platform: 'darwin',
        }
      : { ok: true, tools: { sandboxExec: SANDBOX_EXEC } };
  if (platform !== 'linux')
    return {
      ok: false,
      reason: "the Guildwise app's browser needs Linux (bubblewrap and socat) or macOS (`sandbox-exec`)",
    };
  const bwrap = find('bwrap');
  const socat = find('socat');
  const missing = [bwrap ? null : 'bubblewrap (bwrap)', socat ? null : 'socat'].filter(Boolean);
  if (!bwrap || !socat)
    return {
      ok: false,
      reason: `the Guildwise app's browser needs Linux with bubblewrap and socat; ${missing.join(' and ')} not found on this computer`,
    };
  return { ok: true, tools: { bwrap, socat } };
}

/** Whether the browser tool can serve shifts on this workstation, and with which build and box tools. */
export type BrowserToolStatus =
  | { ready: true; executablePath: string; browsersPath: string; browserVersion?: string; tools: BoxTools }
  | { ready: false; reason: string };

/** Whether the macOS box started (the start probe or the last launch): null while it is unknown or it did start. */
export type BoxStartState = { ok: false; reason: string } | null;

const buildReason = (build: Extract<RunnerBrowserBuild, { ready: false }>): string =>
  build.reason === 'missing'
    ? `${build.detail} (the Guildwise app installs it on start; \`${cliHint('pdf-renderer install')}\` installs it now)`
    : build.detail;

/**
 * Whether the tool can serve shifts. Linux: the first missing prerequisite, as before. macOS: one reason per missing
 * prerequisite (sandbox-exec, Chromium, the box start), joined with '; '. `boxStart` is only passed on macOS.
 */
export function browserToolStatus(
  build: RunnerBrowserBuild,
  box: ReturnType<typeof browserBoxTools>,
  boxStart: BoxStartState = null,
): BrowserToolStatus {
  const mac = box.ok ? seatbeltBox(box.tools) : box.platform === 'darwin';
  if (mac) {
    const reasons = [
      box.ok ? null : box.reason,
      build.ready ? null : buildReason(build),
      boxStart && !boxStart.ok ? `the macOS browser box did not start: ${boxStart.reason}` : null,
    ].filter((r): r is string => r !== null);
    if (reasons.length || !box.ok || !build.ready) return { ready: false, reason: reasons.join('; ') };
    return readyStatus(build, box.tools);
  }
  if (!box.ok) return { ready: false, reason: box.reason };
  if (!build.ready) return { ready: false, reason: buildReason(build) };
  return readyStatus(build, box.tools);
}

function readyStatus(
  build: Extract<RunnerBrowserBuild, { ready: true }>,
  tools: BoxTools,
): BrowserToolStatus {
  return {
    ready: true,
    executablePath: build.executablePath,
    browsersPath: build.browsersPath,
    ...(build.browserVersion ? { browserVersion: build.browserVersion } : {}),
    tools,
  };
}
