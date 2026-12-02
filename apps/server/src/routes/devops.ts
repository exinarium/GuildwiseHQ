import {
  CancelDevOpsRequestSchema,
  CreateDevOpsRequestSchema,
  DevOpsRequestsQuerySchema,
  IdParamsSchema,
  PatchDevOpsAccessRequestSchema,
  ResolveDevOpsApprovalRequestSchema,
  RetryDevOpsRequestSchema,
  UpdateHygieneRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { requireOrg, requireUser } from '../auth/guards.ts';
import { requireStepUp } from '../auth/step-up.ts';
import { resetAgent } from '../commands/agents.ts';
import { cancelDevOpsRequest, retryDevOpsRequest } from '../commands/devops-cancel.ts';
import {
  createDevOpsRequest,
  getDevOpsRequest,
  listDevOpsRequests,
  patchDevOpsAccess,
  resolveDevOpsApproval,
} from '../commands/devops.ts';
import { runHygieneNow, setHygieneInterval } from '../commands/hygiene.ts';
import { sudoKeyOf, verifyRightsNow } from '../commands/workstation-setup.ts';
import type { Ctx } from '../context.ts';
import { notFound } from '../errors.ts';
import { getAgentDto } from '../queries/agents.ts';
import { workstationDtos } from '../queries/misc.ts';
import { typed } from './util.ts';

export function devopsRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/devops/requests', { schema: { querystring: DevOpsRequestsQuerySchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return { requests: await listDevOpsRequests(ctx, s.user.id, req.query) };
    });

    app.post('/api/devops/requests', { schema: { body: CreateDevOpsRequestSchema } }, async (req, reply) => {
      const a = await requireOrg(ctx, req);
      const s = a.session;
      const id = await createDevOpsRequest(ctx, s.user, { id: a.orgId }, req.body);
      ctx.services.dispatcher.trigger();
      reply.code(201);
      return getDevOpsRequest(ctx, s.user.id, id);
    });

    app.get('/api/devops/requests/:id', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return getDevOpsRequest(ctx, s.user.id, req.params.id);
    });

    /** Answers the approval of a `needs_approval` request (the M2 desk resolve calls the same command). */
    app.post(
      '/api/devops/requests/:id/resolve',
      { schema: { params: IdParamsSchema, body: ResolveDevOpsApprovalRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        if (req.body.resolution === 'approved') requireStepUp(ctx, s);
        await resolveDevOpsApproval(
          ctx,
          s.user,
          req.params.id,
          req.body.resolution,
          req.body.note,
          req.body.scope,
        );
        return getDevOpsRequest(ctx, s.user.id, req.params.id);
      },
    );

    /** Cancel a request that is queued, running or waiting for a yes; the workstation drops it. Idempotent, no step-up. */
    app.post(
      '/api/devops/requests/:id/cancel',
      { schema: { params: IdParamsSchema, body: CancelDevOpsRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return cancelDevOpsRequest(ctx, s.user, req.params.id, req.body);
      },
    );

    /** Retry a failed or cancelled request: the same request, a new attempt (asks again for anything that needs a yes). */
    app.post(
      '/api/devops/requests/:id/retry',
      { schema: { params: IdParamsSchema, body: RetryDevOpsRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return retryDevOpsRequest(ctx, s.user, req.params.id, req.body);
      },
    );

    app.patch(
      '/api/workstations/:id/devops-access',
      { schema: { params: IdParamsSchema, body: PatchDevOpsAccessRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        requireStepUp(ctx, s);
        await patchDevOpsAccess(ctx, s.user, req.params.id, req.body);
        const [w] = await workstationDtos(ctx, 'w.id = $1 AND w.user_id = $2', [req.params.id, s.user.id]);
        if (!w) throw notFound('workstation not found');
        return w;
      },
    );

    /** The runner's public key, the workstation sealing key (the browser encrypts provider and target secrets with it). */
    app.get('/api/workstations/:id/sudo-key', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      requireStepUp(ctx, s);
      return sudoKeyOf(ctx, s.user, req.params.id);
    });

    /** Checks the rights ticked on the DevOps engineer on the machine itself (docker, install, paths). */
    app.post(
      '/api/workstations/:id/verify-rights',
      { schema: { params: IdParamsSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await verifyRightsNow(ctx, s.user, req.params.id);
        reply.code(202);
        return { queued: true };
      },
    );

    /** Repository hygiene (docs/design/phases.md addendum): the cadence of the scheduled job. */
    app.put(
      '/api/workstations/:id/hygiene',
      { schema: { params: IdParamsSchema, body: UpdateHygieneRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await setHygieneInterval(ctx, s.user, req.params.id, req.body.intervalHours);
        const [w] = await workstationDtos(ctx, 'w.id = $1 AND w.user_id = $2', [req.params.id, s.user.id]);
        if (!w) throw notFound('workstation not found');
        return w;
      },
    );

    /** "Run hygiene now": one DevOps request for this workstation's project repositories. */
    app.post(
      '/api/workstations/:id/hygiene/run',
      { schema: { params: IdParamsSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await runHygieneNow(ctx, s.user, req.params.id);
        reply.code(r.alreadyRunning ? 200 : 201);
        return r;
      },
    );

    app.post('/api/agents/:id/reset', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      await resetAgent(ctx, s.user, req.params.id);
      const a = await getAgentDto(ctx, s.user.id, req.params.id);
      if (!a) throw notFound('agent not found');
      return a;
    });
  };
}
