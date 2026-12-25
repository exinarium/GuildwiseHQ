import { git } from '../git/git.ts';
import {
  GraphIndexError,
  type IndexOptions,
  type IndexOutcome,
  type IndexTreeOptions,
  indexTree,
  type WorkInput,
} from './core.ts';
import { changedPaths, isAncestor, lsTree, resolveCommit } from './gitio.ts';
import { readManifest } from './store.ts';
import { readWork } from './work.ts';

/** A merge that asked for this update: its card ref and title (from the server) and the commit it produced. */
export interface MergeRef {
  ref: string;
  title: string;
  at: string;
  commit: string;
}

export interface UpdateOptions extends Omit<IndexOptions, 'commit' | 'update'> {
  /** The commit a merge produced: the graph is brought to it. */
  toCommit: string;
  /**
   * Earlier merges this update absorbed (a newer merge replaced their waiting update, src/graph/queue.ts), in arrival
   * order: each still gets its entry in the work layer. `work` is the merge of `toCommit` itself.
   */
  merges?: MergeRef[];
}

export interface UpdateOutcome extends IndexOutcome {
  /** The commit the manifest recorded before this update (absent: there was no graph). */
  fromCommit?: string;
  /** Files added, changed or removed between the two commits (all files for a full re-index). */
  filesChanged: number;
  /** The update fell back to a full index (no graph yet, a commit unknown here, or the old commit is no ancestor). */
  fullReindex: boolean;
}

/**
 * What the runner prepared for one graph job: every `git()` call is done (they need the runner process's guards), and
 * `job` is what `indexTree` runs, in the graph worker process or in this one.
 */
export type PreparedJob =
  | { done: UpdateOutcome }
  | {
      job: IndexTreeOptions & { tree: string };
      /** Set for an update: what the answer to the server says about it. */
      update?: { fromCommit?: string; changed: number | null; fullReindex: boolean };
    };

const NO_PHASES = { tree: 0, cacheLoad: 0, files: 0, parse: 0, cacheSave: 0, build: 0, render: 0, write: 0 };

/**
 * The main-thread part of `graph.index`: resolve the commit and read its tree. `merges` are updates a waiting index
 * absorbed (src/graph/queue.ts): their work-layer entries are kept.
 */
export async function prepareIndex(opts: IndexOptions & { merges?: MergeRef[] }): Promise<PreparedJob> {
  const commit = opts.commit ?? (await resolveCommit(opts.repoPath, opts.ref));
  if (!commit) throw new GraphIndexError('no_commit');
  const tree = await lsTree(opts.repoPath, commit);
  const { ref: _ref, work, merges, ...rest } = opts;
  const works: WorkInput[] = [];
  for (const m of merges ?? []) {
    const known = (await git(opts.repoPath, ['cat-file', '-e', `${m.commit}^{commit}`])).exitCode === 0;
    const own = known ? await changedPaths(opts.repoPath, `${m.commit}^`, m.commit) : null;
    works.push({
      ref: m.ref,
      title: m.title,
      at: m.at,
      paths: own ? [...own.changed, ...own.deleted] : [],
      ...(known ? { commit: m.commit } : {}),
    });
  }
  if (work) works.push(work);
  return { job: { ...rest, commit, tree, ...(works.length ? { works } : {}) } };
}

/**
 * The main-thread part of `graph.update` (docs/design/project-graphs.md section 6): the manifest, the git checks (known
 * commit, ancestor, changed paths) and the tree, all through the runner's `git()`. Small, bounded work: the O(files) part
 * is `indexTree`.
 */
