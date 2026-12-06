import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { ClaudeSettings } from './claude-policy.ts';

/** `<configDir>/session-settings/<key>/`: one per Claude Code session. Hidden from the shell and denied to Edit (the configDir rules). */
export const SESSION_SETTINGS_DIR = 'session-settings';

/** What every session of an agent shares. No lists: Claude Code merges lists across scopes into every session. */
export const AGENT_WIDE_CLAUDE_SETTINGS = {
  includeCoAuthoredBy: false,
  attribution: { commit: '', pr: '' },
} as const;

const safeSegment = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'session';

/** Folder name of the per-session dirs under the Gemini, Codex and opencode homes. */
export const AOM_SESSIONS_DIR = 'aom-sessions';

export interface OwnSessionDir {
  /** `<root>/<safe id>.<8 hex>` (for Claude Code `<configDir>/session-settings/...`) */
  dir: string;
  /** The basename of `dir`: unique per session, safe for a file name. */
  key: string;
  /** `<dir>/settings.json`, passed as `--settings` */
  settingsFile: string;
  /** Idempotent, never throws: drops the live entry first, then removes the folder. */
  remove(): void;
}

/** The session dirs of this process: the sweep never removes these. */
const live = new Set<string>();

export const isLiveSessionDir = (dir: string): boolean => live.has(resolve(dir));
export const isLiveSessionSettings = isLiveSessionDir;

/** Atomic (temp file + rename) and private: no session ever reads a half-written file. */
export function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Makes a session's own folder (0700) under `root` and registers it as live until remove(). */
export function openSessionDir(root: string, sessionId: string): OwnSessionDir {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = `${safeSegment(sessionId)}.${randomBytes(4).toString('hex')}`;
  const dir = resolve(root, key);
  mkdirSync(dir, { mode: 0o700 });
  live.add(dir);
  return {
    dir,
    key,
    settingsFile: join(dir, 'settings.json'),
    remove() {
      live.delete(dir);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // the next sweep removes what is left
      }
    },
  };
}

/** Claude Code: the session's own folder under `<configDir>/session-settings`. */
export function openOwnSessionDir(configDir: string, sessionId: string): OwnSessionDir {
  return openSessionDir(join(configDir, SESSION_SETTINGS_DIR), sessionId);
}

/** Writes the session's whole policy into its own file and returns the path for `--settings`. */
export function writeOwnSettings(own: OwnSessionDir, settings: ClaudeSettings): string {
  writeFileAtomic(own.settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
  return own.settingsFile;
}

const AGENT_WIDE_TEXT = `${JSON.stringify(AGENT_WIDE_CLAUDE_SETTINGS, null, 2)}\n`;

/**
 * The agent's shared `settings.json` (the user scope of Claude Code, watched and hot-reloaded) holds only what is the same for
 * every session. A file left by an earlier version (the last session's whole policy) is replaced here, before a session
 * starts: Claude Code merges its lists into the session's own. Equal content is not written, so running sessions see no change.
 */
export function writeAgentWideSettings(configDir: string): void {
  const file = join(configDir, 'settings.json');
  try {
    if (readFileSync(file, 'utf8') === AGENT_WIDE_TEXT) return;
  } catch {
    // missing or unreadable: write it
  }
  writeFileAtomic(file, AGENT_WIDE_TEXT);
}

const CONFIG_DIR_NAME = /^claude(-acct-[A-Za-z0-9_-]+)?$/;
const GEMINI_HOME_NAME = /^gemini(-acct-[A-Za-z0-9_-]+)?$/;
const CODEX_HOME_NAME = /^codex(-acct-[A-Za-z0-9_-]+)?$/;
const OPENCODE_HOME_NAME = /^opencode$/;
/** Gemini's per-session global instructions file, named after the session dir's key (see gemini.ts). */
export const geminiInstructionsName = (key: string): string => `GEMINI.aom-${key}.md`;
const GEMINI_INSTRUCTIONS = /^GEMINI\.aom-(.+)\.md$/;

/**
 * Crash recovery: removes every per-session folder that no session of this process owns, under each agent's
 * `claude(-acct-*)/session-settings`, `gemini(-acct-*)/aom-sessions`, `codex(-acct-*)/aom-sessions` and
 * `opencode/aom-sessions`, plus Gemini's `GEMINI.aom-<key>.md` files whose session is not live. Symlinks are never
 * followed (a Codex session home links into the shared home: only the links go). Returns how many were removed.
 */
export function sweepSessionDirs(
  agentsRoot: string,
  isLive: (dir: string) => boolean = isLiveSessionDir,
): number {
  let removed = 0;
  const list = (d: string): string[] => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  };
  const isRealDir = (p: string): boolean => {
    try {
      return lstatSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const drop = (p: string): void => {
    try {
      rmSync(p, { recursive: true, force: true });
      removed++;
    } catch {
      // counted as not removed; the next sweep tries again
    }
  };
  const sweepRoot = (root: string): void => {
    if (!isRealDir(root)) return;
    for (const entry of list(root)) {
      const p = join(root, entry);
      if (!isLive(p)) drop(p);
    }
  };
  for (const agent of list(agentsRoot)) {
    const agentDir = join(agentsRoot, agent);
    if (!isRealDir(agentDir)) continue;
    for (const home of list(agentDir)) {
      const homeDir = join(agentDir, home);
      if (!isRealDir(homeDir)) continue;
      if (CONFIG_DIR_NAME.test(home)) sweepRoot(join(homeDir, SESSION_SETTINGS_DIR));
      else if (CODEX_HOME_NAME.test(home) || OPENCODE_HOME_NAME.test(home))
        sweepRoot(join(homeDir, AOM_SESSIONS_DIR));
      else if (GEMINI_HOME_NAME.test(home)) {
        const sessions = join(homeDir, AOM_SESSIONS_DIR);
        sweepRoot(sessions);
        const global = join(homeDir, '.gemini');
        if (!isRealDir(global)) continue;
        for (const name of list(global)) {
          const m = GEMINI_INSTRUCTIONS.exec(name);
          if (!m?.[1] || isLive(join(sessions, m[1]))) continue;
          drop(join(global, name));
        }
      }
    }
  }
  return removed;
}

/** GWP-49 name of the sweep; it now covers every adapter's per-session folders. */
export function sweepSessionSettings(
  agentsRoot: string,
  isLive: (dir: string) => boolean = isLiveSessionDir,
): number {
  return sweepSessionDirs(agentsRoot, isLive);
}
