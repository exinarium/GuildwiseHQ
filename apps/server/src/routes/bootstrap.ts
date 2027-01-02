import {
  askDevopsSummary,
  type BootstrapErrorCode,
  BootstrapStepKeySchema,
  canSkip,
  isOrgManager,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import { openBootstrapRequest } from '../bootstrap/devops-help.ts';
import { loadJobDto } from '../bootstrap/dto.ts';
import { retryStep, skipStep } from '../bootstrap/engine.ts';
import { createDevOpsRequestIn } from '../commands/devops.ts';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { conflict, notFound } from '../errors.ts';
import { typed } from './util.ts';

const Params = z.object({ id: z.uuid() });
const StepParams = z.object({ id: z.uuid(), step: BootstrapStepKeySchema });

/** The bootstrap job ("Start the project"). Readable by whoever started it and by the organization's Owner and Admins. */
export function bootstrapRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const who = async (req: Parameters<typeof requireOrg>[1]) => {
      const a = await requireOrg(ctx, req);
      return {
        userId: a.session.user.id,
        user: a.session.user,
        orgId: a.orgId,
        manager: isOrgManager({ orgRole: a.role }),
      };
    };
    const own = async (w: Awaited<ReturnType<typeof who>>, id: string) => {
      const job = await one(ctx.pool, 'SELECT * FROM bootstrap_jobs WHERE id=$1 AND org_id=$2', [
        id,
        w.orgId,
      ]);
      if (!job || (job.started_by !== w.userId && !w.manager)) throw notFound('job not found');
      return job;
    };

    app.get('/api/bootstrap-jobs', async (req) => {
      const w = await who(req);
      const list = await rows(
        ctx.pool,
        `SELECT id FROM bootstrap_jobs WHERE org_id=$1 AND state <> 'done' AND ($2 OR started_by=$3) ORDER BY created_at DESC`,
        [w.orgId, w.manager, w.userId],
      );
      const out = [];
      for (const j of list) {
        const dto = await loadJobDto(ctx, j.id as string);
        if (dto) out.push(dto);
      }
      return out;
    });
    app.get('/api/bootstrap-jobs/:id', { schema: { params: Params } }, async (req) => {
      const w = await who(req);
      const job = await own(w, req.params.id);
      return (await loadJobDto(ctx, job.id as string))!;
    });
    app.post('/api/bootstrap-jobs/:id/steps/:step/retry', { schema: { params: StepParams } }, async (req) => {
      const w = await who(req);
      const job = await own(w, req.params.id);
      if (!(await retryStep(ctx, w.userId, job.id as string, req.params.step)))
        throw conflict('not_failed', 'this step has not failed');
      return (await loadJobDto(ctx, job.id as string))!;
    });
    app.post('/api/bootstrap-jobs/:id/steps/:step/skip', { schema: { params: StepParams } }, async (req) => {
      const w = await who(req);
      const job = await own(w, req.params.id);
      if (!canSkip({ key: req.params.step, state: 'failed' }))
        throw conflict('not_skippable', 'this step cannot be skipped');
      if (!(await skipStep(ctx, w.userId, job.id as string, req.params.step)))
        throw conflict('not_failed', 'this step has not failed');
      return (await loadJobDto(ctx, job.id as string))!;
    });
    /**
     * "Ask the DevOps engineer to look" on a failed step, on the old path and a neutral one (the same handler). One open
     * request per job and step: the check and the create run under the append lock, so a second press (or a second tab)
     * gets the open request back. Only the organization's own DevOps engineer on the job's computer takes it; none is a
     * 409 and nothing is filed.
     */
    for (const path of [
      '/api/bootstrap-jobs/:id/steps/:step/ask-atlas',
      '/api/bootstrap-jobs/:id/steps/:step/ask-devops',
    ])
      app.post(path, { schema: { params: StepParams } }, async (req, reply) => {
        const w = await who(req);
        const job = await own(w, req.params.id);
        const step = await one(
          ctx.pool,
          'SELECT state, error_code FROM bootstrap_steps WHERE job_id=$1 AND step=$2',
          [job.id, req.params.step],
        );
        if (!step || step.state !== 'failed') throw conflict('not_failed', 'this step has not failed');
        const project = await one(ctx.pool, 'SELECT name FROM projects WHERE id=$1', [job.project_id]);
        const out = await withAppendTx(ctx.pool, async (tx) => {
          const open = await openBootstrapRequest(tx, job.id as string, req.params.step);
          if (open) return { requestId: open.id, existing: true };
          const { requestId } = await createDevOpsRequestIn(ctx, tx, {
            workstationId: job.workstation_id as string,
            orgId: w.orgId,
            strictOrg: true,
            summary: askDevopsSummary(
              (project?.name as string | undefined) ?? 'the project',
              req.params.step,
              step.error_code as BootstrapErrorCode,
            ),
            requestedBy: { kind: 'user', id: w.userId, name: w.user.displayName },
            origin: 'workstation',
            context: {
              projectId: job.project_id as string,
              workstationId: job.workstation_id as string,
              requestKind: 'bootstrap',
              jobId: job.id as string,
              step: req.params.step,
            },
          });
          return { requestId, existing: false };
        });
        return reply.code(out.existing ? 200 : 202).send({ ok: true, ...out });
      });
  };
}
