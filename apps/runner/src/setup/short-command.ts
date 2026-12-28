import { closeSync, constants, lstatSync, openSync, readFileSync, readSync, type Stats } from 'node:fs';
import { currentUser, isDedicatedUser } from './admin-command.ts';

/**
 * The short command of a dedicated runner: the installer (`guildwise-admin command install`) places a root-owned
 * `/usr/local/bin/<runner user>` wrapper that runs the runner program as that user. The runner reads it without any new
 * rights (the folder and the file are world-readable) to tell whether the short form of its commands works here.
 */

export const SHORT_COMMAND_DIR = '/usr/local/bin';

/**
 * `# guildwise-runner-command v<n> user=<user>`: the line that marks the installer's command. Same rule as
 * guildwise-admin's SHORT_COMMAND_MARKER_RE (a test keeps the two equal: the admin tool imports nothing). A later wrapper
 * raises `v<n>`; every reader accepts any `n`.
 */
export const SHORT_COMMAND_MARKER_RE = /^# guildwise-runner-command v[0-9]+ user=([a-z_][a-z0-9_-]{0,31})$/m;

/** The marker is in the first lines: only this much of the file is read. */
const HEAD_BYTES = 4096;

/** The short command of a dedicated runner user (`guildwise-runner`, `guildwise-runner-uat`); null for a person. */
export function shortCommandName(username: string): string | null {
  return isDedicatedUser(username) ? username : null;
}

/** `/usr/local/bin/<runner user>` for a dedicated runner user; null for a person. */
export function shortCommandPath(username: string): string | null {
  const name = shortCommandName(username);
  return name ? `${SHORT_COMMAND_DIR}/${name}` : null;
}

export interface ShortCommandDeps {
  lstat: (path: string) => Pick<Stats, 'isFile' | 'uid' | 'mode'> | undefined;
  readFile: (path: string) => string;
  platform: NodeJS.Platform;
  /** Inside WSL on a Windows computer (the commands there go through wsl.exe). */
  wsl: boolean;
}

function readOsRelease(): string {
  try {
    return readFileSync('/proc/sys/kernel/osrelease', 'utf8');
  } catch {
    return '';
  }
}

function defaultDeps(): ShortCommandDeps {
  return {
    lstat: (p) => lstatSync(p, { throwIfNoEntry: false }),
    readFile: (p) => {
      const fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const buf = Buffer.alloc(HEAD_BYTES);
        return buf.subarray(0, readSync(fd, buf, 0, HEAD_BYTES, 0)).toString('utf8');
      } finally {
        closeSync(fd);
      }
    },
    platform: process.platform,
    wsl:
      process.platform === 'linux' &&
      (!!process.env.WSL_DISTRO_NAME || /microsoft|wsl/i.test(readOsRelease())),
  };
}

/**
 * True when the installer's command for this runner is in place: a regular file (not a link), owned by root, not
 * writable by group or others, with a marker line that names this user. Linux and macOS only (false on Windows and
 * inside WSL).
 */
export function shortCommandInPlace(
  username: string = currentUser(),
  deps: Partial<ShortCommandDeps> = {},
): boolean {
  const d = { ...defaultDeps(), ...deps };
  if (d.platform !== 'linux' && d.platform !== 'darwin') return false;
  if (d.wsl) return false;
  const path = shortCommandPath(username);
  if (!path) return false;
  try {
    const st = d.lstat(path);
    if (!st || !st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
    const m = SHORT_COMMAND_MARKER_RE.exec(d.readFile(path).slice(0, HEAD_BYTES));
    return m?.[1] === username;
  } catch {
    return false;
  }
}
