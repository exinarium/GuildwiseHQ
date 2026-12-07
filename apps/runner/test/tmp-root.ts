import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

/*
 * One temp root per test run (test/global-setup.ts) and one dir per test file inside it (test/setup-git.ts): every
 * `tmpdir()` path a test makes lands in its file's dir, every agent temp dir in the run's root, and both go when the file
 * or the run ends, also when a test fails, times out or the run is interrupted.
 *
 * The names are short on purpose: Unix socket paths are limited to 108 bytes, and the agents' sockets (Claude Code's
 * bridge sockets under the agent temp dir, the IPC sockets under `tmpdir()`) sit below these dirs. The agent temp root
 * is the run root, not the file's dir, for the same reason. Measured: the real Claude Code sandbox tests need the agent
 * temp dir at 74 characters or less, so the suite runs from a TMPDIR of up to 46 characters.
 */

/** Prefix of the per-run roots under the system temp dir (`aom-vtXXXXXX`; the server suite's are `aom-vt-server-*`). */
export const ROOT_PREFIX = 'aom-vt';
/** Prefix of the per-file dirs inside a run root (`fXXXXXX`). */
export const FILE_PREFIX = 'f';
/** A root this old belongs to a run that was killed before its teardown: the next run removes it. */
const STALE_MS = 12 * 3600_000;

/**
 * Points `tmpdir()` at `dir`, and the runner's agent temp root at `agentRoot` (both read on every call, so later calls
 * follow).
 */
export function useTmp(dir: string, agentRoot: string = dir): void {
  process.env.TMPDIR = dir;
  process.env.TMP = dir;
  process.env.TEMP = dir;
  process.env.AOM_AGENT_TMP_ROOT = agentRoot;
}

const uid = (): number | undefined => process.getuid?.();

/** Linux: our processes (not this one) with an argument that is `dir` or a path inside it. Empty elsewhere. */
export function procsUnder(dir: string): number[] {
  if (process.platform !== 'linux' || !dir) return [];
  const me = uid();
  const inside = `${dir.replace(/\/+$/, '')}/`;
  const found: number[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (me !== undefined && statSync(`/proc/${name}`).uid !== me) continue;
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
      if (args.some((a) => a === dir || a.includes(inside))) found.push(pid);
    } catch {
      /* gone meanwhile */
    }
  }
  return found;
}

const signal = (pid: number, sig: NodeJS.Signals): void => {
  try {
    process.kill(pid, sig);
  } catch {
    /* already gone */
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    // a zombie still answers signal 0; it holds nothing
    return !/\)\s+Z\s/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
};

/** SIGTERM the processes under `dir`, wait up to 2 s, SIGKILL the rest. Never throws. */
export async function killProcsUnder(dir: string): Promise<void> {
  const pids = procsUnder(dir);
  if (!pids.length) return;
  for (const p of pids) signal(p, 'SIGTERM');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && pids.some(alive)) await new Promise((r) => setTimeout(r, 100));
  for (const p of pids) if (alive(p)) signal(p, 'SIGKILL');
}

/** SIGKILL the processes under `dir` (for exit handlers, which cannot wait). */
export function killProcsUnderSync(dir: string): void {
  for (const p of procsUnder(dir)) signal(p, 'SIGKILL');
}

/** Linux: the pids of all descendants of `pid` (children, their children, ...). Empty elsewhere. */
export function descendantsOf(pid: number): number[] {
  if (process.platform !== 'linux') return [];
  const children = new Map<number, number[]>();
  let entries: string[] = [];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // `pid (comm) state ppid ...`: the command name may hold spaces and parentheses
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const list = children.get(ppid) ?? [];
      list.push(Number(name));
      children.set(ppid, list);
    } catch {
      /* gone meanwhile */
    }
  }
  const found: number[] = [];
  const queue = [...(children.get(pid) ?? [])];
  while (queue.length) {
    const p = queue.shift() as number;
    found.push(p);
    queue.push(...(children.get(p) ?? []));
  }
  return found;
}

