import type { Command } from './elevate.ts';
import type { WinAdminOutcome } from './windows-setup.ts';

/**
 * The one elevated step of Windows setup: `Guildwise.exe --admin fix <ids…>`. Only the two Windows fix ids are allowed,
 * each mapped to fixed commands (no shell, nothing from the caller). The process exits with:
 * 0 done, 3010 restart needed, 20 a feature failed, 21 the WSL package failed, 64 bad arguments.
 */
export const WINDOWS_ADMIN_FIXES = ['turn-on-windows-feature', 'install-wsl2'] as const;
export type WindowsAdminFix = (typeof WINDOWS_ADMIN_FIXES)[number];

export const ADMIN_EXIT = { done: 0, restart: 3010, feature: 20, wsl: 21, usage: 64 } as const;

export function isWindowsAdminFix(id: string): id is WindowsAdminFix {
  return (WINDOWS_ADMIN_FIXES as readonly string[]).includes(id);
}

/** The Windows folder (`%SystemRoot%`) when it is a plain drive path, otherwise `C:\Windows`. */
export function windowsDir(systemRoot: string | undefined): string {
  return systemRoot && /^[A-Za-z]:\\[^"<>|*?\r\n]*$/.test(systemRoot)
    ? systemRoot.replace(/\\+$/, '')
    : 'C:\\Windows';
}

/** The commands one fix id runs, elevated: by full System32 path, never found through PATH. */
export function windowsAdminSteps(id: WindowsAdminFix, winDir = 'C:\\Windows'): Command[] {
  const sys32 = `${winDir}\\System32`;
  if (id === 'turn-on-windows-feature')
    return ['VirtualMachinePlatform', 'Microsoft-Windows-Subsystem-Linux'].map((f) => ({
      file: `${sys32}\\dism.exe`,
      args: ['/online', '/enable-feature', `/featurename:${f}`, '/all', '/norestart'],
    }));
  return [{ file: `${sys32}\\wsl.exe`, args: ['--install', '--no-distribution'] }];
}

/** The ids of `--admin fix <ids…>`, or null when any argument is not allowed (exit 64). */
export function parseAdminArgs(argv: readonly string[]): WindowsAdminFix[] | null {
  const at = argv.indexOf('--admin');
  if (at < 0 || argv[at + 1] !== 'fix') return null;
  const ids = argv.slice(at + 2).filter((a) => !a.startsWith('--'));
  if (ids.length === 0 || !ids.every(isWindowsAdminFix)) return null;
  return [...new Set(ids)] as WindowsAdminFix[];
}

/** The exit code of the elevated process for the exit codes of its steps (dism: 3010 = restart needed). */
export function adminExitCode(results: { id: WindowsAdminFix; code: number }[]): number {
  let restart = false;
  for (const r of results) {
    if (r.code === 3010 || (r.id === 'install-wsl2' && r.code === 1641)) restart = true;
    else if (r.code !== 0) return r.id === 'install-wsl2' ? ADMIN_EXIT.wsl : ADMIN_EXIT.feature;
  }
  return restart ? ADMIN_EXIT.restart : ADMIN_EXIT.done;
}

/**
 * What the person sees for the elevated process's result: the raw exit code, or refused when Windows said the person
 * answered No (the wrapper's stderr says "canceled by the user" or error 1223).
 */
export function windowsAdminOutcome(r: { code: number | null; stderr: string }): WinAdminOutcome {
  if (/canceled by the user|cancelled by the user|\b1223\b/i.test(r.stderr)) return 'refused';
  if (r.code === ADMIN_EXIT.done) return 'done';
  if (r.code === ADMIN_EXIT.restart) return 'restart';
  return 'failed';
}

/** The elevated command the app asks Windows for: the app itself in its headless --admin mode. */
export function adminFixCommand(exePath: string, ids: readonly WindowsAdminFix[]): Command {
  return { file: exePath, args: ['--admin', 'fix', ...ids] };
}

export type AdminSpawn = (
  cmd: Command,
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

/**
 * The headless elevated process (`Guildwise.exe --admin fix <ids…>`): runs the fixed steps of each allowed id and
 * returns the exit code for the app (0, 3010, 20, 21 or 64). It opens no window and reads nothing but its argv.
 */
export async function runAdminFix(
  argv: readonly string[],
  spawn: AdminSpawn,
  winDir = 'C:\\Windows',
): Promise<number> {
  const ids = parseAdminArgs(argv);
  if (!ids) return ADMIN_EXIT.usage;
  const results: { id: WindowsAdminFix; code: number }[] = [];
  // the features first: the WSL package needs them, and a failed feature stops before the package
  const order = WINDOWS_ADMIN_FIXES.filter((id) => ids.includes(id));
  for (const id of order) {
    for (const step of windowsAdminSteps(id, winDir)) {
      const r = await spawn(step);
      const code = r.exitCode ?? 1;
      results.push({ id, code });
      if (code !== 0 && code !== 3010 && !(id === 'install-wsl2' && code === 1641))
        return adminExitCode(results);
    }
  }
  return adminExitCode(results);
}

/** Asks Windows once (UAC) to run the app's own --admin fix, and reads the raw exit code (not elevationOutcome). */
export async function elevateWindowsAdmin(
  exePath: string,
  ids: readonly WindowsAdminFix[],
  spawn: AdminSpawn,
  elevated: (cmd: Command) => Command,
): Promise<WinAdminOutcome> {
  const r = await spawn(elevated(adminFixCommand(exePath, ids)));
  return windowsAdminOutcome({ code: r.exitCode, stderr: r.stderr });
}

/** Is this process the headless elevated helper? Checked before anything else in the main process starts. */
export function isAdminStart(argv: readonly string[]): boolean {
  return argv.includes('--admin');
}

/** On Windows, which of a plan's admin fixes go to the one elevated --admin fix and which go to WSL root. */
export function splitWindowsAdmin(ids: readonly string[]): {
  elevated: WindowsAdminFix[];
  wslRoot: string[];
} {
  return {
    elevated: ids.filter(isWindowsAdminFix),
    wslRoot: ids.filter((id) => !isWindowsAdminFix(id)),
  };
}
