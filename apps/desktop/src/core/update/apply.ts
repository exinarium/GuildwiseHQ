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

export function linuxApply(pkg: 'deb' | 'rpm', file: string): ApplyPlan {
  return {
    kind: 'elevate-then-relaunch',
    command:
      pkg === 'deb'
        ? { file: '/usr/bin/apt-get', args: ['install', '-y', '--no-install-recommends', file] }
        : { file: '/usr/bin/dnf', args: ['install', '-y', file] },
  };
}

/** How this Linux app was installed: `dpkg-query` / `rpm -q` for the package, else not managed by a package. */
export const linuxPackageQuery: Record<'deb' | 'rpm', Command> = {
  deb: { file: '/usr/bin/dpkg-query', args: ['-W', '-f', '${Status}', 'guildwise'] },
  rpm: { file: '/usr/bin/rpm', args: ['-q', 'guildwise'] },
};
