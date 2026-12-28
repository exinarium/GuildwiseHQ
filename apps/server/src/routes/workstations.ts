import {
  ForgeRepoListRequestSchema,
  GitHubAccessPayloadSchema,
  GitSshPayloadSchema,
  IdParamsSchema,
  PairingCodeResponseSchema,
  PatchWorkstationRequestSchema,
  RemoveToolchainRequestSchema,
  RetireWorkstationRequestSchema,
  RunnerPairRequestSchema,
  SetDiskLimitsRequestSchema,
  SetModelOverrideRequestSchema,
  SetOrgFolderRequestSchema,
  SetShiftLimitRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg, requireUser } from '../auth/guards.ts';
import { whoOf } from '../auth/org-context.ts';
import { requireStepUp } from '../auth/step-up.ts';
import { readRepoList, requestGitRecheck, requestRepoList } from '../commands/forges.ts';
import { requestOrgFolder } from '../commands/org-folders.ts';
import { readGitHubAccess, requestGitHubAccess, requestGitSsh } from '../commands/repo-access.ts';
import { requestRepoSync } from '../commands/repo-sync.ts';
import { requestToolchainRemove } from '../commands/toolchains.ts';
import { requestUpdateCheck } from '../commands/update-check.ts';
import { retirePreview, retireWorkstation } from '../commands/workstation-retire.ts';
import {
  createPairingCode,
  pairRunner,
  renameWorkstation,
  setDiskLimits,
  setModelOverride,
  setShiftLimit,
  unlinkImpact,
  unlinkWorkstation,
} from '../commands/workstations.ts';
import type { Ctx } from '../context.ts';
import { notFound } from '../errors.ts';
import { workstationDtos } from '../queries/misc.ts';
import { typed } from './util.ts';

