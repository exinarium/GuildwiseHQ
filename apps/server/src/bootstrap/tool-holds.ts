import { type BootstrapStepKey, nextStepOf, streamId } from '@aom/shared';
import { orgScope, userActor } from '../commands/common.ts';
import { closeToolItemFromComputerIn } from '../commands/tool-items.ts';
import { environmentRequestEvents } from '../commands/workstation-setup.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { loadSteps } from './engine.ts';

/** How long an answer may still be on its way after the hold left the computer's list (they can land out of order). */
export const TOOL_HOLD_GRACE_MS = 30_000;
/** How long the check may take before the item closes as not answered on the computer. */
export const TOOL_CHECK_DEADLINE_MS = 10 * 60_000;

/**
 * The backstop for a tool request held on the computer whose hold ended with no answer the server heard of: a runner
 * that does not send `tool.answered`, or a hold that expired there. The tool item is never left open with no way to answer
 * it, and never closed as approved without the computer reporting the tool installed: the server checks the computer
 * again (the waiting setup step is sent again, else the environment check runs) and closes the item from what it reports.
 */
export async function toolHoldPass(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const candidates = await rows<{ hold_row_id: string; item_id: string }>(
    ctx.pool,
    `SELECT DISTINCT ON (d.id) h.id AS hold_row_id, d.id AS item_id
       FROM desk_items d
       JOIN workstation_holds h
         ON h.kind = 'tool.approve' AND h.closed_at IS NOT NULL
        AND h.workstation_id::text = d.data->>'workstationId' AND h.command_id = d.data->>'requestId'
      WHERE d.kind = 'tool' AND d.status = 'open' AND h.closed_at <= $1
        AND NOT EXISTS (SELECT 1 FROM workstation_holds o
                         WHERE o.kind = 'tool.approve' AND o.closed_at IS NULL
                           AND o.workstation_id = h.workstation_id AND o.command_id = h.command_id)
      ORDER BY d.id, h.closed_at DESC`,
    [new Date(now.getTime() - TOOL_HOLD_GRACE_MS)],
  );
  for (const c of candidates) await settleToolItem(ctx, c.hold_row_id, c.item_id);
}

async function settleToolItem(ctx: Ctx, holdRowId: string, itemId: string): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const item = await one(tx, `SELECT * FROM desk_items WHERE id=$1 FOR UPDATE`, [itemId]);
    if (!item || item.status !== 'open') return;
    const hold = await one(tx, `SELECT * FROM workstation_holds WHERE id=$1 FOR UPDATE`, [holdRowId]);
    if (!hold) return;
    const d = (item.data ?? {}) as { workstationId?: string; toolId?: string; toolVersion?: string };
    if (!d.workstationId || !item.project_id) return;
    const now = ctx.clock.now();
    if (!hold.tool_check_at) {
      await exec(tx, 'UPDATE workstation_holds SET tool_check_at=$2 WHERE id=$1', [holdRowId, now]);
      await startCheck(ctx, tx, item.project_id as string, d.workstationId);
      return;
    }
    const checkAt = new Date(hold.tool_check_at as Date);
    if (await toolInstalled(tx, d.workstationId, item.project_id as string, d.toolId, d.toolVersion)) {
      await closeToolItemFromComputerIn(ctx, tx, item, 'approved', 'computer_itself');
      return;
    }
    const failed = await stepFailedSince(tx, item.project_id as string, d.workstationId, checkAt);
    if (failed || now.getTime() - checkAt.getTime() >= TOOL_CHECK_DEADLINE_MS)
      await closeToolItemFromComputerIn(ctx, tx, item, 'not_answered', 'computer_itself');
  });
}

/** Starts the check of the computer: the setup step waiting on the Desk is sent again, else the environment check runs. */
async function startCheck(ctx: Ctx, tx: Tx, projectId: string, workstationId: string): Promise<void> {
  const job = await one(
    tx,
    `SELECT * FROM bootstrap_jobs WHERE project_id=$1 AND workstation_id=$2 AND state='running'
      ORDER BY created_at DESC LIMIT 1`,
    [projectId, workstationId],
  );
  if (job) {
    const step = nextStepOf(await loadSteps(tx, job.id as string));
    if (step && step.key === 'tools' && step.state === 'running' && step.waitingOnDesk !== null) {
      await ctx.store.append([retried(job, step.key, step.attempt)], { tx });
      return;
    }
  }
  const events = await environmentRequestEvents(ctx, tx, projectId, workstationId, 'tool_approved');
  if (events.length) await ctx.store.append(events, { tx });
}

const retried = (job: Row, step: BootstrapStepKey, attempt: number): AppendInput =>
  ({
    streamId: streamId.bootstrap(job.id as string),
    event: {
      type: 'BootstrapStepRetried',
      payload: { jobId: job.id, step, attempt: attempt + 1, by: job.started_by as string },
    },
    actor: userActor(job.started_by as string),
    scope: orgScope(job.org_id as string),
  }) as AppendInput;

/** Whether the computer reports the tool installed for the project (the version exact, or its leading parts). */
async function toolInstalled(
  db: Queryable,
  workstationId: string,
  projectId: string,
  toolId: string | undefined,
  version: string | undefined,
): Promise<boolean> {
  if (!toolId) return false;
  const list = await rows<{ version: string }>(
    db,
    `SELECT version FROM workstation_tools
      WHERE workstation_id=$1 AND tool_id=$2 AND state='installed' AND $3::uuid = ANY(project_ids)`,
    [workstationId, toolId, projectId],
  );
  return list.some((t) => versionMatches(t.version, version));
}

/** `1.25` matches `1.25.3`; an empty wanted version matches any. */
export function versionMatches(have: string, wanted: string | undefined): boolean {
  if (!wanted) return true;
  return have === wanted || have.startsWith(`${wanted}.`);
}

/** Whether the tools step of this project's setup on this computer failed after the check started. */
async function stepFailedSince(
  db: Queryable,
  projectId: string,
  workstationId: string,
  since: Date,
): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 AS x FROM bootstrap_steps s JOIN bootstrap_jobs j ON j.id = s.job_id
      WHERE j.project_id=$1 AND j.workstation_id=$2 AND s.step='tools' AND s.state='failed' AND s.error_at >= $3
      LIMIT 1`,
    [projectId, workstationId, since],
  ));
}
