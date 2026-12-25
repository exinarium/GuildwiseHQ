import {
  MERGE_CHECK_LOG_MAX,
  type MergeCheckJobInput,
  type MergeCheckJobView,
  type MergeCheckLog,
  type MergeCheckProgressPayload,
  type MergeCheckReasonKind,
  type MergeCheckRunPayload,
  type MergeCheckRunResult,
} from '@aom/shared';
import { revParseTree } from '../git/git.ts';

/** What the command needs of the service: the runner's `MergeCheckClient`, a fake in tests. */
export interface MergeCheckService {
  get(jobId: string, waitMs?: number): Promise<MergeCheckJobView | null>;
  submit(job: MergeCheckJobInput): Promise<MergeCheckJobView>;
  cancel(jobId: string): Promise<boolean>;
  logs(jobId: string, name: string): Promise<string | null>;
}

export interface MergeCheckCommandDeps {
  service: MergeCheckService;
  /** origin's tip of `branch` in the repository's clone (fetched first); `why` when it cannot be read. */
  originTip: (remoteUrlNormalized: string, branch: string) => Promise<{ sha: string } | { why: string }>;
  /** `<commit>^{tree}` in the repository's clone; null when unknown. */
  treeOf: (remoteUrlNormalized: string, commit: string) => Promise<string | null>;
  /** Best-effort progress to the server (`mergecheck.progress`). */
  progress: (p: MergeCheckProgressPayload) => void;
  /** The service's own job limit in minutes, when known. */
  jobLimitMin?: () => number | undefined;
  now?: () => number;
  /** Long-poll wait per request; small in tests. */
  waitMs?: number;
  /** Poll failures in a row before the job is given up as unavailable. */
  pollRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The runner's `treeOf`: the tree of `commit` in the repository's local clone, null when there is no clone or no such
 * commit. The server keys what fails on a working branch by this tree, so it must be the real tree id.
 */
export function cloneTreeOf(
  findRepo: (remoteUrlNormalized: string) => Promise<{ localPath: string } | undefined | null>,
): MergeCheckCommandDeps['treeOf'] {
  return async (remote, commit) => {
    const repo = await findRepo(remote);
    return repo ? revParseTree(repo.localPath, commit) : null;
  };
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The runner side of the merge-check queue (GWP-592 section 4.5): `mergecheck.run` hands one job to the workstation's
 * merge-check service and answers with its result, the tree of the tested base and the logs of the failed suites;
 * `mergecheck.cancel` withdraws a job. A redelivered command finds its job in the service by id and only waits again,
 * so a job is never submitted twice. Whatever happens is an answer, never an exception.
 */
export class MergeCheckCommands {
  constructor(private readonly deps: MergeCheckCommandDeps) {}

  async run(payload: MergeCheckRunPayload): Promise<MergeCheckRunResult> {
    const { job } = payload;
    const now = this.deps.now ?? Date.now;
    const notRun = (reasonKind: MergeCheckReasonKind, reason: string): MergeCheckRunResult => {
      const t = now();
      return {
        jobId: job.jobId,
        status: 'not_run',
        reason: reason.slice(0, 500),
        reasonKind,
        tested: null,
        conflict: null,
        suites: [],
        attempts: 1,
        startedAt: t,
        finishedAt: t,
        durationMs: 0,
        baseTree: null,
        logs: [],
      };
    };
    let view: MergeCheckJobView | null;
    try {
      view = await this.deps.service.get(job.jobId);
    } catch (err) {
      return notRun('unavailable', `the merge-check service is not available: ${errMsg(err)}`);
    }
    if (!view) {
      let commit = job.base.commit;
      if (!commit) {
        const tip = await this.deps
          .originTip(job.repo.remoteUrlNormalized, job.base.branch)
          .catch((err: unknown) => ({ why: errMsg(err) }));
        if ('why' in tip)
          return notRun('checkout', `origin's ${job.base.branch} could not be read: ${tip.why}`);
        commit = tip.sha;
      }
      try {
        view = await this.deps.service.submit({ ...job, base: { branch: job.base.branch, commit } });
      } catch (err) {
        return notRun('unavailable', `the merge-check service did not take the job: ${errMsg(err)}`);
      }
    }
    let told = false;
    let failures = 0;
    const retries = this.deps.pollRetries ?? 5;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    while (view.state !== 'done') {
      if (view.state === 'running' && !told) {
        told = true;
        const limit = this.deps.jobLimitMin?.();
        this.deps.progress({
          jobId: job.jobId,
          phase: 'started',
          ...(job.base.commit ? { baseSha: job.base.commit } : {}),
          ...(limit ? { jobLimitMin: limit } : {}),
        });
      }
      try {
        const next = await this.deps.service.get(job.jobId, this.deps.waitMs ?? 25_000);
        if (!next) return notRun('interrupted', 'the merge-check service lost the job');
        view = next;
        failures = 0;
      } catch (err) {
        if (++failures > retries)
          return notRun('unavailable', `the merge-check service stopped answering: ${errMsg(err)}`);
        await sleep(2_000);
      }
    }
    const result = view.result;
    if (!result) return notRun('runner_error', 'the merge-check service ended the job without a result');
    const baseTree = result.tested
      ? await this.deps.treeOf(job.repo.remoteUrlNormalized, result.tested.base).catch(() => null)
      : null;
    const logs: MergeCheckLog[] = [];
    for (const s of result.suites) {
      if (s.outcome === 'passed' || !s.log) continue;
      const text = await this.deps.service.logs(job.jobId, s.log).catch(() => null);
      if (text) logs.push({ suite: s.name.slice(0, 60), text: text.slice(-MERGE_CHECK_LOG_MAX) });
    }
    return { ...result, baseTree, logs };
  }

  /** `mergecheck.cancel`: the card left the queue; false when the service had nothing to cancel. */
  async cancel(jobId: string): Promise<{ cancelled: boolean }> {
    try {
      return { cancelled: await this.deps.service.cancel(jobId) };
    } catch {
      return { cancelled: false };
    }
  }
}
