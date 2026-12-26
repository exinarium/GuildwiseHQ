import { spawnSync } from 'node:child_process';

/**
 * macOS process listings (`ps -A -ww -E -o <columns>,command=`): the one parser of them, used by the machine load sample
 * (checks/machine-load.ts), the shift-end sweep (shift-procs.ts) and the start-up sweep of leftover sessions
 * (orphans.ts). With `-E` the environment of a process of the same user follows its arguments in the command column,
 * space separated with no delimiter (other users' processes show none).
 */

/** The columns of the shift-end sweep listing. */
export const PS_ENV_COLUMNS = 'pid=,ppid=,command=';
/** The columns of the start-up sweep listing (the owner's uid too). */
export const PS_ENV_UID_COLUMNS = 'pid=,ppid=,uid=,command=';

const INT = /^\d+$/;

/**
 * The lines of a listing whose leading words fit `cols` (one pattern per column before `command=`), with the rest of the
 * line as the command. Lines that do not fit are skipped.
 */
export function psLines(text: string, cols: readonly RegExp[]): Array<{ cols: string[]; command: string }> {
  const re = new RegExp(`^\\s*${'(\\S+)\\s+'.repeat(Math.max(0, cols.length - 1))}(\\S+)(?:\\s+(.*))?$`);
  const out: Array<{ cols: string[]; command: string }> = [];
  for (const line of text.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    const words = m.slice(1, cols.length + 1) as string[];
    if (!words.every((w, i) => cols[i]?.test(w))) continue;
    out.push({ cols: words, command: m[cols.length + 1] ?? '' });
  }
  return out;
}

export interface PsEnvProc {
  pid: number;
  ppid: number;
  /** The owner's uid (only in a listing with `uid=`). */
  uid?: number;
  /** The command column: the arguments, then the environment. */
  command: string;
  /** The command column split into words. */
  words: string[];
}

/**
 * Every process of a `ps -E` listing with its environment text: `pid=,ppid=,command=`, or `pid=,ppid=,uid=,command=`
 * with `withUid`.
 */
export function psEnvProcs(text: string, opts: { withUid?: boolean } = {}): PsEnvProc[] {
  return psLines(text, opts.withUid ? [INT, INT, INT] : [INT, INT]).map(({ cols, command }) => ({
    pid: Number(cols[0]),
    ppid: Number(cols[1]),
    ...(opts.withUid ? { uid: Number(cols[2]) } : {}),
    command,
    words: command.split(/\s+/),
  }));
}

/**
 * The value of `key` in a `ps -E` command column: the LAST ` KEY=` (the environment follows the arguments, so an
 * argument naming the key comes before it), up to the next ` NAME=` or the end. A value may hold spaces.
 */
export function psEnvValue(command: string, key: string): string | undefined {
  const line = ` ${command}`;
  const at = line.lastIndexOf(` ${key}=`);
  if (at < 0) return undefined;
  const rest = line.slice(at + key.length + 2);
  const next = /\s[A-Za-z_][A-Za-z0-9_]*=/.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trimEnd();
}

/** Runs `ps -A -ww -E -o <columns>`; undefined when it could not run (missing, refused, timed out, non-zero exit). */
export function listPsEnv(columns: string = PS_ENV_COLUMNS): string | undefined {
  const r = spawnSync('ps', ['-A', '-ww', '-E', '-o', columns], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return r.error || r.status !== 0 ? undefined : r.stdout;
}
