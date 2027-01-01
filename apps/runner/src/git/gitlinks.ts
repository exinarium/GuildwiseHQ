import { git } from './git.ts';

/** The mode git gives a submodule entry (a gitlink). */
export const GITLINK_MODE = '160000';

/** The gitlinks of the worktree's index (mode 160000, stage 0): path -> pinned commit, in index order. */
export async function gitlinks(worktree: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const r = await git(worktree, ['ls-files', '-s', '-z']);
  if (r.exitCode !== 0) return out;
  for (const entry of r.stdout.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, sha, stage] = entry.slice(0, tab).split(' ');
    if (mode === GITLINK_MODE && sha && stage === '0') out.set(entry.slice(tab + 1), sha);
  }
  return out;
}

/**
 * The gitlinks of a commit (no checkout, nothing moved): path -> pinned commit for each of `paths` that is a submodule
 * entry there. Empty when the commit cannot be read.
 */
export async function gitlinksAt(
  repo: string,
  commit: string,
  paths: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length) return out;
  const r = await git(repo, ['ls-tree', '-r', '-z', commit, '--', ...paths.map((p) => `:(literal,top)${p}`)]);
  if (r.exitCode !== 0) return out;
  for (const entry of r.stdout.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, sha] = entry.slice(0, tab).split(' ');
    if (mode === GITLINK_MODE && type === 'commit' && sha) out.set(entry.slice(tab + 1), sha);
  }
  return out;
}
