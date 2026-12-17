import { type BootstrapStepKey, nextStepOf, STEP_WHERE, streamId } from '@aom/shared';
import { orgScope, userActor } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { advanceBootstrap, loadSteps } from './engine.ts';

/**
 * The backstop for what no answer arrives for: a command the queue gave up on, a test copy that came up or failed, and a
 * step left waiting by a crash between two transactions. Safe to run at any time.
 */
export async function bootstrapPass(ctx: Ctx): Promise<void> {
  const jobs = await rows<{ id: string }>(ctx.pool, `SELECT id FROM bootstrap_jobs WHERE state='running'`);
  for (const j of jobs) {
    await settle(ctx, j.id);
    await advanceBootstrap(ctx, j.id);
  }
}

async function settle(ctx: Ctx, jobId: string): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const job = await one(tx, 'SELECT * FROM bootstrap_jobs WHERE id=$1 FOR UPDATE', [jobId]);
    if (!job || job.state !== 'running') return;
    const step = nextStepOf(await loadSteps(tx, jobId));
    if (!step || step.state !== 'running') return;
    const ev = (type: string, payload: Record<string, unknown>): AppendInput =>
      ({
        streamId: streamId.bootstrap(jobId),
        event: {
          type,
          payload: { jobId, step: step.key as BootstrapStepKey, attempt: step.attempt, ...payload },
        },
        actor: userActor(job.started_by as string),
        scope: orgScope(job.org_id as string),
      }) as AppendInput;
    if (STEP_WHERE[step.key] === 'runner') {
      const c = step.commandId
        ? await one(tx, 'SELECT status FROM runner_commands WHERE id=$1', [step.commandId])
        : null;
      if (!c || c.status === 'failed')
        await ctx.store.append([ev('BootstrapStepFailed', { code: 'runner_lost', facts: {} })], { tx });
      return;
    }
    if (step.key === 'testcopy' && step.envId) {
      const env = await one(tx, 'SELECT state FROM run_environments WHERE id=$1', [step.envId]);
      if (env?.state === 'healthy')
        await ctx.store.append([ev('BootstrapStepDone', { facts: { envId: step.envId } })], { tx });
      else if (!env || env.state === 'failed' || env.state === 'stopped')
        await ctx.store.append([ev('BootstrapStepFailed', { code: 'start_failed', facts: {} })], { tx });
    }
  });
}
