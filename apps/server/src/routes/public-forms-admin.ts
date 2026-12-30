import { CreateClientLinkSchema, FormStartTargetInputSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import { whoOf } from '../auth/org-context.ts';
import {
  discardHeldFormStarts,
  getFormStart,
  setFormStartTarget,
  startHeldFormStarts,
} from '../commands/form-starts.ts';
import {
  createClientLink,
  getPublication,
  listClientLinks,
  listSubmissions,
  publishForm,
  resetPublicLink,
  revokeClientLink,
  unpublishForm,
} from '../commands/public-forms.ts';
import type { Ctx } from '../context.ts';
import { typed } from './util.ts';

const IdParams = z.object({ id: z.uuid() });

/** Publishing a form, its personal links and the desk's list of submissions. Members read, Owner and Admins write. */
export function publicFormAdminRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/forms/:id/publication', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req);
      return getPublication(ctx, a.orgId, req.params.id);
    });
    app.post('/api/forms/:id/publish', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return publishForm(ctx, whoOf(a), req.params.id);
    });
    app.post('/api/forms/:id/unpublish', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return unpublishForm(ctx, whoOf(a), req.params.id);
    });
    app.post('/api/forms/:id/publication/reset-link', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return resetPublicLink(ctx, whoOf(a), req.params.id);
    });

    // "When someone fills in this form": members read; Owner and Admins who own the target project change it.
    app.get('/api/forms/:id/start-target', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req);
      return getFormStart(ctx, whoOf(a), req.params.id);
    });
    app.put(
      '/api/forms/:id/start-target',
      { schema: { params: IdParams, body: FormStartTargetInputSchema } },
      async (req) => {
        const a = await requireOrg(ctx, req, { min: 'admin' });
        return setFormStartTarget(ctx, whoOf(a), req.params.id, req.body);
      },
    );
    app.post('/api/forms/:id/held-starts/start', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return startHeldFormStarts(ctx, whoOf(a), req.params.id);
    });
    app.post('/api/forms/:id/held-starts/discard', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return discardHeldFormStarts(ctx, whoOf(a), req.params.id);
    });

    app.get('/api/forms/:id/client-links', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req);
      return { links: await listClientLinks(ctx, a.orgId, req.params.id) };
    });
    app.post(
      '/api/forms/:id/client-links',
      { schema: { params: IdParams, body: CreateClientLinkSchema } },
      async (req, reply) => {
        const a = await requireOrg(ctx, req, { min: 'admin' });
        reply.code(201);
        return createClientLink(ctx, whoOf(a), req.params.id, req.body);
      },
    );
    app.post(
      '/api/forms/:id/client-links/:linkId/revoke',
      { schema: { params: IdParams.extend({ linkId: z.string().length(22) }) } },
      async (req, reply) => {
        const a = await requireOrg(ctx, req, { min: 'admin' });
        await revokeClientLink(ctx, whoOf(a), req.params.id, req.params.linkId);
        reply.code(204);
      },
    );

    app.get(
      '/api/forms/:id/submissions',
      {
        schema: {
          params: IdParams,
          querystring: z.object({ cursor: z.iso.datetime().optional(), submission: z.uuid().optional() }),
        },
      },
      async (req) => {
        const a = await requireOrg(ctx, req);
        return listSubmissions(ctx, a.orgId, req.params.id, req.query.cursor, req.query.submission);
      },
    );
  };
}
