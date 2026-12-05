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

export interface OwnSessionDir {
  /** `<configDir>/session-settings/<safe id>.<8 hex>` */
  dir: string;
  /** `<dir>/settings.json`, passed as `--settings` */
  settingsFile: string;
  /** Idempotent, never throws: drops the live entry first, then removes the folder. */
  remove(): void;
}

/** The session dirs of this process: the sweep never removes these. */
const live = new Set<string>();

export const isLiveSessionSettings = (dir: string): boolean => live.has(resolve(dir));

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

/** Makes the session's own folder (0700) and registers it as live. */
export function openOwnSessionDir(configDir: string, sessionId: string): OwnSessionDir {
  const root = join(configDir, SESSION_SETTINGS_DIR);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = resolve(root, `${safeSegment(sessionId)}.${randomBytes(4).toString('hex')}`);
  mkdirSync(dir, { mode: 0o700 });
  live.add(dir);
  return {
    dir,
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

/**
 * Crash recovery: removes every per-session settings folder (under each agent's `claude` and `claude-acct-*` config dirs) that
 * no session of this process owns. Symlinks are never followed. Returns how many were removed; errors are skipped.
 */
export function sweepSessionSettings(
  agentsRoot: string,
  isLive: (dir: string) => boolean = isLiveSessionSettings,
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
  for (const agent of list(agentsRoot)) {
    for (const cfg of list(join(agentsRoot, agent))) {
      if (!CONFIG_DIR_NAME.test(cfg)) continue;
      const root = join(agentsRoot, agent, cfg, SESSION_SETTINGS_DIR);
      if (!isRealDir(root)) continue;
      for (const entry of list(root)) {
        const p = join(root, entry);
        if (isLive(p)) continue;
        try {
          rmSync(p, { recursive: true, force: true });
          removed++;
        } catch {
          // counted as not removed; the next sweep tries again
        }
      }
    }
  }
  return removed;
}
