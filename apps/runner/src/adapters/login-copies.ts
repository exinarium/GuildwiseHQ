import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { ACCOUNT_KEY_RE, MAIN_ACCOUNT } from '@aom/shared';
import { ownerSignInDirs } from '../devops/home-secrets.ts';
import { withLock } from './claude-auth.ts';
import { withFileLocks } from './login-lock.ts';

/**
 * The private copies of the MAIN sign-in that the runner keeps in its agents' homes, and their removal once that sign-in is gone
 * (signed out from the page or a terminal): Codex `agents/<id>/codex/auth.json` (and a session's own regular `auth.json` under
 * `codex/aom-sessions/<key>`), Gemini `agents/<id>/gemini/.gemini/{oauth_creds,gemini-credentials}.json`, Claude
 * `agents/<id>/claude/.credentials.json`. Named accounts (`*-acct-<key>`), the person's own `~/.codex`, `~/.gemini`, `~/.claude`
 * and the key store are never touched.
 *
 * Nothing here reads a token into a message, logs a value or names a path in an error.
 */

export type CopyRuntime = 'codex' | 'gemini' | 'claude';

const MAIN: string = MAIN_ACCOUNT;

const COPY_SPEC: Record<CopyRuntime, { dir: readonly string[]; files: readonly string[] }> = {
  codex: { dir: ['codex'], files: ['auth.json'] },
  gemini: { dir: ['gemini', '.gemini'], files: ['oauth_creds.json', 'gemini-credentials.json'] },
  claude: { dir: ['claude'], files: ['.credentials.json'] },
};

/** The copy files a runtime keeps in one agent home (for the harvest of that home). */
export const copyFileNames = (runtime: CopyRuntime): readonly string[] => COPY_SPEC[runtime].files;

