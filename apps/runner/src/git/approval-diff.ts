import { type ApprovalDiffWire, CHANGED_PATHS_MAX } from '@aom/shared';
import { git } from './git.ts';

/**
 * lean team: the paths changed between the commit the owner approved and the commit a shift starts at. The runner only
 * lists them; the server decides which ones are code. `--no-renames` lists both sides of a move (a rename of `src/a.ts`
 * to `docs/a.md` is not a docs-only change). Never throws: a failure is reported in `error` and the server fails closed.
 */
export async function approvalDiff(cwd: string, from: string, to: string): Promise<ApprovalDiffWire> {
  const fail = (error: string): ApprovalDiffWire => ({ from, to, paths: [], error: error.slice(0, 500) });
  try {
    const known = await git(cwd, ['cat-file', '-e', `${from}^{commit}`]);
    if (known.exitCode !== 0) return fail(`the approved commit ${from.slice(0, 8)} is not in this clone`);
    const r = await git(cwd, [
      '-c',
      'core.quotePath=false',
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      from,
      to,
      '--',
    ]);
    if (r.exitCode !== 0) return fail((r.stderr || r.stdout).trim().split('\n')[0] ?? 'git diff failed');
    const all = r.stdout.split('\0').filter(Boolean);
    return {
      from,
      to,
      paths: all.slice(0, CHANGED_PATHS_MAX),
      ...(all.length > CHANGED_PATHS_MAX ? { truncated: true } : {}),
    };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}
