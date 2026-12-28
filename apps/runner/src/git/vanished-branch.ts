import { existsSync, readFileSync } from 'node:fs';
import { git, hasCommit } from './git.ts';

export interface VanishedBranch {
  /** The name HEAD points at (`refs/heads/<branch>`), or empty when HEAD is not a branch. */
  branch: string;
  /** A trusted tip that still exists in the clone, or null. */
  restorable: string | null;
  /** The last sha in the worktree's own HEAD reflog (writable by the agent session: a hint for the note only). */
  hint: string | null;
}

/** The last non-zero sha the worktree's HEAD reflog moved to, or null. */
async function reflogHint(worktree: string): Promise<string | null> {
  const p = await git(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD']);
  const file = p.stdout.trim();
  if (p.exitCode !== 0 || !file || !existsSync(file)) return null;
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const sha = (lines[i] ?? '').split(' ')[1] ?? '';
      if (/^[0-9a-f]{40,64}$/.test(sha) && !/^0+$/.test(sha)) return sha;
    }
  } catch {}
  return null;
}

/**
 * HEAD points at a branch that does not exist, and the branch had commits before. Null when HEAD resolves, or when this
 * is a truly empty repository (no trusted tip, no HEAD reflog entry and no commit anywhere in the clone).
 */
export async function vanishedBranch(worktree: string, trusted: string[]): Promise<VanishedBranch | null> {
  if ((await git(worktree, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).exitCode === 0) return null;
  const sym = (await git(worktree, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim();
  const branch = sym.startsWith('refs/heads/') ? sym.slice('refs/heads/'.length) : '';
  const hint = await reflogHint(worktree);
  const any = (await git(worktree, ['rev-list', '-n', '1', '--all'])).stdout.trim();
  if (trusted.length === 0 && !hint && !any) return null;
  let restorable: string | null = null;
  for (const sha of trusted)
    if (sha && (await hasCommit(worktree, sha))) {
      restorable = sha;
      break;
    }
  return { branch, restorable, hint };
}

/** Creates `refs/heads/<branch>` at `sha` only while it is absent. No index and no file is touched. */
export async function restoreBranch(
  worktree: string,
  branch: string,
  sha: string,
  why: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!branch) return { ok: false, reason: 'HEAD is not on a branch' };
  const r = await git(worktree, [
    'update-ref',
    '-m',
    why,
    `refs/heads/${branch}`,
    sha,
    '0'.repeat(sha.length),
  ]);
  if (r.exitCode === 0) return { ok: true };
  // another process may have put the branch back meanwhile
  if ((await git(worktree, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).exitCode === 0)
    return { ok: true };
  return { ok: false, reason: (r.stderr || r.stdout).trim().slice(0, 300) };
}
