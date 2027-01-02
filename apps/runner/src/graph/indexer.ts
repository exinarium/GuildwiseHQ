import { GraphIndexError, type IndexOptions, type IndexOutcome, indexTree } from './core.ts';
import { listTree, resolveCommit } from './gitio.ts';

export {
  DEFAULT_MAX_EXPORT_NODES,
  GraphIndexError,
  type IndexOptions,
  type IndexOutcome,
  type IndexPhases,
  type IndexTreeOptions,
  indexTree,
  type WorkInput,
} from './core.ts';

/**
 * One full index of a repository at a commit, in this process: resolve the commit and list its tree (`git()`, in the
 * runner), then `indexTree` (src/graph/core.ts). The runner's graph service runs the second part in the graph worker
 * process instead (src/graph/job.ts); this form is for `aom-runner graph-check` and the tests.
 */
export async function indexRepository(opts: IndexOptions): Promise<IndexOutcome> {
  const t0 = Date.now();
  const commit = opts.commit ?? (await resolveCommit(opts.repoPath, opts.ref));
  if (!commit) throw new GraphIndexError('no_commit');
  const tree = await listTree(opts.repoPath, commit);
  const treeMs = Date.now() - t0;
  const { ref: _ref, work, ...rest } = opts;
  const out = await indexTree({ ...rest, commit, tree, ...(work ? { works: [work] } : {}) });
  return { ...out, durationMs: Date.now() - t0, phases: { ...out.phases, tree: out.phases.tree + treeMs } };
}
