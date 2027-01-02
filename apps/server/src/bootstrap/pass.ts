import { type BootstrapStepKey, nextStepOf, STEP_WHERE, streamId } from '@aom/shared';
import { orgScope, userActor } from '../commands/common.ts';
import { deliver, environmentRequestEvents, PREPARE_STALE_MS } from '../commands/workstation-setup.ts';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import { afterCommit, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import {
  advanceBootstrap,
  bootstrapEnvChecked,
  loadSteps,
  specOf,
  testCopyDeclinedEvents,
  toolDeskOf,
  toolRequiredByStarter,
} from './engine.ts';
import { envCheckHoldOf } from './env-gate.ts';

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
    if (STEP_WHERE[step.key] === 'runner' && step.waitingOnDesk !== null) {
      // tools held on the Desk: once nothing is left open, a decline fails the step, otherwise it is sent again and the
      // re-run installs what was approved (installed tools are reused)
      const row = await one(tx, 'SELECT started_at FROM bootstrap_steps WHERE job_id=$1 AND step=$2', [
        jobId,
        step.key,
      ]);
      const desk = await toolDeskOf(
        tx,
        job.project_id as string,
        job.workstation_id as string,
        (row?.started_at as Date | null) ?? null,
      );
      if (desk.open > 0) return;
      if (desk.declined && step.key === 'tools' && !toolRequiredByStarter(specOf(job))) {
        // a tool the plan can do without: the setup goes on without it, and without the test copy that needs it
        const toolIds = desk.declinedToolIds.map((t) => t.slice(0, 60));
        await ctx.store.append(
          [
            ev('BootstrapStepSkipped', {
              by: job.started_by as string,
              reason: 'declined',
              ...(toolIds.length ? { toolIds } : {}),
            }),
          ],
          { tx },
        );
        const copy = (await loadSteps(tx, jobId)).find((s) => s.key === 'testcopy');
        if (copy && copy.state !== 'done' && copy.state !== 'skipped')
          await ctx.store.append(testCopyDeclinedEvents(job, toolIds), { tx });
        return;
      }
      if (desk.declined) {
        // the callout names the refused tool and what a Not now to it stops
        const toolId = desk.declinedToolIds[0]?.slice(0, 60);
        await ctx.store.append(
          [ev('BootstrapStepFailed', { code: 'tools_declined', facts: toolId ? { toolId } : {} })],
          { tx },
        );
        return;
      }
      await ctx.store.append(
        [ev('BootstrapStepRetried', { attempt: step.attempt + 1, by: job.started_by as string })],
        { tx },
      );
      return;
    }
    if (STEP_WHERE[step.key] === 'runner') {
      const c = step.commandId
        ? await one(tx, 'SELECT status FROM runner_commands WHERE id=$1', [step.commandId])
        : null;
      if (!c || c.status === 'failed')
        await ctx.store.append([ev('BootstrapStepFailed', { code: 'runner_lost', facts: {} })], { tx });
      return;
    }
    if (step.key === 'testcopy' && !step.envId && step.envCheckId) {
      // the test copy waits for its environment check: a missed answer, a missed Desk answer or a check that never ends
      const projectId = job.project_id as string;
      const wsId = job.workstation_id as string;
      const pe = await one(
        tx,
        'SELECT state, request_id, updated_at FROM project_environments WHERE project_id=$1 AND workstation_id=$2',
        [projectId, wsId],
      );
      const current = pe?.request_id === step.envCheckId;
      if (step.waitingFor) {
        const item = await one(tx, 'SELECT status, answer_option, data FROM desk_items WHERE id=$1', [
          step.waitingFor.deskItemId,
        ]);
        if (!item || item.status === 'open') return;
        if (item.answer_option !== 'approved') {
          await ctx.store.append(
            testCopyDeclinedEvents(job, step.waitingFor.toolId ? [step.waitingFor.toolId] : []),
            { tx },
          );
          return;
        }
        // approved, but the check after the yes never reached the step: ask once more
        if (current && pe?.state !== 'preparing') {
          const again = await environmentRequestEvents(ctx, tx, projectId, wsId, 'tool_approved');
          if (again.length) {
            await ctx.store.append(again, { tx });
            afterCommit(tx, () => deliver(ctx, [wsId]));
          }
        }
        return;
      }
      if (!current || !pe) return;
      if (pe.state === 'preparing') {
        // A person's yes is still awaited on the computer's hold: no time limit while it is open (the answer can come
        // the next morning). Once it has closed, the limit counts from that moment.
        const hold = await envCheckHoldOf(tx, wsId, step.envCheckId);
        if (hold?.open) return;
        const since = Math.max(new Date(pe.updated_at as Date).getTime(), hold?.closedAt?.getTime() ?? 0);
        if (ctx.clock.now().getTime() - since >= PREPARE_STALE_MS)
          await ctx.store.append([ev('BootstrapStepFailed', { code: 'env_not_ready', facts: {} })], { tx });
        return;
      }
      await bootstrapEnvChecked(ctx, tx, projectId, wsId, step.envCheckId, {
        state: pe.state as 'ready' | 'failed' | 'needs_access',
      });
      afterCommit(tx, () => deliver(ctx, [wsId]));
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
