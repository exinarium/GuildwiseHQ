import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

/** The per-turn dirs (`turnDirOf` in turn-files.ts). */
const TURNS_DIR = 'ceo-turns';

/**
 * The kept part of a CEO owner conversation in the full-power profile: `<root>/ceo-conversations/<agentId>/<threadId>/`
 * holds `config/` (the Claude config dir, reset every turn down to the one transcript being resumed) and `work/` (the turn's
 * working folder: a stable path, because Claude keys the transcript by it; emptied every turn). Nothing secret lives here:
 * the token, floor, guard and brief stay in the per-turn dir (`ceo-turns/<chatId>`), removed when the turn ends.
 */
export const CONVERSATIONS_DIR = 'ceo-conversations';
/** The server rotates a CEO session 24 h after it started: a conversation idle that long is never resumed. */
export const CONVERSATION_IDLE_MS = 24 * 3_600_000;

const SAFE_SEGMENT = /^[A-Za-z0-9-]{1,64}$/;

export interface ConversationDir {
  dir: string;
  configDir: string;
  workDir: string;
  agentId: string;
  threadId: string;
}

/** undefined when an id is not a safe path segment (the turn then keeps the per-turn layout). */
export function conversationDirOf(
  root: string,
  agentId: string,
  threadId: string,
): ConversationDir | undefined {
  if (!SAFE_SEGMENT.test(agentId) || !SAFE_SEGMENT.test(threadId)) return undefined;
  const dir = join(root, CONVERSATIONS_DIR, agentId, threadId);
  return { dir, configDir: join(dir, 'config'), workDir: join(dir, 'work'), agentId, threadId };
}

type Kind = 'dir' | 'missing' | 'other';

function kindOf(p: string): Kind {
  try {
    return lstatSync(p).isDirectory() ? 'dir' : 'other';
  } catch {
    return 'missing';
  }
}

/** A real 0700 directory at `p` (a symlink or file there is removed first). Returns whether something was replaced. */
function ensureRealDir(p: string): boolean {
  const k = kindOf(p);
  if (k === 'dir') {
    chmodSync(p, 0o700);
    return false;
  }
  if (k === 'other') rmSync(p, { force: true });
  mkdirSync(p, { mode: 0o700 });
  chmodSync(p, 0o700);
  return k === 'other';
}

/**
 * Makes (or checks) the dir chain, every level 0700. Anything on the chain that is not a real directory (a symlink, a file) is
 * removed and made again; when the conversation's own dir (or one above it) was replaced the result is `fresh` (`corrupt`).
 * A conversation dir that did not exist yet is `fresh` (`new`). Touches the dir as its last-used time.
 */
export function openConversationDir(
  c: ConversationDir,
  now: Date,
): { fresh: boolean; why?: 'new' | 'corrupt' } {
  const base = join(c.dir, '..', '..');
  const agentDir = join(c.dir, '..');
  let corrupt = false;
  for (const p of [base, agentDir]) corrupt = ensureRealDir(p) || corrupt;
  const existed = kindOf(c.dir) === 'dir';
  corrupt = ensureRealDir(c.dir) || corrupt;
  for (const p of [c.configDir, c.workDir]) {
    // a symlinked config/ or work/ is replaced (its content is not trusted)
    if (kindOf(p) === 'other') {
      rmSync(p, { force: true });
      corrupt = true;
    }
  }
  // a dir kept by an earlier turn (or an older runner) is tightened before it is used again; the end-of-turn seal logs failures
  sealConversationDir(c.dir);
  utimesSync(c.dir, now, now);
  if (corrupt) return { fresh: true, why: 'corrupt' };
  if (!existed) return { fresh: true, why: 'new' };
  return { fresh: false };
}

/**
 * Makes a kept conversation private: every real folder 0700, every regular file 0600. A symlink, fifo or socket inside is
 * removed (never followed and never chmod'ed: chmod follows a link). Never throws; returns false when something failed.
 */
export function sealConversationDir(dir: string): boolean {
  let ok = true;
  const walk = (p: string): void => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    try {
      if (st.isDirectory()) {
        chmodSync(p, 0o700);
        for (const name of readdirSync(p)) walk(join(p, name));
      } else if (st.isFile()) chmodSync(p, 0o600);
      else rmSync(p, { force: true });
    } catch {
      ok = false;
    }
  };
  walk(dir);
  return ok;
}

/** Removes a conversation dir; never throws. */
export function dropConversationDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // a later sweep tries again
  }
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Drops every kept dir of `agentId` except `keepThreadId` (absent: all) and the in-use ones; returns how many. */
export function dropAgentConversations(
  root: string,
  agentId: string,
  keepThreadId: string | undefined,
  inUse: (dir: string) => boolean,
): number {
  if (!SAFE_SEGMENT.test(agentId)) return 0;
  const agentDir = join(root, CONVERSATIONS_DIR, agentId);
  if (kindOf(agentDir) !== 'dir') return 0;
  let n = 0;
  for (const name of entries(agentDir)) {
    if (name === keepThreadId) continue;
    const p = join(agentDir, name);
    if (inUse(p)) continue;
    dropConversationDir(p);
    n++;
  }
  return n;
}

/**
 * Runner start and hourly: removes non-directories and unsafe names at both levels, conversation dirs idle longer than `idleMs`
 * (dir mtime), and per agent every conversation but the newest. In-use dirs are skipped. Never follows a symlink (lstat).
 */
export function sweepConversationDirs(
  root: string,
  o: { now: number; idleMs?: number; inUse: (dir: string) => boolean },
): number {
  const base = join(root, CONVERSATIONS_DIR);
  const baseKind = kindOf(base);
  if (baseKind === 'missing') return 0;
  if (baseKind === 'other') {
    rmSync(base, { force: true });
    return 1;
  }
  const idleMs = o.idleMs ?? CONVERSATION_IDLE_MS;
  let n = 0;
  const drop = (p: string): void => {
    dropConversationDir(p);
    n++;
  };
  for (const agent of entries(base)) {
    const agentDir = join(base, agent);
    if (!SAFE_SEGMENT.test(agent) || kindOf(agentDir) !== 'dir') {
      if (!o.inUse(agentDir)) drop(agentDir);
      continue;
    }
    const kept: { p: string; mtime: number }[] = [];
    for (const thread of entries(agentDir)) {
      const p = join(agentDir, thread);
      if (o.inUse(p)) continue;
      let st: ReturnType<typeof lstatSync> | undefined;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (!SAFE_SEGMENT.test(thread) || !st.isDirectory() || o.now - st.mtimeMs > idleMs) drop(p);
      else kept.push({ p, mtime: st.mtimeMs });
    }
    const inUseHere = entries(agentDir).some((t) => o.inUse(join(agentDir, t)));
    kept.sort((a, b) => b.mtime - a.mtime);
    // one conversation per agent: an in-use one wins, else the newest
    for (const k of kept.slice(inUseHere ? 0 : 1)) drop(k.p);
    if (entries(agentDir).length === 0) rmSync(agentDir, { recursive: true, force: true });
  }
  return n;
}

/** Runner start only: per-turn dirs (`ceo-turns/*`) a stopped or crashed runner left behind. */
export function sweepTurnDirs(root: string, inUse: (dir: string) => boolean): number {
  const base = join(root, TURNS_DIR);
  if (kindOf(base) !== 'dir') return 0;
  let n = 0;
  for (const name of entries(base)) {
    const p = join(base, name);
    if (inUse(p)) continue;
    dropConversationDir(p);
    n++;
  }
  return n;
}