/**
 * For an interrupted run (exit handler, synchronous): SIGKILL this process's descendants first (the test workers, which
 * otherwise go on starting processes and writing files after the main process exits), then what still runs under `dir`
 * (daemons that left the process tree), then remove `dir`.
 */
export function killAndRemoveSync(dir: string): void {
  for (let round = 0; round < 3; round++) {
    const pids = descendantsOf(process.pid);
    if (!pids.length) break;
    for (const p of pids) signal(p, 'SIGKILL');
  }
  killProcsUnderSync(dir);
  removeTree(dir);
}

/** Removes `dir` and everything in it. Never throws. */
export function removeTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  } catch {
    /* busy: a stale-root sweep of a later run tries again */
  }
}

/** Removes the `aom-vt-*` roots under `base` that are ours and older than 12 h (runs killed before their teardown). */
export function sweepStaleRoots(base: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  const me = uid();
  for (const name of names) {
    if (!name.startsWith(ROOT_PREFIX)) continue;
    const dir = join(base, name);
    try {
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st?.isDirectory() || (me !== undefined && st.uid !== me)) continue;
      if (Date.now() - st.mtimeMs < STALE_MS) continue;
    } catch {
      continue;
    }
    killProcsUnderSync(dir);
    removeTree(dir);
  }
}

/*
 * Home temp folders: a few suites need a folder outside every temp root (the bare-binary rule refuses a binary under
 * `/tmp`, the system tmp, the agent tmp root and the runner data root). They all live under one parent, the test root
 * (mode 0700), each with an owner pid file, so the next run can remove what a killed run left behind.
 *
 * The test root is `$AOM_TEST_TMP` when it is set to an absolute path (the runner's check sandbox sets it to a private,
 * writable folder outside every tmp root, because the account home is read-only there), else `~/.aom-test`.
 */

export const HOME_TEST_DIR = '.aom-test';
export const OWNER_FILE = '.owner-pid';
/** Set by globalSetup to the pid of vitest's main process: the owner of this run's home folders. */
export const RUN_PID_ENV = 'AOM_TEST_RUN_PID';
/** Set by the runner's check sandbox to a private folder outside every tmp root; unset elsewhere. */
export const TEST_ROOT_ENV = 'AOM_TEST_TMP';
const HOME_STALE_MS = 6 * 3600_000;

/** `$AOM_TEST_TMP` when it is an absolute path, else undefined (empty and relative values are ignored). */
export function sandboxTestRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[TEST_ROOT_ENV];
  if (!v || !isAbsolute(v)) return undefined;
  return v.replace(/\/+$/, '') || undefined;
}

/** The parent of every home temp folder: `$AOM_TEST_TMP`, else `~/.aom-test` from the passwd entry (tests change HOME). */
export const homeTestRoot = (env: NodeJS.ProcessEnv = process.env): string =>
  sandboxTestRoot(env) ?? join(userInfo().homedir, HOME_TEST_DIR);

