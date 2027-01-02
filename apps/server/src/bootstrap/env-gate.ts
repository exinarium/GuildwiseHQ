import { streamId } from '@aom/shared';
import { orgScope, userActor } from '../commands/common.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';

/**
 * The computer's hold on the environment check a setup test copy waits for (a check the computer holds until a person
 * says yes), on its own or in a grouped hold that names the check among its members. Null when the check was never
 * held. `open` while the person has not answered yet; `closedAt` when the hold left the computer's list (approved,
 * denied, expired or gone).
 */
export async function envCheckHoldOf(
  db: Queryable,
  workstationId: string,
  requestId: string,
): Promise<{ open: boolean; deskItemId: string | null; closedAt: Date | null } | null> {
  const r = await one(
    db,
    `SELECT h.closed_at, h.desk_item_id FROM workstation_holds h
       JOIN runner_commands c ON c.id::text = h.command_id OR c.id::text = ANY(h.member_command_ids)
      WHERE h.workstation_id=$1 AND c.type='env.ensure' AND c.payload->>'requestId'=$2
      ORDER BY (h.closed_at IS NULL) DESC, h.held_at DESC
      LIMIT 1`,
    [workstationId, requestId],
  );
  if (!r) return null;
  return {
    open: r.closed_at === null,
    deskItemId: (r.desk_item_id as string | null) ?? null,
    closedAt: (r.closed_at as Date | null) ?? null,
  };
}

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
