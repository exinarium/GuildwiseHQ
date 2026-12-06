import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isLiveSessionDir, writeFileAtomic } from '../adapters/claude-session-settings.ts';
import { assertNoSymlinkBelow, type GrantedSkill, isSafeSkillName, writeSkillFiles } from './materialize.ts';

/** The manifest each session keeps in its own dir: the skills it holds in the shared folder. */
export const SKILLS_MANIFEST = 'skills.json';

interface HeldSkill {
  name: string;
  hash: string;
}

export interface SkillLease {
  /** The names this session got, in grant order. A skill refused because of a conflict is not here. */
  granted: string[];
  /** Removes what no live session holds any more. Call after the session's own dir is removed. Idempotent, never throws. */
  release(): void;
}

/** sha256 of the sorted `path\0text` pairs of a skill's files. */
export function skillHash(skill: GrantedSkill): string {
  const h = createHash('sha256');
  for (const path of Object.keys(skill.files).sort()) {
    h.update(path);
    h.update('\0');
    h.update(skill.files[path] ?? '');
    h.update('\0');
  }
  return h.digest('hex');
}

const list = (d: string): string[] => {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
};

/** name -> hash of every skill a live session other than `ownDir` holds. */
function liveHolders(
  sessionsRoots: string | readonly string[],
  ownDir: string | undefined,
  isLive: (dir: string) => boolean,
) {
  const held = new Map<string, string>();
  const roots = typeof sessionsRoots === 'string' ? [sessionsRoots] : sessionsRoots;
  for (const dir of roots.flatMap((r) => list(r).map((e) => resolve(r, e)))) {
    if (dir === ownDir || !isLive(dir)) continue;
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      const doc = JSON.parse(readFileSync(join(dir, SKILLS_MANIFEST), 'utf8')) as unknown;
      if (!Array.isArray(doc)) continue;
      for (const s of doc as HeldSkill[]) {
        if (typeof s?.name === 'string' && typeof s.hash === 'string' && !held.has(s.name))
          held.set(s.name, s.hash);
      }
    } catch {
      // no manifest (holds nothing yet) or unreadable
    }
  }
  return held;
}

/** Removes every entry of `destRoot` not in `keep`; removes `destRoot` itself when it ends up empty. Never follows a link. */
function prune(destRoot: string, keep: ReadonlySet<string>): void {
  for (const entry of list(destRoot)) {
    if (keep.has(entry)) continue;
    rmSync(join(destRoot, entry), { recursive: true, force: true });
  }
  if (list(destRoot).length === 0) {
    try {
      rmdirSync(destRoot);
    } catch {
      // missing already
    }
  }
}

/**
 * Puts this session's granted skills into the runtime's shared skills folder without changing or removing any skill that
 * another live session of the same folder holds (the CLIs hot-reload that folder and have no flag to point elsewhere).
 * Synchronous end to end, so two starts in this process never interleave.
 *
 * - A skill a live session holds with the same content is kept as it is, not rewritten.
 * - A skill a live session holds with other content is refused to this session (with a warning) and left untouched.
 * - Anything else is written to a temp folder and renamed into place.
 * - Every entry no live session (nor this one) holds is removed: an earlier shift's, a crashed session's, legacy content.
 *   A single session therefore finds exactly its own grant, as before.
 *
 * The holdings are written to `<ownDir>/skills.json`; the sweep removes that with the dir when the session is gone.
 */
export function leaseSkills(o: {
  destRoot: string;
  trustedRoot: string;
  /** Where the own dirs of this folder's sessions live (their manifests name what they hold); several when homes share it. */
  sessionsRoot: string | readonly string[];
  ownDir: string;
  skills: readonly GrantedSkill[];
  isLive?: (dir: string) => boolean;
  warn?: (message: string) => void;
}): SkillLease {
  const isLive = o.isLive ?? isLiveSessionDir;
  const ownDir = resolve(o.ownDir);
  const destRoot = resolve(o.destRoot);
  assertNoSymlinkBelow(o.trustedRoot, destRoot);
  const held = liveHolders(o.sessionsRoot, ownDir, isLive);
  const mine: HeldSkill[] = [];
  for (const s of o.skills) {
    if (!isSafeSkillName(s.name) || mine.some((m) => m.name === s.name)) continue;
    const hash = skillHash(s);
    const other = held.get(s.name);
    if (other !== undefined && other !== hash) {
      o.warn?.(
        `skill ${s.name} is in use by another session of this agent with different content: not available to this session`,
      );
      continue;
    }
    if (other === undefined) {
      mkdirSync(destRoot, { recursive: true });
      assertNoSymlinkBelow(o.trustedRoot, destRoot);
      const target = join(destRoot, s.name);
      const tmp = join(destRoot, `.${s.name}.${randomBytes(4).toString('hex')}.tmp`);
      try {
        writeSkillFiles(tmp, s, o.trustedRoot);
        rmSync(target, { recursive: true, force: true });
        renameSync(tmp, target);
      } catch (err) {
        rmSync(tmp, { recursive: true, force: true });
        throw err;
      }
    }
    mine.push({ name: s.name, hash });
  }
  prune(destRoot, new Set([...held.keys(), ...mine.map((m) => m.name)]));
  writeFileAtomic(join(ownDir, SKILLS_MANIFEST), `${JSON.stringify(mine)}\n`);
  let released = false;
  return {
    granted: mine.map((m) => m.name),
    release() {
      if (released) return;
      released = true;
      releaseSkills(destRoot, o.trustedRoot, o.sessionsRoot, isLive);
    },
  };
}

/**
 * Removes from `destRoot` every skill no live session of `sessionsRoot` holds. Used when a session ends, and safe to call at
 * any time (it never touches what a live session holds). Never throws.
 */
export function releaseSkills(
  destRoot: string,
  trustedRoot: string,
  sessionsRoot: string | readonly string[],
  isLive: (dir: string) => boolean = isLiveSessionDir,
): void {
  try {
    assertNoSymlinkBelow(trustedRoot, destRoot);
    prune(resolve(destRoot), new Set(liveHolders(sessionsRoot, undefined, isLive).keys()));
  } catch {
    // a link swapped in, or the folder is gone: leave it, the next start prunes again
  }
}
