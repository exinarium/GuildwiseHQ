import { HANDOFF_CONCURRENCY_MAX } from '@aom/shared';

export interface ConcurrencyInput {
  /** `os.availableParallelism()` of this workstation. */
  cpus: number;
  /** Do the checks get a sandbox and a network namespace of their own here (so concurrent runs share no ports)? */
  isolated: boolean;
  /** The runner config key `handoffChecksConcurrency`: replaces half the CPUs. */
  override?: number | undefined;
  /** How many handoffs run their checks in this runner right now (this one included). */
  busy?: number | undefined;
  /** How many unit runs this handoff has. */
  jobs: number;
}

/** How many handoff unit runs may run at once on this workstation (docs/RUNNER.md "Handoff checks", parallel unit runs). */
export function handoffConcurrency(i: ConcurrencyInput): number {
  if (!i.isolated || i.jobs <= 1) return 1;
  const base = i.override ?? (i.cpus <= 2 ? 1 : Math.floor(i.cpus / 2));
  const share = Math.floor(base / Math.max(1, i.busy ?? 1));
  return Math.max(1, Math.min(share, i.jobs, HANDOFF_CONCURRENCY_MAX));
}

/**
 * Runs `run(job, ix)` for every job with at most `limit` at once. A job waits while another running job holds one of its
 * `keys` (compared case-insensitively). Jobs start in index order whenever they can: the first waiting job whose keys
 * are free. Returns the results by index. With `limit` 1 this is the plain sequential loop in job order. `run` is
 * expected never to reject; a throw is turned into `onThrow`'s row so that the scheduler cannot hang.
 */
export async function runScheduled<J, R>(
  jobs: readonly J[],
  limit: number,
  keys: (j: J) => readonly string[],
  run: (j: J, ix: number) => Promise<R>,
  onThrow: (j: J, ix: number, err: unknown) => R,
): Promise<R[]> {
  const results: R[] = new Array(jobs.length);
  const max = Math.max(1, Math.floor(limit));
  const jobKeys = jobs.map((j) => [...new Set(keys(j).map((k) => k.toLowerCase()))]);
  const pending: number[] = jobs.map((_, ix) => ix);
  const held = new Set<string>();
  let running = 0;
  return await new Promise<R[]>((resolveAll) => {
    const pump = (): void => {
      for (let p = 0; p < pending.length && running < max; ) {
        const ix = pending[p] as number;
        const ks = jobKeys[ix] as string[];
        if (ks.some((k) => held.has(k))) {
          p++;
          continue;
        }
        pending.splice(p, 1);
        for (const k of ks) held.add(k);
        running++;
        const done = (r: R): void => {
          results[ix] = r;
          for (const k of ks) held.delete(k);
          running--;
          pump();
        };
        let started: Promise<R>;
        try {
          started = run(jobs[ix] as J, ix);
        } catch (err) {
          started = Promise.resolve(onThrow(jobs[ix] as J, ix, err));
        }
        started.then(done, (err) => done(onThrow(jobs[ix] as J, ix, err)));
      }
      if (pending.length === 0 && running === 0) resolveAll(results);
    };
    pump();
  });
}
