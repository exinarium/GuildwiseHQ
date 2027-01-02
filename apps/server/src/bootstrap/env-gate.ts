import { streamId } from '@aom/shared';
import { orgScope, userActor } from '../commands/common.ts';
import { rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';

/**
 * The test copy of a bootstrap job starts only after the environment check of its computer ended ready. It waits for
 * one check (`bootstrap_steps.env_check_id`); every newer check of the same project and computer (for example the one
 * that follows a yes on the Desk) becomes the one it waits for. Only `db` and `shared` here, so the environment side
 * can call it without an import loop.
 */

/** The running test copy steps of the project on the computer that wait for their environment (no run yet). */
export async function testCopiesWaitingForEnv(
  tx: Tx,
  projectId: string,
  workstationId: string,
): Promise<{ jobId: string; orgId: string; startedBy: string; attempt: number }[]> {
  return rows(
    tx,
    `SELECT j.id AS "jobId", j.org_id AS "orgId", j.started_by AS "startedBy", s.attempt
       FROM bootstrap_jobs j JOIN bootstrap_steps s ON s.job_id = j.id AND s.step = 'testcopy'
      WHERE j.project_id=$1 AND j.workstation_id=$2 AND j.state='running'
        AND s.state='running' AND s.env_id IS NULL AND s.env_check_id IS NOT NULL`,
    [projectId, workstationId],
  );
}

/** A newer environment check replaces the one each waiting test copy of the project on the computer waits for. */
export async function envCheckRepointEvents(
  tx: Tx,
  projectId: string,
  workstationId: string,
  requestId: string,
): Promise<AppendInput[]> {
  const waiting = await testCopiesWaitingForEnv(tx, projectId, workstationId);
  return waiting.map(
    (w) =>
      ({
        streamId: streamId.bootstrap(w.jobId),
        event: {
          type: 'BootstrapStepEnvCheck',
          payload: { jobId: w.jobId, step: 'testcopy', attempt: w.attempt, requestId },
        },
        actor: userActor(w.startedBy),
        scope: orgScope(w.orgId),
      }) as AppendInput,
  );
}
