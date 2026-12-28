import { EMPTY_BLOB, isSandboxStubName } from '../adapters/sandbox-placeholders.ts';
import { commitIn, gitIn, type MergeRepo, mergeTrees, type TreeMerge } from './merge-repo.ts';

/** Only inside the private merge repository: the commit is never reachable from a branch. */
const TEMP_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'runner',
  GIT_AUTHOR_EMAIL: 'runner@localhost',
  GIT_COMMITTER_NAME: 'runner',
  GIT_COMMITTER_EMAIL: 'runner@localhost',
};

/** Stub names that `rev` holds as an empty regular file (mode 100644 or 100755): committed sandbox placeholders. */
export async function committedPlaceholders(mr: MergeRepo, rev: string): Promise<string[]> {
  const r = await gitIn(mr, ['ls-tree', '-z', rev]);
  if (r.exitCode !== 0) return [];
  const out: string[] = [];
  for (const e of r.stdout.split('\0')) {
    const x = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(e);
    if (x && x[2] === EMPTY_BLOB && isSandboxStubName(x[3] as string)) out.push(x[3] as string);
  }
  return out;
}

/**
 * {@link mergeTrees}(head, incoming). When it conflicts on a committed empty placeholder (a conflicted path equal to the
 * name, under `name/` or `name~...`), the merge is made again from a temporary commit: the tree of `head` without those
 * placeholders (parent `head`, kept only in the private merge repository). A placeholder is never work, so the incoming
 * folder wins. Returns that result when it is clean (`dropped` names the placeholders), else the first result.
 */
export async function mergeTreesOverPlaceholders(
  mr: MergeRepo,
  head: string,
  incoming: string,
): Promise<TreeMerge & { dropped?: string[] }> {
  const first = await mergeTrees(mr, head, incoming);
  if (first.kind !== 'conflict') return first;
  const stubs = await committedPlaceholders(mr, head);
  const hit = stubs.filter((n) =>
    first.files.some((f) => f === n || f.startsWith(`${n}/`) || f.startsWith(`${n}~`)),
  );
  if (hit.length === 0) return first;
  const ls = await gitIn(mr, ['ls-tree', '-z', head]);
  if (ls.exitCode !== 0) return first;
  const kept = ls.stdout.split('\0').filter((e) => e && !hit.includes(e.slice(e.indexOf('\t') + 1)));
  const made = await gitIn(mr, ['mktree', '-z'], { input: `${kept.join('\0')}\0` });
  const tree = made.stdout.trim();
  if (made.exitCode !== 0 || !tree) return first;
  try {
    const temp = await commitIn(mr, {
      tree,
      parents: [head],
      messages: ['placeholders taken out'],
      env: TEMP_ENV,
      unsigned: true,
    });
    const second = await mergeTrees(mr, temp, incoming);
    return second.kind === 'clean' ? { ...second, dropped: hit } : first;
  } catch {
    return first;
  }
}
