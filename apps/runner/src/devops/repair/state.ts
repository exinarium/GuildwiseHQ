import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { RepairStateSummary } from '@aom/shared';
import { git } from '../../git/git.ts';
import type { RepairTarget, RepairTouches } from './types.ts';

export interface FileFact {
  path: string;
  exists: boolean;
  sha256: string | null;
  mode: number | null;
  kind: 'file' | 'symlink' | 'other' | null;
}

/** What a repair may change, read exactly: HEAD, the touched refs, the index, the worktree content, single files. */
export interface RepairState {
  head: { symbolic: string | null; sha: string | null };
  refs: Record<string, string | null>;
  indexKey: string | null;
  contentKey: string | null;
  files: FileFact[];
  dirty: number;
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

export function fileFact(path: string): FileFact {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink())
      return {
        path,
        exists: true,
        sha256: sha256(readlinkSync(path)),
        mode: st.mode & 0o7777,
        kind: 'symlink',
      };
    if (st.isFile())
      return { path, exists: true, sha256: sha256(readFileSync(path)), mode: st.mode & 0o7777, kind: 'file' };
    return { path, exists: true, sha256: null, mode: st.mode & 0o7777, kind: 'other' };
  } catch {
    return { path, exists: false, sha256: null, mode: null, kind: null };
  }
}

/** A loose ref's sha read from the file system (git may refuse to read a broken one), else git's answer. */
async function refSha(target: RepairTarget, ref: string): Promise<string | null> {
  const r = await git(target.worktree, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
  return r.exitCode === 0 ? r.stdout.trim() || null : null;
}

/** The tree of every non-ignored file of the worktree (staged into a scratch copy of the index; the real one is untouched). */
async function contentKeyOf(target: RepairTarget, scratch: string): Promise<string | null> {
  const idx = join(scratch, `content-index-${process.pid}-${Math.random().toString(16).slice(2)}`);
  try {
    const real = join(target.admin, 'index');
    if (existsSync(real)) copyFileSync(real, idx);
    const env = { GIT_INDEX_FILE: idx };
    const add = await git(target.worktree, ['add', '-A', '--', '.'], { env });
    if (add.exitCode !== 0) return null;
    const t = await git(target.worktree, ['write-tree'], { env });
    return t.exitCode === 0 ? t.stdout.trim() : null;
  } finally {
    rmSync(idx, { force: true });
  }
}

export async function captureState(
  target: RepairTarget,
  touches: RepairTouches,
  scratch: string,
): Promise<RepairState> {
  const wt = target.worktree;
  const sym = await git(wt, ['symbolic-ref', '-q', 'HEAD']);
  const head = await git(wt, ['rev-parse', '--verify', '-q', 'HEAD']);
  const refs: Record<string, string | null> = {};
  for (const r of touches.refs) refs[r] = await refSha(target, r);
  const ls = await git(wt, ['ls-files', '--stage', '-z']);
  const status = await git(wt, ['status', '--porcelain', '--untracked-files=all']);
  return {
    head: {
      symbolic: sym.exitCode === 0 ? sym.stdout.trim() || null : null,
      sha: head.exitCode === 0 ? head.stdout.trim() || null : null,
    },
    refs,
    indexKey: ls.exitCode === 0 ? sha256(ls.stdout) : null,
    contentKey: await contentKeyOf(target, scratch),
    files: touches.files.map(fileFact),
    dirty: status.exitCode === 0 ? status.stdout.split('\n').filter((l) => l.trim()).length : 0,
  };
}

/** The differences between two states, in plain words; empty when they are the same. */
export function stateDiff(a: RepairState, b: RepairState): string[] {
  const out: string[] = [];
  if (a.head.symbolic !== b.head.symbolic || a.head.sha !== b.head.sha)
    out.push(`HEAD ${headText(a)} is now ${headText(b)}`);
  for (const r of new Set([...Object.keys(a.refs), ...Object.keys(b.refs)]))
    if ((a.refs[r] ?? null) !== (b.refs[r] ?? null))
      out.push(`${r} ${short(a.refs[r] ?? null)} is now ${short(b.refs[r] ?? null)}`);
  if (a.indexKey !== b.indexKey) out.push('the index differs');
  if (a.contentKey !== b.contentKey) out.push('the worktree files differ');
  const bf = new Map(b.files.map((f) => [f.path, f]));
  for (const f of a.files) {
    const g = bf.get(f.path);
    if (!g || g.exists !== f.exists || g.sha256 !== f.sha256 || g.mode !== f.mode || g.kind !== f.kind)
      out.push(`${f.path} differs`);
  }
  return out;
}

export const sameState = (a: RepairState, b: RepairState): boolean => stateDiff(a, b).length === 0;

const short = (s: string | null): string => (s ? s.slice(0, 8) : 'missing');
export const headText = (s: RepairState): string =>
  s.head.symbolic ? `${s.head.symbolic}@${short(s.head.sha)}` : `detached@${short(s.head.sha)}`;

export const summarize = (s: RepairState): RepairStateSummary => ({
  head: headText(s),
  refs: s.refs,
  dirty: s.dirty,
});