export function workstationRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    const own = async (userId: string, id: string) => {
      const [w] = await workstationDtos(ctx, 'w.id = $1 AND w.user_id = $2', [id, userId]);
      if (!w) throw notFound('workstation not found');
      return w;
    };

    app.get('/api/workstations', async (req) => {
      const s = await requireUser(ctx, req);
      return {
        workstations: await workstationDtos(ctx, `w.user_id = $1 AND w.status = 'active'`, [s.user.id]),
      };
    });

    app.post('/api/workstations/pairing-codes', async (req, reply) => {
      const s = await requireUser(ctx, req);
      // release-readiness O3: adding a machine needs "Confirm it's you" (a fresh step-up)
      requireStepUp(ctx, s);
      reply.code(201);
      const { code, expiresAt } = await createPairingCode(ctx, s.user);
      return PairingCodeResponseSchema.parse({ code, expiresAt });
    });

    app.patch(
      '/api/workstations/:id',
      { schema: { params: IdParamsSchema, body: PatchWorkstationRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await renameWorkstation(ctx, s.user, req.params.id, req.body.name);
        return own(s.user.id, req.params.id);
      },
    );

    /** How many shifts this workstation runs at once: a number, "unlimited", or null for the runner's own value (#76). */
    app.put(
      '/api/workstations/:id/shift-limit',
      { schema: { params: IdParamsSchema, body: SetShiftLimitRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await setShiftLimit(ctx, s.user, req.params.id, req.body.limit);
        return own(s.user.id, req.params.id);
      },
    );

    /** The low-disk limits of this workstation in GB (owner only; null: not chosen). Invalid pairs get a 400 with the reason. */
    app.put(
      '/api/workstations/:id/disk-limits',
      { schema: { params: IdParamsSchema, body: SetDiskLimitsRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await setDiskLimits(ctx, s.user, req.params.id, req.body);
        return own(s.user.id, req.params.id);
      },
    );

    /** Run every agent of this workstation on one backend and model, or turn that off (null). Agents are never changed. */
    app.put(
      '/api/workstations/:id/model-override',
      { schema: { params: IdParamsSchema, body: SetModelOverrideRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await setModelOverride(ctx, s.user, req.params.id, req.body.override, {
          allowUnreported: req.body.allowUnreported === true,
        });
        return own(s.user.id, req.params.id);
      },
    );

    app.get('/api/workstations/:id/unlink-impact', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return unlinkImpact(ctx, s.user, req.params.id);
    });

    app.post('/api/workstations/:id/unlink', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      await unlinkWorkstation(ctx, s.user, req.params.id);
      return { ok: true };
    });

    /** Owner/Admin: what retiring a workstation would do (its agents, who is working, the cards that restart). */
    app.get('/api/workstations/:id/retire-preview', { schema: { params: IdParamsSchema } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return retirePreview(ctx, whoOf(a), req.params.id);
    });

    /** Owner/Admin: retires a workstation and hands its agents over (move them or mark them needs_rehome). */
    app.post(
      '/api/workstations/:id/retire',
      { schema: { params: IdParamsSchema, body: RetireWorkstationRequestSchema } },
      async (req) => {
        const a = await requireOrg(ctx, req, { min: 'admin' });
        const r = await retireWorkstation(ctx, whoOf(a), req.params.id, req.body);
        ctx.services.dispatcher.trigger();
        return r;
      },
    );

    /** Ask the runner to re-read its git logins and report them (the "Check again" button). */
    app.post('/api/workstations/:id/git/recheck', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      await requestGitRecheck(ctx, s.user, req.params.id);
      return { ok: true };
    });

    /** Organisation source folder: ask the runner to set or clear the folder the architect of an organisation may read. */
    app.put(
      '/api/workstations/:id/org-folder',
      { schema: { params: IdParamsSchema, body: SetOrgFolderRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await requestOrgFolder(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return { ok: true };
      },
    );

    /** Agent toolchains: the owner removes one the DevOps engineer registered (the runner answers with a fresh report). */
    app.post(
      '/api/workstations/:id/toolchains/remove',
      { schema: { params: IdParamsSchema, body: RemoveToolchainRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await requestToolchainRemove(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return { ok: true };
      },
    );

    /** "Check for updates": the runner runs its updater's check now (once a minute per workstation; the answer shows on the workstation). */
    app.post(
      '/api/workstations/:id/update-check',
      { schema: { params: IdParamsSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        reply.code(202);
        return requestUpdateCheck(ctx, s.user, req.params.id);
      },
    );

    /** "Sync now": the runner fetches the working branch of a clone and fast-forwards it when that is safe. */
    app.post(
      '/api/workstations/:id/repos/:repoId/sync',
      { schema: { params: z.object({ id: z.uuid(), repoId: z.uuid() }) } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await requestRepoSync(ctx, s.user, { workstationId: req.params.id, repoId: req.params.repoId });
        reply.code(202);
        return { ok: true };
      },
    );

    /** SSH on a git host: prepare a key, record the access default or check SSH on the workstation (answered by the next report). */
    app.post(
      '/api/workstations/:id/git/ssh',
      { schema: { params: IdParamsSchema, body: GitSshPayloadSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await requestGitSsh(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return { ok: true };
      },
    );

    /** GitHub: where the team may work and the default owner, kept on the workstation (answered by the next report). */
    app.post(
      '/api/workstations/:id/github-access',
      { schema: { params: IdParamsSchema, body: GitHubAccessPayloadSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const commandId = await requestGitHubAccess(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return { ok: true, commandId };
      },
    );

    /** Where one GitHub access change is (pending, done, refused with a reason code, expired). */
    app.get(
      '/api/workstations/:id/github-access/:commandId',
      { schema: { params: z.object({ id: z.uuid(), commandId: z.uuid() }) } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return readGitHubAccess(ctx, s.user, req.params.id, req.params.commandId);
      },
    );

    /** The repository picker: ask the workstation for the user's repositories on a connected provider. */
    app.post(
      '/api/workstations/:id/git/repos',
      { schema: { params: IdParamsSchema, body: ForgeRepoListRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        reply.code(202);
        return requestRepoList(ctx, s.user, req.params.id, req.body);
      },
    );

    app.get(
      '/api/workstations/:id/git/repos/:requestId',
      { schema: { params: z.object({ id: z.uuid(), requestId: z.uuid() }) } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return readRepoList(ctx, s.user, req.params.id, req.params.requestId);
      },
    );

    // Unauthenticated: the pairing code is the credential. Called by the runner CLI (no Origin header).
    app.post(
      '/api/runner/pair',
      {
        schema: { body: RunnerPairRequestSchema },
        config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      },
      async (req) => pairRunner(ctx, req.body, { ip: req.ip }),
    );
  };
}
