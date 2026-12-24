import type { RepairResult } from './types.ts';

interface Job {
  action: string;
  since: number;
  result?: RepairResult;
}

/** Long repairs running in the background, per runner (not per shift): `aom repair status --id` reads them. */
const jobs = new Map<string, Job>();

/** Registers a long repair that answered `started`; its end result is kept for `status`. */
export function trackRepairJob(
  id: string,
  action: string,
  run: Promise<RepairResult>,
  now = Date.now(),
): void {
  const job: Job = { action, since: now };
  jobs.set(id, job);
  run.then(
    (r) => {
      job.result = r;
    },
    (e) => {
      job.result = { id, action, decision: 'failed', report: `Failed: ${(e as Error).message}` };
    },
  );
}

/** The result of a repair job, or that it still runs, or that this runner knows no such job (restarted). */
export function repairJobStatus(
  id: string,
): RepairResult | { id: string; running: true; since: string } | { id: string; unknown: true } {
  const j = jobs.get(id);
  if (!j) return { id, unknown: true };
  if (j.result) return j.result;
  return { id, running: true, since: new Date(j.since).toISOString() };
}

/** A long repair of this runner that has not ended yet (a restarted runner knows none). */
export const repairJobRunning = (id: string): boolean => {
  const j = jobs.get(id);
  return !!j && !j.result;
};
