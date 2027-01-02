import { normalizeRemoteUrl, type RunSourceReason } from '@aom/shared';
import { git } from '../git/git.ts';
import { gitlinksAt } from '../git/gitlinks.ts';
import { ensureCommitInClone } from '../git/submodule-fill.ts';
import { readSubmodules } from '../git/submodule-pin.ts';
import type { GitAuth } from '../git/worktrees.ts';

/** A repository of the environment that is a submodule of the card's repository: the commit it runs at and why. */
export interface PinnedSource {
  commit: string;
  reason: Extract<RunSourceReason, { kind: 'pinned' | 'pin_changed' }>;
}

/** The card's commit pins a repository of the environment at a commit its local clone does not have (even after a fetch). */
export class PinMissingError extends Error {}

export interface ResolvePinsArgs {
  /** The local clone of the card's repository (read only: nothing is checked out or moved). */
  cardClone: string;
  cardRepoId: string;
  cardRepoName: string;
  /** The commit the environment runs the card's repository at. */
  cardCommit: string;
  /** The commit of the card's base branch (the pin at its merge base with the card decides `pin_changed`); null: unknown. */
  baseCommit: string | null;
  /** The other repositories of the environment and their local clones. */
  sources: Array<{ repoId: string; name: string; remoteUrlNormalized: string; clone: string }>;
  auth?: GitAuth;
}

/**
 * The repositories of the environment that are submodules of the card's repository at `cardCommit`: the commit that
 * commit pins and why. Read only (`config --blob`, `ls-tree`, `merge-base` on the clone); a pin the submodule repository's
 * clone lacks is fetched by `ensureCommitInClone` (the existing fetch path), and when it is still missing this throws
 * `PinMissingError` naming the path, the repository and the full SHA. Repositories that are not submodules are not in the map.
 */
export async function resolveSubmodulePins(args: ResolvePinsArgs): Promise<Map<string, PinnedSource>> {
  const out = new Map<string, PinnedSource>();
  const others = args.sources.filter((s) => s.repoId !== args.cardRepoId);
  if (!others.length) return out;
  const origin = (await git(args.cardClone, ['remote', 'get-url', 'origin'])).stdout.trim();
  const subs = await readSubmodules(args.cardClone, origin, { at: args.cardCommit });
  if (!subs.length) return out;
  const pins = await gitlinksAt(
    args.cardClone,
    args.cardCommit,
    subs.map((s) => s.path),
  );
  let mergeBase: string | null | undefined;
  for (const source of others) {
    const wanted = normalizeRemoteUrl(source.remoteUrlNormalized);
    const matches = subs
      .filter((s) => s.normalized === wanted && pins.has(s.path))
      .map((s) => ({ path: s.path, pin: pins.get(s.path) as string }));
    const first = matches[0];
    if (!first) continue; // not a submodule of the card's repository: it runs at its working branch
    const other = matches.find((m) => m.pin !== first.pin);
    if (other)
      throw new PinMissingError(
        `${args.cardRepoName} pins ${source.name} at two different commits (${first.path} at ${first.pin}, ${other.path} at ${other.pin}), so the environment cannot choose one`,
      );
    if (mergeBase === undefined)
      mergeBase = await mergeBaseOf(args.cardClone, args.cardCommit, args.baseCommit);
    const basePin = mergeBase
      ? ((await gitlinksAt(args.cardClone, mergeBase, [first.path])).get(first.path) ?? null)
      : null;
    const by = { byRepoId: args.cardRepoId, byRepoName: args.cardRepoName, path: first.path };
    const reason: PinnedSource['reason'] =
      mergeBase && basePin !== first.pin
        ? { kind: 'pin_changed', ...by, basePin }
        : { kind: 'pinned', ...by };
    if (!(await ensureCommitInClone(source.clone, first.pin, args.auth)))
      throw new PinMissingError(
        `submodule ${first.path} of ${args.cardRepoName} pins ${source.name} at ${first.pin}, but that commit is not in the local clone of ${source.name} even after a fetch, so the environment was not started at another commit. Push that commit or fix the pin.`,
      );
    out.set(source.repoId, { commit: first.pin, reason });
  }
  return out;
}

/** The merge base of the card's commit and its base branch's commit; null when it cannot be read (the reason is then `pinned`). */
async function mergeBaseOf(
  clone: string,
  cardCommit: string,
  baseCommit: string | null,
): Promise<string | null> {
  if (!baseCommit) return null;
  const r = await git(clone, ['merge-base', cardCommit, baseCommit]);
  const sha = r.stdout.trim();
  return r.exitCode === 0 && sha ? sha : null;
}
