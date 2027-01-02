import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, relative, resolve, sep } from 'node:path';
import { isScanSecretFileName } from '../adapters/read-only-dirs.ts';
import { HOME_SECRET_ENTRIES } from '../devops/home-secrets.ts';
import { underRoot } from '../fs-safe.ts';

/**
 * GWP-652: `aom file read|list`, the read-only file access of a session whose shell runs only aom (the Codex CEO read box).
 * It runs inside the runner's box, so the box's masks (secret files as `/dev/null`, no real home, read-only binds) apply to
 * every read; the rules here are a second layer. It only opens files for reading and lists folders: nothing is written.
 */

/** A file larger than this is not read at all. */
export const FILE_READ_MAX_BYTES = 4 * 1024 * 1024;
/** At most this many lines per call (`--lines` is capped here). */
export const FILE_READ_MAX_LINES = 250;
/** At most this much text per call, whole lines (a single longer line is cut and marked). */
export const FILE_READ_WINDOW_BYTES = 16 * 1024;
/** At most this many entries per listing. */
export const FILE_LIST_MAX = 500;
/** A NUL byte in this many first bytes makes the file binary. */
const BINARY_SNIFF_BYTES = 8 * 1024;

/** The runner's answer to `file.roots` for a session that may not use `aom file` (the CLI turns it into exit 2). */
export const FILE_ROOTS_UNAVAILABLE =
  'aom file is available only in a Codex CEO read box, where the shell runs only aom; use your file tools';

export const FILE_USAGE =
  'usage: aom file read <path> [--from <line>] [--lines <1-250>] | aom file list [<dir>]';

export type Resolved = { ok: true; real: string; root: string } | { ok: false; reason: string };

interface Root {
  given: string;
  real: string;
}

/** The roots that exist in this box, each with its real path. */
function realRoots(roots: readonly string[]): Root[] {
  const out: Root[] = [];
  for (const r of roots) {
    const given = resolve(r);
    try {
      out.push({ given, real: realpathSync(given) });
    } catch {
      // not opened in this box: nothing under it can be read
    }
  }
  return out;
}

