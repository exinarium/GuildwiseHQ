import {
  BOOTSTRAP_WORDS,
  type BootstrapErrorCode,
  type BootstrapFacts,
  type BootstrapStepDto,
  type BootstrapStepKey,
  BootstrapStepKeySchema,
  DEVOPS_REQUEST_OPEN,
  type DevopsShift,
  failureText,
  stepTitle,
} from '@aom/shared';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { specOf } from './engine.ts';

/** A DevOps request filed with "Ask ... to look" on a failed Start-the-project step. */
export type BootstrapRequestRow = { id: string; status: string; created_at: Date; step: string };

const isOpen = (status: string): boolean => (DEVOPS_REQUEST_OPEN as readonly string[]).includes(status);

/** The open DevOps request for this job and step, if any (run inside the append lock, it guards a second press). */
export async function openBootstrapRequest(
  db: Queryable,
  jobId: string,
  step: BootstrapStepKey,
): Promise<{ id: string } | undefined> {
  return one<{ id: string }>(
    db,
    `SELECT id FROM devops_requests
      WHERE context->>'requestKind' = 'bootstrap' AND context->>'jobId' = $1 AND context->>'step' = $2
        AND status = ANY($3::text[])
      ORDER BY created_at DESC LIMIT 1`,
    [jobId, step, [...DEVOPS_REQUEST_OPEN]],
  );
}

/** The latest DevOps request of each step of the job. */
export async function latestBootstrapRequests(
  db: Queryable,
  jobId: string,
): Promise<Map<string, BootstrapRequestRow>> {
  const list = await rows<BootstrapRequestRow>(
    db,
    `SELECT DISTINCT ON (context->>'step') id, status, created_at, context->>'step' AS step
       FROM devops_requests
      WHERE context->>'requestKind' = 'bootstrap' AND context->>'jobId' = $1
      ORDER BY context->>'step', created_at DESC, id`,
    [jobId],
  );
  return new Map(list.map((r) => [r.step, r]));
}

/**
 * What the step page says about the step's DevOps request: open whatever the step state is; finished or stopped only
 * when it was asked after the step's latest failure (an older request says nothing about the current failure).
 */
export function devopsHelpOf(
  req: BootstrapRequestRow | undefined,
  errorAt: Date | null,
  name: string,
): BootstrapStepDto['devopsHelp'] {
  if (!req) return undefined;
  if (isOpen(req.status))
    return { requestId: req.id, state: 'open', text: BOOTSTRAP_WORDS.devopsLooking(name) };
  if (errorAt && req.created_at.getTime() < errorAt.getTime()) return undefined;
  if (req.status === 'done')
    return { requestId: req.id, state: 'finished', text: BOOTSTRAP_WORDS.devopsFinished(name) };
  if (req.status === 'failed' || req.status === 'cancelled')
    return { requestId: req.id, state: 'stopped', text: BOOTSTRAP_WORDS.devopsStopped(name) };
  return undefined;
}

/**
 * The `bootstrap` part of a DevOps shift: the failed step of the request's own job, on the request's own computer and
 * organization. Undefined for another kind, or when the job is gone (the summary still carries the facts).
 */
export async function bootstrapBriefFor(db: Queryable, req: Row): Promise<DevopsShift['bootstrap']> {
  const c = (req.context ?? {}) as { requestKind?: unknown; jobId?: unknown; step?: unknown };
  if (c.requestKind !== 'bootstrap' || typeof c.jobId !== 'string') return undefined;
  const step = BootstrapStepKeySchema.safeParse(c.step);
  if (!step.success) return undefined;
  const job = await one(db, 'SELECT * FROM bootstrap_jobs WHERE id=$1 AND org_id=$2 AND workstation_id=$3', [
    c.jobId,
    req.org_id,
    req.workstation_id,
  ]);
  if (!job) return undefined;
  const row = await one(db, 'SELECT * FROM bootstrap_steps WHERE job_id=$1 AND step=$2', [job.id, step.data]);
  const project = await one(db, 'SELECT key, name FROM projects WHERE id=$1', [job.project_id]);
  const ws = await one(db, 'SELECT name FROM workstations WHERE id=$1', [job.workstation_id]);
  const spec = specOf(job);
  const computer = (ws?.name as string | undefined) ?? 'this computer';
  const code = (row?.error_code as BootstrapErrorCode | null) ?? null;
  const facts = (row?.error_facts ?? {}) as BootstrapFacts;
  return {
    projectName: ((project?.name as string | undefined) ?? spec.projectName).slice(0, 200),
    projectKey: ((project?.key as string | undefined) ?? spec.projectKey).slice(0, 40),
    jobId: job.id as string,
    step: step.data,
    stepTitle: stepTitle(step.data, spec, computer).slice(0, 300),
    ...(typeof row?.attempt === 'number' ? { attempt: row.attempt } : {}),
    errorCode: code ?? 'unknown',
    ...(code ? { errorTitle: failureText(code, facts, spec, computer).title.slice(0, 500) } : {}),
    ...(typeof facts.exitCode === 'number' ? { exitCode: facts.exitCode } : {}),
  };
}
