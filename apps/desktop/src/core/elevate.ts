/**
 * One elevated process per Fix, Fix all, install or service action: pkexec on Linux, the macOS authorization dialog
 * through osascript, UAC on Windows. No shell string is built on Linux or Windows; on macOS the command is quoted for
 * `do shell script` with POSIX single quotes.
 */
export type OsKind = 'linux' | 'darwin' | 'win32';

export interface Command {
  file: string;
  args: string[];
}

export type Elevated =
  | { ok: true; stdout: string }
  /** `stdout`: what the process printed before it failed (per-fix result lines), when the system passes it on. */
  | { ok: false; reason: 'refused' | 'failed'; detail: string; stdout?: string };

/** The runner's own WSL distribution on Windows (windows.ps1 `$DedicatedDistro`). */
export const WSL_DISTRO = 'guildwise-runner';

/**
 * Windows: the runner and guildwise-admin live inside the runner's WSL distribution, where `wsl.exe -u root` needs no
 * prompt (the same as design 4.7 for the service). The admin tool runs there, with its output on the app's pipe.
 */
export function wslRootCommand(cmd: Command, distro = WSL_DISTRO): Command {
  return { file: 'wsl.exe', args: ['-d', distro, '-u', 'root', '--', cmd.file, ...cmd.args] };
}

/** POSIX single-quote one argument. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell single-quote one argument. */
export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** The process that asks the system prompt once and runs `cmd` with administrator rights. */
export function elevatedCommand(os: OsKind, cmd: Command, prompt: string): Command {
  if (!cmd.file.startsWith('/') && os !== 'win32') throw new Error('elevate needs an absolute path');
  if (os === 'linux') return { file: 'pkexec', args: [cmd.file, ...cmd.args] };
  if (os === 'darwin') {
    const shell = [cmd.file, ...cmd.args].map(shQuote).join(' ');
    return {
      file: '/usr/bin/osascript',
      args: [
        '-e',
        'on run argv',
        '-e',
        'do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges',
        '-e',
        'end run',
        '--',
        shell,
        prompt,
      ],
    };
  }
  const argList = cmd.args.length ? ` -ArgumentList ${cmd.args.map(psQuote).join(',')}` : '';
  return {
    file: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$p = Start-Process -FilePath ${psQuote(cmd.file)}${argList} -Verb RunAs -Wait -PassThru; exit $p.ExitCode`,
    ],
  };
}

/** Maps how the elevated process ended to ran / refused (prompt dismissed or not allowed) / failed. */
export function elevationOutcome(
  os: OsKind,
  r: { exitCode: number | null; stdout: string; stderr: string },
): Elevated {
  if (r.exitCode === 0) return { ok: true, stdout: r.stdout };
  const refused =
    (os === 'linux' && (r.exitCode === 126 || r.exitCode === 127)) ||
    (os === 'darwin' && /\(-128\)/.test(r.stderr)) ||
    (os === 'win32' && /canceled by the user|cancelled by the user|\b1223\b/i.test(r.stderr));
  if (refused) return { ok: false, reason: 'refused', detail: '' };
  return failedOutcome(r);
}

function failedOutcome(r: { stdout: string; stderr: string }): Elevated {
  const last = r.stderr.trim().split('\n').pop()?.trim() ?? '';
  return { ok: false, reason: 'failed', detail: last.slice(0, 600), stdout: r.stdout };
}

export type Spawn = (cmd: Command) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

export async function elevate(os: OsKind, spawn: Spawn, cmd: Command, prompt: string): Promise<Elevated> {
  return elevationOutcome(os, await spawn(elevatedCommand(os, cmd, prompt)));
}

/**
 * Runs a command with administrator rights: ONE system prompt on Linux and macOS (and for the Windows installer);
 * guildwise-admin on Windows runs inside the runner's WSL distribution as root with no prompt, so it is never refused.
 */
export async function privileged(
  os: OsKind,
  spawn: Spawn,
  cmd: Command,
  prompt: string,
  adminTool: string,
  distro = WSL_DISTRO,
): Promise<Elevated> {
  if (os === 'win32' && cmd.file === adminTool) {
    const r = await spawn(wslRootCommand(cmd, distro));
    return r.exitCode === 0 ? { ok: true, stdout: r.stdout } : failedOutcome(r);
  }
  return elevate(os, spawn, cmd, prompt);
}