const SIGN_IN_ENTRIES: readonly { entry: string; parts: RegExp[] }[] = HOME_SECRET_ENTRIES.map((entry) => ({
  entry,
  parts: entry
    .split('/')
    .map((seg) => new RegExp(`^${seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)),
}));

/** The sign-in entry that a consecutive run of `segs` matches, or null. */
function signInEntry(segs: readonly string[]): string | null {
  for (const { entry, parts } of SIGN_IN_ENTRIES)
    for (let i = 0; i + parts.length <= segs.length; i++)
      if (parts.every((re, k) => re.test(segs[i + k] as string))) return entry;
  return null;
}

const segmentsOf = (p: string): string[] => p.split(sep).filter(Boolean);

/**
 * The name rules, on the path below its root and on the whole path: a secret file name (the list the box masks with), a
 * sign-in or credential folder or file, a repository's `.git/config` (a remote may carry a token). Null when none applies.
 */
export function nameRefusal(path: string, root: string, shown: string = path): string | null {
  if (isScanSecretFileName(basename(path)))
    return `${shown} is a secret file (.env, keys, certificates): not read`;
  const below = segmentsOf(relative(root, path));
  const entry = signInEntry(below) ?? signInEntry(segmentsOf(path));
  if (entry) return `${shown} is inside a sign-in or credential folder (${entry}): not read`;
  const segs = segmentsOf(path);
  const last = segs.at(-1);
  if (segs.at(-2) === '.git' && (last === 'config' || last === 'config.worktree'))
    return `${shown} may hold a remote with a token: not read`;
  return null;
}

/**
 * Where `arg` really is, if this session may read it: lexically inside a root (a `..` that climbs out is refused), then its
 * real location inside a root's real path (a link anywhere on the way that leads out is refused), and no name rule on either.
 */
export function resolveReadable(arg: string, cwd: string, roots: readonly string[]): Resolved {
  const rs = realRoots(roots);
  const abs = resolve(cwd, arg);
  const lexical = rs.find((r) => underRoot(abs, r.given) || underRoot(abs, r.real));
  if (!lexical)
    return { ok: false, reason: `${arg} is outside the folders this shift may read (${roots.join(', ')})` };
  const first = nameRefusal(abs, underRoot(abs, lexical.given) ? lexical.given : lexical.real, arg);
  if (first) return { ok: false, reason: first };
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return { ok: false, reason: `${arg} does not exist (or is not opened in this box)` };
  }
  const root = rs.find((r) => underRoot(real, r.real));
  if (!root)
    return {
      ok: false,
      reason: `${arg} leads outside the folders this shift may read (its real location is ${real})`,
    };
  const second = nameRefusal(real, root.real, arg);
  if (second) return { ok: false, reason: second };
  return { ok: true, real, root: root.real };
}

const hidden = (p: string): string => `${p} is hidden in this box (a secret or sign-in file): not read`;

/** Shell-safe enough to paste back: quoted when it holds anything but plain path characters. */
const shownArg = (p: string): string => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/** Cuts `s` to at most `max` UTF-8 bytes on a character boundary. */
function cutBytes(s: string, max: number): string {
  let out = s.slice(0, max);
  while (Buffer.byteLength(out) > max) out = out.slice(0, -1);
  return out;
}

/**
 * One window of a file, `cat -n` style: a header with the real path and the lines shown, then the numbered lines, then a
 * trailer naming the next `--from` when the file goes on. Refused: anything `resolveReadable` refuses, a folder, a masked or
 * other non-regular file, a file above `FILE_READ_MAX_BYTES`, a binary file. Never puts file content in an error.
 */
export function readWindow(
  arg: string,
  cwd: string,
  roots: readonly string[],
  o: { from: number; lines: number },
): { text: string } | { error: string } {
  const r = resolveReadable(arg, cwd, roots);
  if (!r.ok) return { error: r.reason };
  let fd: number;
  try {
    fd = openSync(r.real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { error: `${arg} could not be opened for reading` };
  }
  try {
    // the opened file is the checked one (a link swapped in between is caught here)
    if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
      let viaFd: string | undefined;
      try {
        viaFd = readlinkSync(`/proc/self/fd/${fd}`);
      } catch {
        viaFd = undefined;
      }
      if (viaFd !== undefined && viaFd !== r.real)
        return { error: `${arg} changed while it was being opened` };
    }
    const st = fstatSync(fd);
    if (st.isDirectory()) return { error: `${arg} is a folder: use aom file list` };
    // the box masks a secret file with /dev/null (a character device)
    if (st.isCharacterDevice()) return { error: hidden(arg) };
    if (!st.isFile()) return { error: `${arg} is not a regular file: not read` };
    if (st.size > FILE_READ_MAX_BYTES)
      return {
        error: `${arg} is ${(st.size / (1024 * 1024)).toFixed(1)} MiB, above the ${FILE_READ_MAX_BYTES / (1024 * 1024)} MiB read limit of aom file read: not read`,
      };
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) {
      const got = readSync(fd, buf, n, st.size - n, n);
      if (got === 0) break;
      n += got;
    }
    const data = buf.subarray(0, n);
    if (data.subarray(0, BINARY_SNIFF_BYTES).includes(0))
      return { error: `${arg} is a binary file: not shown` };
    const text = data.toString('utf8');
    const all = text.split('\n');
    if (text.endsWith('\n')) all.pop();
    const total = text.length === 0 ? 0 : all.length;
    if (total === 0) return { text: `== ${r.real} (empty) ==\n` };
    if (o.from > total) return { error: `${arg} has ${total} lines: --from ${o.from} is past the end` };
    const body: string[] = [];
    let bytes = 0;
    let last = o.from - 1;
    for (let i = o.from - 1; i < total && body.length < o.lines; i++) {
      let line = `${String(i + 1).padStart(6)}\t${all[i]}\n`;
      const size = Buffer.byteLength(line);
      if (bytes + size > FILE_READ_WINDOW_BYTES) {
        if (body.length > 0) break;
        // one line longer than the whole window: cut it and say so
        line = `${cutBytes(line.slice(0, -1), FILE_READ_WINDOW_BYTES - 64)} … (line cut)\n`;
      }
      body.push(line);
      bytes += Buffer.byteLength(line);
      last = i + 1;
    }
    const head = `== ${r.real} (lines ${o.from}-${last} of ${total}) ==\n`;
    const trailer =
      last < total
        ? `… truncated: lines ${o.from}-${last} of ${total} shown; continue with: aom file read ${shownArg(r.real)} --from ${last + 1}\n`
        : '';
    return { text: head + body.join('') + trailer };
  } catch {
    return { error: `${arg} could not be read` };
  } finally {
    closeSync(fd);
  }
}

/**
 * The entries of a folder, folders first, then by name: `/` after a folder, `@` after a link, ` [not readable]` after a name
 * the rules refuse (nothing below it is read). No argument: the roots. At most `FILE_LIST_MAX` entries.
 */
export function listDir(
  arg: string | undefined,
  cwd: string,
  roots: readonly string[],
): { text: string } | { error: string } {
  if (arg === undefined) {
    const rs = realRoots(roots);
    return { text: `${rs.map((r) => `${r.given}/`).join('\n')}\n` };
  }
  const r = resolveReadable(arg, cwd, roots);
  if (!r.ok) return { error: r.reason };
  let isDir: boolean;
  try {
    isDir = statSync(r.real).isDirectory();
  } catch {
    return { error: `${arg} does not exist (or is not opened in this box)` };
  }
  if (!isDir) return { error: `${arg} is a file: use aom file read` };
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(r.real, { withFileTypes: true });
  } catch {
    return { error: `${arg} could not be listed` };
  }
  entries.sort((a, b) =>
    a.isDirectory() !== b.isDirectory()
      ? a.isDirectory()
        ? -1
        : 1
      : a.name < b.name
        ? -1
        : a.name > b.name
          ? 1
          : 0,
  );
  const lines = entries.slice(0, FILE_LIST_MAX).map((e) => {
    const full = resolve(r.real, e.name);
    const refused = nameRefusal(full, r.root) !== null || e.isCharacterDevice();
    const suffix = e.isSymbolicLink() ? '@' : e.isDirectory() ? '/' : '';
    return `${e.name}${suffix}${refused ? ' [not readable]' : ''}`;
  });
  const more = entries.length - FILE_LIST_MAX;
  return {
    text: `== ${r.real}/ (${entries.length} entries) ==\n${lines.join('\n')}${lines.length ? '\n' : ''}${more > 0 ? `… ${more} more entries not shown\n` : ''}`,
  };
}
