import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/**
 * quiet-approvals phase B, S9: a fresh Claude config dir per box level and request, `<agent dir>/config/<level>/<id>`,
 * reset to an allowlist at every start: the runner's own `settings.json` and `mcp.json`, and the transcript of the session
 * being resumed (for this request and level only). Everything else (`CLAUDE.md`, `agents/`, `commands/`, `skills/`,
 * `plugins/`, `hooks/`, any other file) is deleted first, so an inner-box shift (no click) cannot leave instructions for the
 * next approved outer session. GWP-654: the harness CLIs' boxes (Codex, opencode, the Gemini CLI) reset their config dir the
 * same way at every start (`resetBoxDir`), each with its own keep list for resume.
 */

export type BoxLevel = 'inner' | 'outer';

const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

export function boxConfigDir(agentDir: string, level: BoxLevel, requestId: string): string {
  if (!SAFE_ID.test(requestId)) throw new Error(`not a request id: ${requestId}`);
  return join(agentDir, 'config', level, requestId);
}

export interface ConfigReset {
  settings: unknown;
  mcp: unknown;
  /** The instructions file the runner writes itself (CLAUDE.md), from the brief: the only one the session reads. */
  instructions?: string;
  /** The session to resume: its transcript stays (under `projects/`), every other transcript goes. */
  keepSession?: string;
}

/**
 * Resets the dir to the allowlist and writes the runner's files. Returns the dir. A transcript is kept only when its file
 * name is the resumed session id (`projects/<cwd-key>/<sessionId>.jsonl`).
 */
export function resetBoxConfigDir(dir: string, r: ConfigReset): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const keep = r.keepSession && SAFE_ID.test(r.keepSession) ? `${r.keepSession}.jsonl` : null;
  resetBoxDir(
    dir,
    (rel, isFile) =>
      rel[0] === 'projects' &&
      (isFile ? keep !== null && rel.length === 3 && rel[2] === keep : rel.length <= 2),
  );
  writeBoxSettings(dir, r.settings);
  writeFileSync(join(dir, 'mcp.json'), `${JSON.stringify(r.mcp, null, 2)}\n`, { mode: 0o600 });
  if (r.instructions !== undefined) writeFileSync(join(dir, 'CLAUDE.md'), r.instructions, { mode: 0o600 });
  return dir;
}

/**
 * GWP-654: what survives a reset of a box config dir, by its path relative to the dir, split on the separator. For a file
 * (`isFile`): keep it. For a real directory: walk into it (a directory the rule refuses goes with everything in it). Only the
 * resumed session's data is ever kept: never anything a CLI runs or loads as configuration.
 */
export type KeepRule = (rel: readonly string[], isFile: boolean) => boolean;

/** GWP-654: keeps nothing (a start without a session to resume, or a CLI with no state to resume from here). */
export const KEEP_NOTHING: KeepRule = () => false;

/**
 * GWP-654: deletes everything in `dir` except the regular files `keep` accepts (inside directories it walks into); a walked
 * directory left empty goes too. Never follows a link: a symbolic link (to a file or a folder) is removed, never kept or
 * walked. `dir` itself stays.
 */
export function resetBoxDir(dir: string, keep: KeepRule): void {
  if (!existsSync(dir)) return;
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const rel = relative(dir, p).split(sep);
      if (!e.isSymbolicLink()) {
        if (e.isDirectory() && keep(rel, false)) {
          walk(p);
          if (readdirSync(p).length === 0) rmSync(p, { recursive: true, force: true });
          continue;
        }
        if (e.isFile() && keep(rel, true)) continue;
      }
      rmSync(p, { recursive: true, force: true });
    }
  };
  walk(dir);
}

/** (Re)writes the settings file of a reset config dir (devops-box-access: the final settings, once the box plan is built). */
export function writeBoxSettings(dir: string, settings: unknown): void {
  writeFileSync(join(dir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

/**
 * GWP-665: the Claude Code config dir folders that hold code the CLI runs or loads during a turn (the shell snapshot sourced
 * before every Bash call, skills and agents with hooks, plugins, commands, output styles, session env files). Each is an empty
 * folder bound read-only over itself in the DevOps box.
 */
export const CLAUDE_BOX_RO_DIRS = [
  'shell-snapshots',
  'skills',
  'agents',
  'commands',
  'output-styles',
  'plugins',
  'hooks',
  'session-env',
] as const;

/** GWP-665: the Claude Code config dir files the runner writes and the box reads only. */
export const CLAUDE_BOX_RO_FILES = ['settings.json', 'mcp.json', 'CLAUDE.md'] as const;

/** A read-only overlay: `src` bound over `dest` (the same path: it binds over itself). */
export interface RoOverlay {
  src: string;
  dest: string;
}

/**
 * GWP-665: makes `dest` (inside a box config dir) a real file with `content`, or (no content) a real empty folder, and returns
 * its read-only overlay. Whatever was at that name (a link, a file where a folder belongs, a planted folder) is removed first: a
 * bind on a link would land where it points.
 */
export function roOverlay(dest: string, content?: string): RoOverlay {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  if (content === undefined) mkdirSync(dest, { mode: 0o700 });
  else writeFileSync(dest, content, { mode: 0o600 });
  return { src: dest, dest };
}

/**
 * GWP-665: the read-only overlays of a reset Claude Code config dir: the runner's files that exist (written already, kept as they
 * are) and the code folders, emptied.
 */
export function claudeBoxRoOverlays(dir: string): RoOverlay[] {
  const out: RoOverlay[] = [];
  for (const f of CLAUDE_BOX_RO_FILES) {
    const p = join(dir, f);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      rmSync(p, { recursive: true, force: true });
      continue;
    }
    out.push({ src: p, dest: p });
  }
  for (const d of CLAUDE_BOX_RO_DIRS) out.push(roOverlay(join(dir, d)));
  return out;
}

/** What is left in a reset dir (for tests and the doctor). */
export function boxConfigEntries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}
