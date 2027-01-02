import type { Command } from '../elevate.ts';

/**
 * How a verified update is installed, per system. Only plans (exact argv) are built here; `src/main` runs them.
 * The only shell string is the fixed macOS swap script, which takes its paths as positional arguments.
 */
export type ApplyPlan =
  /** Windows: the per-user NSIS installer, silent, detached; then the app quits. No UAC. */
  | { kind: 'spawn-and-quit'; command: Command }
  /** macOS: the swap helper waits for this process to end, swaps the bundles and opens the new one. */
  | { kind: 'spawn-and-quit'; command: Command; swap: true }
  /** Linux: one elevated package install (A4a's pkexec), then the app relaunches. */
  | { kind: 'elevate-then-relaunch'; command: Command };

export const MAC_SWAP_SCRIPT = [
  'pid="$1"; cur="$2"; new="$3"; bak="$4"',
  'while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done',
  'rm -rf "$bak" && mv "$cur" "$bak" || exit 1',
  'if mv "$new" "$cur"; then /usr/bin/open "$cur"; else mv "$bak" "$cur"; /usr/bin/open "$cur"; exit 1; fi',
].join('\n');

export function windowsApply(installer: string): ApplyPlan {
  return { kind: 'spawn-and-quit', command: { file: installer, args: ['/S', '--updated', '--force-run'] } };
}

export function macApply(pid: number, current: string, next: string, backup: string): ApplyPlan {
  return {
    kind: 'spawn-and-quit',
    swap: true,
    command: { file: '/bin/sh', args: ['-c', MAC_SWAP_SCRIPT, 'sh', String(pid), current, next, backup] },
  };
}

/**
 * Runs as root. The downloaded package sits in a folder the user can write, so root first copies it into a fresh
 * folder only root can write, checks the signed sha256 and the package name on that copy, and installs the copy.
 * A file swapped after the app's own check is refused here (exit 3 or 4) and nothing is installed.
 */
export const LINUX_INSTALL_SCRIPT = [
  'set -eu',
  'src="$1"; sum="$2"; kind="$3"',
  'd=$(mktemp -d /tmp/guildwise-update.XXXXXXXX)',
  `trap 'rm -rf "$d"' EXIT`,
  'f="$d/guildwise.$kind"',
  'cp -- "$src" "$f"',
  `printf '%s  %s\\n' "$sum" "$f" | sha256sum -c --status - || exit 3`,
  'if [ "$kind" = deb ]; then',
  '  [ "$(dpkg-deb -f "$f" Package)" = guildwise ] || exit 4',
  '  apt-get install -y --no-install-recommends "$f"',
  'else',
  `  [ "$(rpm -qp --qf '%{NAME}' "$f")" = guildwise ] || exit 4`,
  '  dnf install -y "$f"',
  'fi',
].join('\n');

export function linuxApply(pkg: 'deb' | 'rpm', file: string, sha256: string): ApplyPlan {
  return {
    kind: 'elevate-then-relaunch',
    command: { file: '/bin/sh', args: ['-c', LINUX_INSTALL_SCRIPT, 'sh', file, sha256, pkg] },
  };
}

/** How this Linux app was installed: `dpkg-query` / `rpm -q` for the package, else not managed by a package. */
export const linuxPackageQuery: Record<'deb' | 'rpm', Command> = {
  deb: { file: '/usr/bin/dpkg-query', args: ['-W', '-f', '${Status}', 'guildwise'] },
  rpm: { file: '/usr/bin/rpm', args: ['-q', 'guildwise'] },
};

/**
 * deb, rpm, or null when the app was not installed by a package (then it does not update itself): `dpkg-query` must
 * report the package installed, else `rpm -q` must know it. A missing tool counts as no.
 */
export async function detectLinuxPackage(
  run: (cmd: Command) => Promise<{ code: number; stdout: string }>,
): Promise<'deb' | 'rpm' | null> {
  for (const kind of ['deb', 'rpm'] as const) {
    try {
      const r = await run(linuxPackageQuery[kind]);
      if (r.code === 0 && (kind === 'rpm' || r.stdout.includes('install ok installed'))) return kind;
    } catch {
      // not this package manager
    }
  }
  return null;
}
