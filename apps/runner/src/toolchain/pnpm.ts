import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PNPM_ADVISORY, PNPM_VERSION } from './pins.ts';
import type { Platform } from './types.ts';
import { versionAtLeast } from './version.ts';

/**
 * pnpm's version policy (GHSA-jg5c-8mvg-5wph): which version Guildwise installs, which found versions it refuses, and
 * the repair of a vulnerable pnpm in the tool folder. Pure apart from reading `package.json` files; it imports nothing
 * from `ensure.ts`.
 */

/**
 * pnpm never fetches and runs the version a repository's `packageManager` names: the workstation pnpm is the checked
 * one, and a repository pin (12.8.1 in another project) must not bring a vulnerable or unchecked pnpm back. pnpm 12
 * reads `pmOnFail`; older 11/12 releases read `manage-package-manager-versions`.
 */
export const PNPM_NO_SWITCH_ENV: Readonly<Record<string, string>> = Object.freeze({
  pnpm_config_pm_on_fail: 'ignore',
  pnpm_config_manage_package_manager_versions: 'false',
});

/** The four names pnpm 12 installs; all run the same binary (`pnpx` and `pnx` mean `dlx` by name). */
export const PNPM_BINS = ['pnpm', 'pn', 'pnpx', 'pnx'] as const;

/** pnpm 12.0.0 up to 12.9.x. */
export function pnpmVulnerable(v: string): boolean {
  return versionAtLeast(v, PNPM_ADVISORY.from) && !versionAtLeast(v, PNPM_ADVISORY.fixed);
}

export const pnpmRefusal = (v: string): string =>
  `pnpm ${v} has a known vulnerability (${PNPM_ADVISORY.id}, pnpm 12.0.0 to 12.9.x); Guildwise needs ${PNPM_ADVISORY.fixed} or newer`;

const FULL = /^\d+\.\d+\.\d+$/;

/** The minimum a found pnpm must meet: the repository's pin, raised to the fixed release when the pin is vulnerable. */
export function pnpmMinVersion(pin?: string): string | undefined {
  if (!pin) return undefined;
  return FULL.test(pin) && pnpmVulnerable(pin) ? PNPM_ADVISORY.fixed : pin;
}

/**
 * The version Guildwise installs for a repository pin: the exact pin when it is safe, else `PNPM_VERSION`. A partial pin
 * (`12`, `12.30`) gets `PNPM_VERSION` when that matches it; otherwise `refusal` says why nothing is installed.
 */
export function pnpmInstallVersion(pin?: string): { version: string; note?: string; refusal?: string } {
  if (!pin) return { version: PNPM_VERSION };
  if (FULL.test(pin)) {
    if (!pnpmVulnerable(pin)) return { version: pin };
    return {
      version: PNPM_VERSION,
      note: `the repository pins pnpm ${pin}, which has a known vulnerability (${PNPM_ADVISORY.id}); installing ${PNPM_VERSION} instead`,
    };
  }
  const have = PNPM_VERSION.split('.');
  const matches = pin.split('.').every((s, i) => s === have[i]);
  if (matches && versionAtLeast(PNPM_VERSION, pin)) return { version: PNPM_VERSION };
  return { version: PNPM_VERSION, refusal: 'pin a full pnpm version in packageManager (pnpm@x.y.z)' };
}

/**
 * The version of the pnpm a link or file runs, from the nearest `package.json` named `pnpm` or `@pnpm/exe.*` beside
 * its real path (at most three folders up). Never runs it. Null when it is not there or no such file is found.
 */
export function pnpmVersionAt(binPath: string): string | null {
  let dir: string;
  try {
    dir = dirname(realpathSync(binPath));
  } catch {
    return null;
  }
  for (let i = 0; i <= 3; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      if (
        typeof pkg.version === 'string' &&
        (pkg.name === 'pnpm' || (typeof pkg.name === 'string' && pkg.name.startsWith('@pnpm/exe.')))
      )
        return pkg.version;
    } catch {
      // no package.json here: one folder up
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** The `@pnpm/exe.<target>` package for this computer (glibc only, as for the other tools); null when there is none. */
export function pnpmExeTarget(platform: Platform, arch: string): string | null {
  if (platform !== 'linux' && platform !== 'darwin') return null;
  if (arch !== 'x64' && arch !== 'arm64') return null;
  return `${platform}-${arch}`;
}

/** The vulnerable pnpm links in `<root>/bin`: name and version. */
export function vulnerablePnpmLinks(root: string): Array<{ name: string; version: string }> {
  const out: Array<{ name: string; version: string }> = [];
  for (const name of PNPM_BINS) {
    const v = pnpmVersionAt(join(root, 'bin', name));
    if (v && pnpmVulnerable(v)) out.push({ name, version: v });
  }
  return out;
}

/**
 * The doctor's pnpm line: the tool folder's pnpm and its version, not ok when it is vulnerable. No line when Guildwise
 * has not installed pnpm.
 */
export function pnpmDoctorLines(root: string): Array<{ ok: boolean; name: string; detail: string }> {
  const link = join(root, 'bin', 'pnpm');
  const v = pnpmVersionAt(link);
  const bad = vulnerablePnpmLinks(root)[0];
  if (bad)
    return [
      {
        ok: false,
        name: 'pnpm',
        detail: `${join(root, 'bin', bad.name)}: ${pnpmRefusal(bad.version)}; the runner replaces it with a checked download at its next start (tool downloads must be allowed), or check the environment again on the Desk`,
      },
    ];
  return v ? [{ ok: true, name: 'pnpm', detail: `${link} ${v}` }] : [];
}

export interface PnpmRepairDeps {
  root: string;
  /** An install or run is going on: try again at the next tick. */
  busy?: () => boolean;
  /** The checked install of the `node-pnpm` tool (env.ensure, tools only). */
  ensure: () => Promise<{ status: string; version?: string; detail?: string } | undefined>;
  log: { info(l: string): void; warn(l: string): void };
  /** Messages already warned in this process (each is warned once). */
  warned: Set<string>;
}

/**
 * Replaces a vulnerable pnpm in the tool folder through the checked install. The old links stay until the verified
 * download is in place; a failure is warned once per reason. Returns whether a vulnerable pnpm is still linked.
 */
export async function repairVulnerablePnpm(deps: PnpmRepairDeps): Promise<boolean> {
  const bad = vulnerablePnpmLinks(deps.root);
  const first = bad[0];
  if (!first) return false;
  if (deps.busy?.()) return true;
  const warnOnce = (msg: string): void => {
    if (deps.warned.has(msg)) return;
    deps.warned.add(msg);
    deps.log.warn(msg);
  };
  const t = await deps
    .ensure()
    .catch((err: unknown): { status: string; version?: string; detail?: string } => ({
      status: 'failed',
      detail: err instanceof Error ? err.message : String(err),
    }));
  const still = vulnerablePnpmLinks(deps.root);
  if (t && (t.status === 'installed' || t.status === 'ok') && !still.length) {
    deps.log.info(
      `pnpm: replaced ${first.version} with ${t.version ?? PNPM_VERSION} (checksum-verified download)`,
    );
    return false;
  }
  const reason =
    t?.status === 'needs_access'
      ? `${t.detail ?? 'tool downloads wait for a yes on this computer'}: check the environment again on the Desk`
      : (t?.detail ?? 'no report');
  warnOnce(
    `${pnpmRefusal(first.version)}. pnpm upgrade failed: ${reason}; pnpm ${first.version} stays in use until the verified download succeeds`,
  );
  return still.length > 0;
}
