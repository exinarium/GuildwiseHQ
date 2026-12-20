import { lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** The header Claude Code's scrub start-up writes at the top of `info/exclude` in its stub `.git`. */
export const SCRUB_EXCLUDE_HEADER = 'claude-code scrub-mode stubs';

/** The walk looks at no more entries than this: a real repository is classified as real content quickly. */
export const MAX_WALK_ENTRIES = 200;

export interface ScratchGitEntry {
  /** relative to `.git` */
  path: string;
  size: number;
}

export type ScratchGitState =
  | { kind: 'none' }
  | { kind: 'stub' }
  | { kind: 'real'; entries: ScratchGitEntry[] };

/** Classifies `<scratch>/.git` by content, never following a symlink. Throws on an unexpected read error. */
export function classifyScratchGit(scratch: string): ScratchGitState {
  const root = join(scratch, '.git');
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
    throw err;
  }
  if (!st.isDirectory()) return { kind: 'real', entries: [{ path: '.', size: st.size }] };
  const bad: ScratchGitEntry[] = [];
  let seen = 0;
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(root, rel))) {
      if (++seen > MAX_WALK_ENTRIES) {
        if (bad.length === 0) bad.push({ path: rel ? `${rel}/…` : '…', size: 0 });
        return;
      }
      if (bad.length >= 5) return;
      const p = rel ? `${rel}/${name}` : name;
      const full = join(root, p);
      const s = lstatSync(full);
      if (s.isDirectory()) walk(p);
      else if (s.isFile() && s.size === 0) continue;
      else if (s.isFile() && p === 'commondir' && readFileSync(full, 'utf8').trim() === '.') continue;
      else if (
        s.isFile() &&
        p === 'info/exclude' &&
        readFileSync(full, 'utf8')
          .replace(/^[#\s]+/, '')
          .startsWith(SCRUB_EXCLUDE_HEADER)
      )
        continue;
      else bad.push({ path: p, size: s.size });
      if (seen > MAX_WALK_ENTRIES) return;
    }
  };
  walk('');
  return bad.length ? { kind: 'real', entries: bad } : { kind: 'stub' };
}

export interface ScratchGitDeps {
  agentId: string;
  shiftId: string;
  scratch: string;
  /** another shift of the same agent runs (or waits to be resumed) */
  otherShiftOfAgent: () => boolean;
  log: { info(m: string): void; warn(m: string): void };
  /** real content found; raised once per agent and path until the content changes (the caller keeps that state) */
  onRealContent: (agentId: string, path: string, entries: ScratchGitEntry[]) => void;
}

/**
 * Shift start: removes a leftover scrub-stub `.git` in the agent's scratch folder, keeps and reports a real one.
 * Never throws: a failure is logged and the shift starts as before.
 */
export function cleanScratchGit(d: ScratchGitDeps): void {
  try {
    const path = join(d.scratch, '.git');
    try {
      lstatSync(path);
    } catch {
      return; // no .git: nothing to do, nothing to log
    }
    if (d.otherShiftOfAgent()) {
      d.log.info(
        `scratch .git of agent ${d.agentId} left alone for shift ${d.shiftId}: another shift of the agent runs`,
      );
      return;
    }
    const state = classifyScratchGit(d.scratch);
    if (state.kind === 'none') return;
    if (state.kind === 'real') {
      d.onRealContent(d.agentId, path, state.entries);
      return;
    }
    rmSync(path, { recursive: true, force: true });
    d.log.info(
      `removed the leftover scrub stub ${path} of agent ${d.agentId} at the start of shift ${d.shiftId}`,
    );
  } catch (err) {
    d.log.warn(`scratch .git check for agent ${d.agentId}, shift ${d.shiftId} failed: ${String(err)}`);
  }
}