const lstatOrUndefined = (f: string): Stats | undefined => {
  try {
    return lstatSync(f);
  } catch {
    return undefined;
  }
};

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Parsed JSON object; `missing` when the file is not there; `unknown` when it cannot be read or is not (yet) whole JSON. */
function readJson(file: string): Json | 'missing' | 'unknown' {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    return isMissing(e) ? 'missing' : 'unknown';
  }
  try {
    const j = JSON.parse(text) as unknown;
    return isObj(j) ? j : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Is the main sign-in gone, judged from its files only? A file that cannot be read or is half-written (a CLI rewriting it) is
 * UNKNOWN and never counts as signed out. `mainFile`: Codex `auth.json`, Gemini the `.gemini` login folder, Claude `.credentials.json`.
 */
export function mainSignedOut(runtime: CopyRuntime, mainFile: string): boolean {
  if (runtime === 'gemini') {
    for (const n of COPY_SPEC.gemini.files) {
      try {
        if (statSync(join(mainFile, n)).size > 2) return false;
      } catch (e) {
        if (!isMissing(e)) return false;
      }
    }
    return true;
  }
  const j = readJson(mainFile);
  if (j === 'missing') return true;
  if (j === 'unknown') return false;
  if (runtime === 'claude') return !isObj(j.claudeAiOauth);
  const tokens = isObj(j.tokens) ? j.tokens : {};
  const access = typeof tokens.access_token === 'string' && tokens.access_token.length > 0;
  const key = typeof j.OPENAI_API_KEY === 'string' && j.OPENAI_API_KEY.length > 0;
  return !access && !key;
}

// ------------------------------------------------------------------------------------------------ generation

/**
 * In memory, per runtime and account: a counter that goes up when the main sign-in is seen signed out after it was seen signed
 * in, or when a named account is removed. A session remembers the value it started in; a different value at its end means a
 * sign-out or a removal happened meanwhile, and nothing of that session goes back. Nothing is persisted: after a restart no
 * session of the old process is left.
 */
const generations = new Map<string, { gen: number; signedIn: boolean }>();
const genOf = (runtime: CopyRuntime, account: string): { gen: number; signedIn: boolean } => {
  const k = `${runtime}:${account}`;
  let g = generations.get(k);
  if (!g) {
    g = { gen: 0, signedIn: false };
    generations.set(k, g);
  }
  return g;
};
/** The generation the copy in an agent home was written in. */
const copyGenerations = new Map<string, number>();

export function signOutGeneration(runtime: CopyRuntime, account = MAIN): number {
  return genOf(runtime, account).gen;
}

/** A prepare saw a main sign-in. */
export function noteMainSignedIn(runtime: CopyRuntime): void {
  genOf(runtime, MAIN).signedIn = true;
}

/** The main sign-in was seen gone: the generation goes up once per sign-out (`always`: the page signed it out). */
export function noteMainSignedOut(runtime: CopyRuntime, always = false): void {
  const g = genOf(runtime, MAIN);
  if (always || g.signedIn) g.gen += 1;
  g.signedIn = false;
}

/** A named account was removed: a session that started on it hands nothing back. */
export function noteAccountRemoved(runtime: CopyRuntime, key: string): void {
  genOf(runtime, key).gen += 1;
}

export function copyGeneration(home: string): number | undefined {
  return copyGenerations.get(resolve(home));
}

export function setCopyGeneration(home: string, gen: number): void {
  copyGenerations.set(resolve(home), gen);
}

/** Tests only: forgets every generation. */
export function resetCopyGenerations(): void {
  generations.clear();
  copyGenerations.clear();
}

// ------------------------------------------------------------------------------------------------ finding and removing

const realOrUndefined = (p: string): string | undefined => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

const within = (p: string, dir: string): boolean =>
  p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** A real folder, reached with no linked component (its real path is the path itself). */
const plainDir = (d: string): boolean => !!lstatOrUndefined(d)?.isDirectory() && realOrUndefined(d) === d;

const safeList = (d: string): string[] => {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
};

/**
 * The folder of an account's copy inside an agent folder: `codex` / `gemini` / `claude` for main, `<runtime>-acct-<key>` for a
 * named account. Undefined for a key that is not a valid account key (so no path can be built from it).
 */
export function accountHomeName(runtime: CopyRuntime, account: string): string | undefined {
  if (account === MAIN) return COPY_SPEC[runtime].dir[0];
  return ACCOUNT_KEY_RE.test(account) ? `${runtime}-acct-${account}` : undefined;
}

/**
 * The copy files of ONE account (default main) in every agent: a file in an agent's own copy folder, never through a link. A
 * folder that is (or lies in) a registered login folder is skipped, so a login folder pointed into an agent home is never
 * touched. A session's own Codex `auth.json` counts only as a regular file (a link there points at the agent's copy).
 */
export function agentCopies(
  runtime: CopyRuntime,
  agentsRoot: string,
  account: string = MAIN,
  protect: readonly string[] = ownerSignInDirs(),
): string[] {
  const name = accountHomeName(runtime, account);
  if (!name) return [];
  const root = realOrUndefined(agentsRoot);
  if (!root) return [];
  const guarded = protect.map((p) => realOrUndefined(p) ?? resolve(p));
  const spec = COPY_SPEC[runtime];
  const out: string[] = [];
  for (const id of safeList(root)) {
    const agent = join(root, id);
    if (!lstatOrUndefined(agent)?.isDirectory()) continue;
    const home = join(agent, name, ...spec.dir.slice(1));
    const dirs: Array<{ dir: string; own: boolean }> = [{ dir: home, own: false }];
    if (runtime === 'codex') {
      const sessions = join(home, 'aom-sessions');
      if (plainDir(sessions))
        for (const k of safeList(sessions)) dirs.push({ dir: join(sessions, k), own: true });
    }
    for (const { dir, own } of dirs) {
      if (!plainDir(dir)) continue;
      if (guarded.some((g) => within(dir, g) || within(g, dir))) continue;
      for (const n of spec.files) {
        const f = join(dir, n);
        const st = lstatOrUndefined(f);
        if (!st) continue;
        if (own ? st.isFile() : st.isFile() || st.isSymbolicLink()) out.push(f);
      }
    }
  }
  return out;
}

/** The main-account copy files of every agent (see `agentCopies`). */
export const agentMainCopies = (
  runtime: CopyRuntime,
  agentsRoot: string,
  protect: readonly string[] = ownerSignInDirs(),
): string[] => agentCopies(runtime, agentsRoot, MAIN, protect);

/** Removes one copy file (a link itself, never what it points at); a file already gone is fine. */
function unlinkCopy(file: string): boolean {
  const st = lstatOrUndefined(file);
  if (!st || !(st.isFile() || st.isSymbolicLink())) return false;
  try {
    unlinkSync(file);
    return true;
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
}

/** A Claude copy keeps the plugin sign-ins (`mcpOAuth`), which were not signed out: only the model login goes. */
function stripClaudeCopy(file: string): boolean {
  const st = lstatOrUndefined(file);
  if (!st?.isFile()) return unlinkCopy(file);
  const j = readJson(file);
  if (j === 'missing') return false;
  // a copy that cannot be read cannot be stripped: it goes whole
  if (j === 'unknown') return unlinkCopy(file);
  if (!('claudeAiOauth' in j)) return false;
  const { claudeAiOauth: _gone, ...rest } = j;
  if (Object.keys(rest).length === 0) return unlinkCopy(file);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(rest)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return true;
}

export interface RemoveOptions {
  /** Login folders never touched (default: every registered account folder). */
  protect?: readonly string[];
  /** Claude: the main credentials file is still there (only its model login went), so plugin sign-ins stay in the copies. */
  keepPlugins?: boolean;
}

/**
 * LOCK-FREE: the caller holds the runtime's locks. Notes the sign-out (the generation goes up once) and removes every agent's
 * main-account copy. Returns how many copies went.
 */
export function removeMainCopiesLocked(
  runtime: CopyRuntime,
  agentsRoot: string,
  o: RemoveOptions = {},
): number {
  noteMainSignedOut(runtime);
  let n = 0;
  for (const f of agentMainCopies(runtime, agentsRoot, o.protect ?? ownerSignInDirs()))
    if (runtime === 'claude' && o.keepPlugins ? stripClaudeCopy(f) : unlinkCopy(f)) n += 1;
  return n;
}

/**
 * LOCK-FREE: the caller holds the account's locks (the ones prepare and harvest take). Notes the removal of the named account
 * `key` (its generation goes up) and removes its copy in every agent. Main and invalid keys: nothing. Returns the count.
 */
export function removeAccountCopiesLocked(
  runtime: CopyRuntime,
  agentsRoot: string,
  key: string,
  o: { protect?: readonly string[] } = {},
): number {
  if (key === MAIN || !accountHomeName(runtime, key)) return 0;
  noteAccountRemoved(runtime, key);
  let n = 0;
  for (const f of agentCopies(runtime, agentsRoot, key, o.protect ?? ownerSignInDirs()))
    if (unlinkCopy(f)) n += 1;
  return n;
}

/**
 * Startup: removes the agents' copies of named accounts of `runtime` that `registered(key)` says are gone (strictly `false`;
 * `undefined` means the configuration could not be read, and nothing is removed). Main and registered keys stay. No lock: this
 * runs before any session starts, and no adapter takes the lock of a key that is not registered. Never throws. Returns the count.
 */
export function sweepUnregisteredCopies(
  runtime: CopyRuntime,
  agentsRoot: string,
  registered: (key: string) => boolean | undefined,
  log?: (message: string) => void,
  protect?: readonly string[],
): number {
  const re = new RegExp(`^${runtime}-acct-(.+)$`);
  try {
    const root = realOrUndefined(agentsRoot);
    if (!root) return 0;
    const keys = new Set<string>();
    for (const id of safeList(root)) {
      const agent = join(root, id);
      if (!lstatOrUndefined(agent)?.isDirectory()) continue;
      for (const n of safeList(agent)) {
        const k = re.exec(n)?.[1];
        if (k && k !== MAIN && ACCOUNT_KEY_RE.test(k)) keys.add(k);
      }
    }
    let n = 0;
    for (const k of keys)
      if (registered(k) === false)
        n += removeAccountCopiesLocked(runtime, root, k, protect ? { protect } : {});
    if (n > 0) log?.(`${runtime} named accounts: ${n} agent copies of removed accounts removed`);
    return n;
  } catch {
    log?.(`${runtime} named accounts: the agent copies of removed accounts could not all be removed`);
    return 0;
  }
}

/** LOCK-FREE: removes the copies in ONE agent home (a session's own Codex folder too); a link is removed, never followed. */
export function removeHomeCopiesLocked(
  runtime: CopyRuntime,
  home: string,
  extraFiles: readonly string[] = [],
): number {
  let n = 0;
  const spec = COPY_SPEC[runtime];
  // the home is the runtime's folder in the agent dir (Gemini keeps its login one level down, in `.gemini`)
  const dir = join(home, ...spec.dir.slice(1));
  for (const f of [...spec.files.map((x) => join(dir, x)), ...extraFiles]) if (unlinkCopy(f)) n += 1;
  return n;
}

export interface DropOptions extends RemoveOptions {
  /** The main sign-in (see `mainSignedOut`). */
  mainFile: string;
  /** Codex/Gemini: the lock folders of the main login (`def.lockFiles`); Claude: the runner's `claude-credentials.lock`. */
  locks: readonly string[];
  agentsRoot: string;
  log?: (message: string) => void;
}

/**
 * Takes the runtime's locks (the file locks prepare and harvest take; for Claude its credentials lock), checks again under them
 * that the main sign-in is gone, and removes the copies. Never throws: a failure is logged without a path. Returns the count.
 */
export async function dropSignedOutCopies(runtime: CopyRuntime, o: DropOptions): Promise<number> {
  const step = (): number => {
    if (!mainSignedOut(runtime, o.mainFile)) return 0;
    return removeMainCopiesLocked(runtime, o.agentsRoot, {
      ...(o.protect ? { protect: o.protect } : {}),
      keepPlugins: runtime === 'claude' && !!lstatOrUndefined(o.mainFile),
    });
  };
  try {
    const n =
      runtime === 'claude' && o.locks[0]
        ? await withLock(o.locks[0], async () => step())
        : await withFileLocks(o.locks, step);
    if (n > 0) o.log?.(`${runtime} main account: signed out, ${n} agent copies removed`);
    return n;
  } catch {
    o.log?.(`${runtime} main account: the agent copies of a signed-out login could not all be removed`);
    return 0;
  }
}

export interface HarvestGuard {
  mainFile: string;
  agentsRoot: string;
  /** The generation the session started in (undefined: unknown, the usual checks decide). */
  gen: number | undefined;
  /** The agent home the session used. */
  home: string;
  /** Files of that session besides the home's copies (Codex: the session's own regular `auth.json`). */
  extraFiles?: readonly string[];
  protect?: readonly string[];
  /** The account the session ran on (default main). */
  account?: string;
  /** Named account: true when it is no longer registered (fresh configuration; unreadable = false). */
  gone?: () => boolean;
}

/**
 * LOCK-FREE, first thing of a harvest under its lock: why nothing of the session may go back (neither to the main sign-in nor
 * to the agent's copy), or undefined when the usual checks decide. `signed-out`: the main is gone, every copy goes. `crossed`:
 * signed out (and maybe in again) while the session ran; this home's copy goes when it is still the one the session started
 * with (a newer prepare's copy stays). `removed`: the named account was removed (or removed and added again) while the session
 * ran; this home's copy goes.
 */
export function harvestBlocked(
  runtime: CopyRuntime,
  g: HarvestGuard,
): 'signed-out' | 'crossed' | 'removed' | undefined {
  if (g.account && g.account !== MAIN) {
    const changed = g.gen !== undefined && g.gen !== signOutGeneration(runtime, g.account);
    if (!changed && !g.gone?.()) return undefined;
    removeHomeCopiesLocked(runtime, g.home, g.extraFiles);
    return 'removed';
  }
  if (mainSignedOut(runtime, g.mainFile)) {
    removeMainCopiesLocked(runtime, g.agentsRoot, {
      ...(g.protect ? { protect: g.protect } : {}),
      keepPlugins: runtime === 'claude' && !!lstatOrUndefined(g.mainFile),
    });
    for (const f of g.extraFiles ?? []) unlinkCopy(f);
    return 'signed-out';
  }
  if (g.gen !== undefined && g.gen !== signOutGeneration(runtime)) {
    if (copyGeneration(g.home) === g.gen) removeHomeCopiesLocked(runtime, g.home, g.extraFiles);
    else for (const f of g.extraFiles ?? []) unlinkCopy(f);
    return 'crossed';
  }
  return undefined;
}

/** The warning a harvest gives when a session ran across a sign-out (no path, no value). */
export const CROSSED_SIGN_OUT = 'a session that ran across a sign-out did not hand its login back';

/** The warning a harvest gives when the session's named account was removed meanwhile (no path, no value). */
export const ACCOUNT_REMOVED =
  'the account of this session was removed: its copy was dropped and nothing went back';
