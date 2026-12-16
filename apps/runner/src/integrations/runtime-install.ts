import { existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { InstallableRuntime } from '@aom/shared';
import { CODEX_VERIFIED_VERSION } from '../adapters/codex.ts';
import type { Executor } from '../toolchain/exec.ts';

/**
 * Installs a missing AI runtime for the runner user, from the app (`integration.install`). The same route as the terminal
 * installer: `npm install -g --prefix <runner home>/.local <package>` with the Node the runner runs on, as the runner
 * user. `<runner home>/.local/bin` is first on the runner's PATH. Never under the toolchains root (agents can write there).
 */

export const RUNTIME_PACKAGES: Record<InstallableRuntime, string> = {
  'claude-code': '@anthropic-ai/claude-code',
  codex: '@openai/codex',
};

/**
 * The exact versions installed. Codex: the version the runner was verified with. Claude Code: unpinned, exactly as the
 * terminal installer installs it (it updates itself).
 */
export const RUNTIME_PINS: Record<InstallableRuntime, string | undefined> = {
  'claude-code': undefined,
  codex: CODEX_VERIFIED_VERSION,
};

export const RUNTIME_BINS: Record<InstallableRuntime, string> = { 'claude-code': 'claude', codex: 'codex' };
export const RUNTIME_LABELS: Record<InstallableRuntime, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
};

export const INSTALL_TIMEOUT_MS = 10 * 60_000;

export interface InstallDeps {
  exec: Executor;
  /** The runner user's home (its passwd home, not a sandbox HOME). */
  home: string;
  /** The Node the runner runs on (`process.execPath`); npm is next to it. */
  nodePath: string;
  /** Folders the program may never be installed under (the toolchains root). */
  forbiddenRoots: string[];
  exists?: (p: string) => boolean;
}

export type InstallResult = { ok: true; bin: string } | { ok: false; reason: string };

/** The manual command, for the failed state (the old way). */
export function manualInstallCommand(kind: InstallableRuntime): string {
  const pin = RUNTIME_PINS[kind];
  return `npm install -g --prefix ~/.local ${RUNTIME_PACKAGES[kind]}${pin ? `@${pin}` : ''}`;
}

const under = (p: string, root: string): boolean => {
  const a = resolve(p);
  const b = resolve(root);
  return a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`);
};

/** One short sentence for an npm failure: never the raw output (it may name paths or tokens of a registry). */
export function installFailureReason(r: { exitCode: number; stderr: string; timedOut?: boolean }): string {
  const e = r.stderr;
  if (r.timedOut) return 'The install took longer than 10 minutes and was stopped.';
  if (r.exitCode === 127) return 'npm was not found next to the runner.';
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network/i.test(e))
    return 'The package registry could not be reached. Check the internet connection.';
  if (/ENOSPC/i.test(e)) return 'The disk is full.';
  if (/EACCES|EPERM/i.test(e)) return 'The runner may not write to its install folder.';
  if (/E404|ETARGET|notarget/i.test(e)) return 'The package version was not found in the registry.';
  return 'npm could not install the package.';
}

let busy = false;

/** Installs `kind` (one install at a time). Never throws. */
export async function installRuntime(kind: InstallableRuntime, deps: InstallDeps): Promise<InstallResult> {
  if (busy) return { ok: false, reason: 'Another install is running. Try again when it has finished.' };
  const prefix = join(deps.home, '.local');
  if (deps.forbiddenRoots.some((r) => under(prefix, r)))
    return { ok: false, reason: 'The install folder is inside a folder agents can write to.' };
  const npm = join(dirname(deps.nodePath), 'npm');
  const exists = deps.exists ?? existsSync;
  const pin = RUNTIME_PINS[kind];
  const spec = `${RUNTIME_PACKAGES[kind]}${pin ? `@${pin}` : ''}`;
  busy = true;
  try {
    const r = await deps.exec.run(npm, ['install', '-g', '--prefix', prefix, spec], {
      timeoutMs: INSTALL_TIMEOUT_MS,
      exactEnv: true,
      env: { PATH: `${dirname(deps.nodePath)}:/usr/bin:/bin`, HOME: deps.home },
      needsDns: true,
    });
    if (r.exitCode !== 0 || r.timedOut) return { ok: false, reason: installFailureReason(r) };
    const bin = join(prefix, 'bin', RUNTIME_BINS[kind]);
    if (!exists(bin))
      return { ok: false, reason: 'npm finished, but the program was not where it should be.' };
    return { ok: true, bin };
  } catch {
    return { ok: false, reason: 'npm could not install the package.' };
  } finally {
    busy = false;
  }
}
