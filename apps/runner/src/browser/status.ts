import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import {
  chromiumPlatformPinned,
  type RunnerChromiumStatus,
  runnerChromiumStatus,
} from '../toolchain/playwright.ts';
import type { Platform } from '../toolchain/types.ts';
import { toolchainsRoot } from '../toolchain/user-install.ts';

/** Where the runner's verified Chromium is, or why there is none (the PDF renderer and the browser tool share it). */
export type RunnerBrowserBuild =
  | { ready: true; executablePath: string; browsersPath: string; browserVersion?: string }
  | { ready: false; reason: 'unpinned' | 'missing' | 'untrusted'; detail: string; browsersPath?: string };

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
      detail: chromiumPlatformPinned(process.platform as Platform, process.arch)
        ? `no verified Chromium for this runner: ${s.reason}`
        : `no verified Chromium for this platform (${process.platform}-${process.arch})`,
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

export interface BoxTools {
  bwrap: string;
  socat: string;
}

/** The browser box needs Linux with bubblewrap and socat: the tools, or why the box cannot run here. */
export function browserBoxTools(
  platform: NodeJS.Platform = process.platform,
  find: (name: string) => string | null = (n) => onPath(n),
): { ok: true; tools: BoxTools } | { ok: false; reason: string } {
  if (platform !== 'linux')
    return { ok: false, reason: "the runner's browser needs Linux with bubblewrap and socat" };
  const bwrap = find('bwrap');
  const socat = find('socat');
  const missing = [bwrap ? null : 'bubblewrap (bwrap)', socat ? null : 'socat'].filter(Boolean);
  if (!bwrap || !socat)
    return {
      ok: false,
      reason: `the runner's browser needs Linux with bubblewrap and socat; ${missing.join(' and ')} not found on this workstation`,
    };
  return { ok: true, tools: { bwrap, socat } };
}

/** Whether the browser tool can serve shifts on this workstation, and with which build and box tools. */
export type BrowserToolStatus =
  | { ready: true; executablePath: string; browsersPath: string; browserVersion?: string; tools: BoxTools }
  | { ready: false; reason: string };

export function browserToolStatus(
  build: RunnerBrowserBuild,
  box: ReturnType<typeof browserBoxTools>,
): BrowserToolStatus {
  if (!box.ok) return { ready: false, reason: box.reason };
  if (!build.ready) {
    if (build.reason === 'missing')
      return {
        ready: false,
        reason: `${build.detail} (the runner installs it on start; \`guildwise-runner pdf-renderer install\` installs it now)`,
      };
    return { ready: false, reason: build.detail };
  }
  return {
    ready: true,
    executablePath: build.executablePath,
    browsersPath: build.browsersPath,
    ...(build.browserVersion ? { browserVersion: build.browserVersion } : {}),
    tools: box.tools,
  };
}
