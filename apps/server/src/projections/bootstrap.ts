import { BOOTSTRAP_STEPS, type BootstrapStepState, type EventOf, jobStateOf } from '@aom/shared';
import { exec, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { Projector } from '../eventstore/types.ts';

/**
 * Bootstrap jobs (projection of the `Bootstrap*` events): `bootstrap_jobs` and one `bootstrap_steps` row per step.
 * The job state follows from its steps after every step event.
 */
async function refreshJob(tx: Tx, jobId: string, at: Date): Promise<void> {
  const steps = await rows<{ step: (typeof BOOTSTRAP_STEPS)[number]; state: BootstrapStepState }>(
    tx,
    'SELECT step, state FROM bootstrap_steps WHERE job_id=$1',
    [jobId],
  );
  const state = jobStateOf(steps);
  await exec(
    tx,
    `UPDATE bootstrap_jobs SET state=$2, updated_at=$3,
            finished_at = CASE WHEN $2 = 'done' THEN COALESCE(finished_at, $3) ELSE NULL END
      WHERE id=$1`,
    [jobId, state, at],
  );
}

export const bootstrapProjectors: Record<string, Projector> = {
  BootstrapJobStarted: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapJobStarted'>).payload;
    await exec(
      tx,
      `INSERT INTO bootstrap_jobs (id, org_id, project_id, started_by, workstation_id, draft_id, spec, state, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'running',$8,$8) ON CONFLICT (id) DO NOTHING`,
      [
        p.jobId,
        p.orgId,
        p.projectId,
        p.startedBy,
        p.workstationId,
        p.draftId,
        JSON.stringify(p.spec),
        e.createdAt,
      ],
    );
    for (const [i, step] of BOOTSTRAP_STEPS.entries()) {
      const na = p.notApplicable.includes(step);
      await exec(
        tx,
        `INSERT INTO bootstrap_steps (job_id, step, position, state, facts, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (job_id, step) DO NOTHING`,
        [
          p.jobId,
          step,
          i + 1,
          na ? 'skipped' : 'waiting',
          JSON.stringify(na ? { notApplicable: true } : {}),
          e.createdAt,
        ],
      );
    }
    await refreshJob(tx, p.jobId, e.createdAt);
  },
  BootstrapStepStarted: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapStepStarted'>).payload;
    await exec(
      tx,
      `UPDATE bootstrap_steps SET state='running', attempt=$3, command_id=$4,
              env_id = CASE WHEN $7::uuid IS NOT NULL THEN NULL ELSE COALESCE($5, env_id) END,
              env_check_id = COALESCE($7, env_check_id), waiting_for=NULL,
              started_at = CASE WHEN $5::uuid IS NOT NULL AND state='running' THEN started_at ELSE $6 END,
              finished_at=NULL, waiting_on_desk=NULL, updated_at=$6
        WHERE job_id=$1 AND step=$2`,
      [p.jobId, p.step, p.attempt, p.commandId ?? null, p.envId ?? null, e.createdAt, p.envCheckId ?? null],
    );
    await refreshJob(tx, p.jobId, e.createdAt);
  },
  BootstrapStepDone: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapStepDone'>).payload;
    await exec(
      tx,
      `UPDATE bootstrap_steps SET state='done', facts=$3::jsonb, waiting_on_desk=NULL, waiting_for=NULL, finished_at=$4, updated_at=$4,
              started_at=COALESCE(started_at, $4)
        WHERE job_id=$1 AND step=$2`,
      [p.jobId, p.step, JSON.stringify(p.facts), e.createdAt],
    );
    await refreshJob(tx, p.jobId, e.createdAt);
  },
  BootstrapStepFailed: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapStepFailed'>).payload;
    await exec(
      tx,
      `UPDATE bootstrap_steps SET state='failed', error_code=$3, error_facts=$4::jsonb, error_at=$5, finished_at=$5,
              updated_at=$5, waiting_on_desk=NULL, waiting_for=NULL, started_at=COALESCE(started_at, $5), attempt=$6
        WHERE job_id=$1 AND step=$2`,
      [p.jobId, p.step, p.code, JSON.stringify(p.facts), e.createdAt, p.attempt],
    );
    await refreshJob(tx, p.jobId, e.createdAt);
  },
  BootstrapStepNeedsYou: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapStepNeedsYou'>).payload;
    await exec(
      tx,
      `UPDATE bootstrap_steps SET waiting_on_desk=$3, updated_at=$4, waiting_for=$5::jsonb WHERE job_id=$1 AND step=$2`,
      [
        p.jobId,
        p.step,
        p.waitingOnDesk,
        e.createdAt,
        p.deskItemId
          ? JSON.stringify({ deskItemId: p.deskItemId, toolId: p.toolId, toolVersion: p.toolVersion })
          : null,
      ],
    );
  },
  BootstrapStepEnvCheck: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapStepEnvCheck'>).payload;
    await exec(
      tx,
      `UPDATE bootstrap_steps SET env_check_id=$4, waiting_on_desk=NULL, waiting_for=NULL, updated_at=$5
        WHERE job_id=$1 AND step=$2 AND attempt=$3`,
      [p.jobId, p.step, p.attempt, p.requestId, e.createdAt],
    );
  },
  BootstrapStepRetried: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapStepRetried'>).payload;
    await exec(
      tx,
      `UPDATE bootstrap_steps SET state='waiting', attempt=$3, command_id=NULL, started_at=NULL, finished_at=NULL,
              waiting_on_desk=NULL, waiting_for=NULL, env_check_id=NULL, updated_at=$4
        WHERE job_id=$1 AND step=$2`,
      [p.jobId, p.step, p.attempt, e.createdAt],
    );
    await refreshJob(tx, p.jobId, e.createdAt);
  },
  BootstrapStepSkipped: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapStepSkipped'>).payload;
    await exec(
      tx,
      `UPDATE bootstrap_steps SET state='skipped', finished_at=$3, updated_at=$3,
         facts = CASE WHEN $4::boolean THEN COALESCE(facts, '{}'::jsonb) || jsonb_build_object('declined', true, 'declinedToolIds', $5::jsonb) ELSE facts END
       WHERE job_id=$1 AND step=$2`,
      [p.jobId, p.step, e.createdAt, p.reason === 'declined', JSON.stringify(p.toolIds ?? [])],
    );
    await refreshJob(tx, p.jobId, e.createdAt);
  },
  BootstrapJobFinished: async (tx, e) => {
    const p = (e.event as EventOf<'BootstrapJobFinished'>).payload;
    await exec(
      tx,
      `UPDATE bootstrap_jobs SET finished_at=COALESCE(finished_at, $2), updated_at=$2 WHERE id=$1`,
      [p.jobId, e.createdAt],
    );
  },
};