/** Creates `root` (0700) or checks the existing one: a real directory (not a link), ours; the mode is forced to 0700. */
export function ensureHomeTestRoot(root: string = homeTestRoot()): string {
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const st = lstatSync(root);
  if (!st.isDirectory()) throw new Error(`${root} is not a plain directory`);
  const me = uid();
  if (me !== undefined && st.uid !== me) throw new Error(`${root} belongs to another user`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(root, 0o700);
  return root;
}

export const runOwnerPid = (): number => Number(process.env[RUN_PID_ENV]) || process.pid;

/** A fresh 0700 folder `<root>/<prefix>XXXXXX` with the owner pid file in it. */
export function makeHomeTemp(prefix: string, root: string = homeTestRoot()): string {
  const d = mkdtempSync(join(ensureHomeTestRoot(root), prefix));
  chmodSync(d, 0o700);
  writeFileSync(join(d, OWNER_FILE), `${runOwnerPid()}\n`, { mode: 0o600 });
  return d;
}

/** Is `pid` a live process? EPERM (another user's process) counts as alive; a zombie does not. */
export function ownerAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
  try {
    return !/\)\s+Z\s/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

interface HomeChild {
  dir: string;
  mtimeMs: number;
  owner: number | null;
}

/** The direct children of `root` we may delete: real directories (never a link or a file), ours, directly under `root`. */
function homeChildren(root: string): HomeChild[] {
  let realRoot: string;
  let names: string[];
  const me = uid();
  try {
    const rst = lstatSync(root);
    if (!rst.isDirectory() || (me !== undefined && rst.uid !== me)) return [];
    realRoot = realpathSync(root);
    names = readdirSync(root);
  } catch {
    return [];
  }
  const found: HomeChild[] = [];
  for (const name of names) {
    const dir = join(root, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || (me !== undefined && st.uid !== me)) continue;
      if (dirname(realpathSync(dir)) !== realRoot) continue;
      let owner: number | null = null;
      try {
        const file = join(dir, OWNER_FILE);
        const fst = lstatSync(file);
        if (fst.isFile()) {
          const text = readFileSync(file, 'utf8');
          if (/^\d+\s*$/.test(text)) owner = Number(text.trim());
        }
      } catch {
        /* no owner file */
      }
      found.push({ dir, mtimeMs: st.mtimeMs, owner });
    } catch {
      /* gone meanwhile */
    }
  }
  return found;
}

/** globalSetup: removes the children of `root` older than 6 h whose owner is missing, unreadable or dead. Never throws. */
export function sweepStaleHomeTemps(root: string = homeTestRoot(), now: number = Date.now()): void {
  for (const c of homeChildren(root)) {
    if (now - c.mtimeMs < HOME_STALE_MS) continue;
    if (c.owner !== null && ownerAlive(c.owner)) continue;
    removeTree(c.dir);
  }
}

/** Teardown and exit handler: removes the children of `root` whose owner pid is `pid` (this run's). Never throws. */
export function removeHomeTempsOwnedBy(pid: number, root: string = homeTestRoot()): void {
  for (const c of homeChildren(root)) if (c.owner === pid) removeTree(c.dir);
}

/**
 * Seven suites used to make their folders in `~/.cache/aom-runner-tests` with no owner file. They now live under
 * the test root; globalSetup sweeps what older or killed runs left in the old folder with the same rule, then removes the
 * folder when it is empty and nothing changed in it for 6 h (a run of an older checkout may still use it).
 */
export const legacyCacheRoot = (): string => join(userInfo().homedir, '.cache', 'aom-runner-tests');

/** globalSetup: sweeps `root` like the test root, then removes `root` itself when empty and idle for 6 h. Never throws. */
export function sweepLegacyCacheRoot(root: string = legacyCacheRoot(), now: number = Date.now()): void {
  let idle = false;
  try {
    const st = lstatSync(root);
    const me = uid();
    if (!st.isDirectory() || (me !== undefined && st.uid !== me)) return; // a link, a file or not ours: never touched
    idle = now - st.mtimeMs >= HOME_STALE_MS; // read before the sweep: removing children bumps the mtime
  } catch {
    return; // missing
  }
  sweepStaleHomeTemps(root, now);
  if (!idle) return;
  try {
    rmdirSync(root); // never recursive: a young or live child keeps it
  } catch {
    /* not empty or busy: a later run tries again */
  }
}

/**
 * globalSetup: the stale sweep of this run's test root, and of the old `~/.cache` folder only when no `$AOM_TEST_TMP` is
 * set (a sandboxed run never touches the account home). Never throws.
 */
export function sweepTestRoots(
  env: NodeJS.ProcessEnv = process.env,
  legacy: string = legacyCacheRoot(),
  root: string = homeTestRoot(env),
): void {
  sweepStaleHomeTemps(root);
  if (!sandboxTestRoot(env)) sweepLegacyCacheRoot(legacy);
}
