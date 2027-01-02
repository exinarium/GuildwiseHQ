import { isLiveRunState, type RunEnvironmentDto } from '@aom/shared';

/** What grouping needs of a run. */
export type GroupableRun = Pick<
  RunEnvironmentDto,
  'id' | 'workstationId' | 'purpose' | 'cardId' | 'sources' | 'state' | 'createdAt'
>;

/**
 * Tries of the same thing: the same computer, purpose, card and branches. The origin is left out on purpose: a Try again
 * of a try of the run steps starts as a branch run, and both belong to one group.
 */
export const runGroupKey = (e: GroupableRun): string =>
  [
    e.workstationId,
    e.purpose,
    e.cardId ?? '',
    e.sources
      .map((s) => `${s.repoId}:${s.branch}`)
      .sort()
      .join('|'),
  ].join('#');

/** One entry of a run list: the environment shown, and the earlier ended tries under it (newest first). */
export type RunEntry<T extends GroupableRun = RunEnvironmentDto> = { env: T; older: T[] };

const newestFirst = (a: GroupableRun, b: GroupableRun) =>
  Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Groups a run list. A live run is always its own entry (never folded away); the ended tries of its group go under the
 * newest live run of that group. With no live run, the newest ended try is the entry and the rest are its earlier tries.
 * Entries are newest first.
 */
export function groupRuns<T extends GroupableRun>(envs: readonly T[]): RunEntry<T>[] {
  const byKey = new Map<string, T[]>();
  for (const e of envs) {
    const k = runGroupKey(e);
    const list = byKey.get(k);
    if (list) list.push(e);
    else byKey.set(k, [e]);
  }
  const entries: RunEntry<T>[] = [];
  for (const list of byKey.values()) {
    const sorted = [...list].sort(newestFirst);
    const live = sorted.filter((e) => isLiveRunState(e.state));
    const ended = sorted.filter((e) => !isLiveRunState(e.state));
    if (live.length > 0) {
      live.forEach((e, i) => {
        entries.push({ env: e, older: i === 0 ? ended : [] });
      });
    } else if (ended.length > 0) {
      entries.push({ env: ended[0] as T, older: ended.slice(1) });
    }
  }
  return entries.sort((a, b) => newestFirst(a.env, b.env));
}