export async function prepareUpdate(opts: UpdateOptions): Promise<PreparedJob> {
  const manifest = readManifest(opts.graphDir);
  const entry = manifest?.repos.find((r) => r.repoKey === opts.repoKey);
  const known = (await git(opts.repoPath, ['cat-file', '-e', `${opts.toCommit}^{commit}`])).exitCode === 0;
  const merges: MergeRef[] = [
    ...(opts.merges ?? []),
    ...(opts.work
      ? [{ ref: opts.work.ref, title: opts.work.title, at: opts.work.at, commit: opts.toCommit }]
      : []),
  ];
  // already there (the same merge reported twice): nothing to do, and it is not a merge for the communities' count
  const noted = (() => {
    if (merges.length === 0) return true;
    const have = readWork(opts.graphDir, opts.repoKey);
    return merges.every((m) => have.some((w) => w.ref === m.ref && w.commit === m.commit));
  })();
  if (entry && known && entry.commit === opts.toCommit && noted)
    return {
      done: {
        commit: entry.commit,
        files: entry.files,
        nodes: entry.nodes,
        edges: entry.edges,
        modules: entry.modules,
        parseErrors: entry.parseErrors,
        parseFailures: 0,
        written: 0,
        unchanged: 0,
        deleted: 0,
        cacheHits: 0,
        cacheMisses: 0,
        symbolsInVault: entry.symbolsInVault,
        communitiesReused: true,
        durationMs: 0,
        parsed: 0,
        phases: { ...NO_PHASES },
        fromCommit: entry.commit,
        filesChanged: 0,
        fullReindex: false,
      },
    };
  let fullReindex = !entry || !known;
  let changed: { changed: string[]; deleted: string[] } | null = null;
  if (entry && known && entry.commit !== opts.toCommit) {
    if (!(await isAncestor(opts.repoPath, entry.commit, opts.toCommit))) fullReindex = true;
    else {
      changed = await changedPaths(opts.repoPath, entry.commit, opts.toCommit);
      if (!changed) fullReindex = true;
    }
  }
  const paths = changed ? [...changed.changed, ...changed.deleted] : [];
  // the modules a merge touched: what its own commit changed against its first parent (the card's work, not the gap
  // since the last update)
  const works: WorkInput[] = [];
  for (const m of merges) {
    const mine = m.commit === opts.toCommit;
    const mKnown = mine
      ? known
      : (await git(opts.repoPath, ['cat-file', '-e', `${m.commit}^{commit}`])).exitCode === 0;
    let workPaths: string[] = [];
    if (mKnown) {
      const own = await changedPaths(opts.repoPath, `${m.commit}^`, m.commit);
      workPaths = own ? [...own.changed, ...own.deleted] : paths;
    } else if (!mine && known) workPaths = paths;
    works.push({
      ref: m.ref,
      title: m.title,
      at: m.at,
      paths: workPaths,
      ...(mine ? {} : mKnown ? { commit: m.commit } : {}),
    });
  }
  const commit = known ? opts.toCommit : await resolveCommit(opts.repoPath, opts.ref);
  if (!commit) throw new GraphIndexError('no_commit');
  const tree = await lsTree(opts.repoPath, commit);
  const { ref: _ref, work: _work, merges: _merges, toCommit: _to, ...rest } = opts;
  return {
    job: { ...rest, commit, tree, update: !fullReindex, ...(works.length ? { works } : {}) },
    update: {
      ...(entry ? { fromCommit: entry.commit } : {}),
      changed: fullReindex ? null : paths.length,
      fullReindex,
    },
  };
}

/** The answer of an update from the prepared job and what `indexTree` returned. */
export function updateOutcome(
  prepared: NonNullable<Extract<PreparedJob, { job: unknown }>['update']>,
  out: IndexOutcome,
): UpdateOutcome {
  return {
    ...out,
    ...(prepared.fromCommit ? { fromCommit: prepared.fromCommit } : {}),
    filesChanged: prepared.changed ?? out.files,
    fullReindex: prepared.fullReindex,
  };
}

/**
 * Brings a repository's graph to the commit a merge produced (docs/design/project-graphs.md section 6), in this process.
 * The per-file facts cache is keyed by blob id, so only the files that changed between the two commits are parsed again;
 * the resolver then runs over the facts of all files, which gives exactly the graph a full index of that commit would give
 * (the changed files' links into unchanged files and the unchanged files' links into changed ones included), and only the
 * shards whose bytes changed are written. A force-push or rebase (the recorded commit is not an ancestor) is a full index.
 */
export async function updateRepository(opts: UpdateOptions): Promise<UpdateOutcome> {
  const t0 = Date.now();
  const p = await prepareUpdate(opts);
  if ('done' in p) return p.done;
  const out = await indexTree(p.job);
  return updateOutcome(p.update ?? { changed: null, fullReindex: true }, {
    ...out,
    durationMs: Date.now() - t0,
  });
}
