import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { statusLinesWithoutStubs } from '../../adapters/sandbox-placeholders.ts';

/**
 * Worktree marks: what an agent session left uncommitted in a card worktree when it released it. A dirty path that
 * matches the latest mark exactly is agent-made; every other dirty path is stray (clean-stray-files). No mark, an
 * unreadable mark or an overflowing one: nothing is stray (fail closed).
 */
export const MARKS_FILE = 'worktree-marks.json';
export const MAX_MARK_PATHS = 5000;

export interface WorktreeMark {
  by: string;
  cardRef: string;
  at: string;
  dirty: Record<string, string>;
  overflow?: boolean;
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The content hash of a worktree path as marks record it ('deleted' when absent). */
export function pathHash(worktree: string, rel: string): string {
  const p = join(worktree, rel);
  try {
    const st = lstatSync(p);
    const h = createHash('sha256');
    if (st.isSymbolicLink()) h.update(`link:${readlinkSync(p)}`);
    else if (st.isFile()) h.update(readFileSync(p));
    else h.update(`other:${st.mode}`);
    return h.digest('hex');
  } catch {
    return 'deleted';
  }
}

/** The path a porcelain status line names (the new name of a rename). */
export const statusPath = (line: string): string => {
  const p = line.slice(3);
  const arrow = p.indexOf(' -> ');
  const name = arrow >= 0 ? p.slice(arrow + 4) : p;
  return name.startsWith('"') ? (JSON.parse(name) as string) : name;
};

function load(dataDir: string): Record<string, WorktreeMark> {
  try {
    const v = JSON.parse(readFileSync(join(dataDir, MARKS_FILE), 'utf8')) as Record<string, WorktreeMark>;
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** Records what the agent session `by` left in `worktree` when it released it. Never throws. */
export async function markWorktree(
  dataDir: string,
  worktree: string,
  by: string,
  cardRef: string,
): Promise<void> {
  try {
    const st = await statusLinesWithoutStubs(worktree);
    if (!st.ok) return;
    const dirty: Record<string, string> = {};
    let overflow = false;
    for (const l of st.lines) {
      if (Object.keys(dirty).length >= MAX_MARK_PATHS) {
        overflow = true;
        break;
      }
      const rel = statusPath(l);
      dirty[rel] = pathHash(worktree, rel);
    }
    const all = load(dataDir);
    all[real(worktree)] = {
      by,
      cardRef,
      at: new Date().toISOString(),
      dirty,
      ...(overflow ? { overflow } : {}),
    };
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, MARKS_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // no mark: clean-stray-files fails closed
  }
}

export function latestMark(dataDir: string, worktree: string): WorktreeMark | null {
  return load(dataDir)[real(worktree)] ?? null;
}
