import { ConsultationSearchQuerySchema, IdParamsSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { requireOrg, requireUser } from '../auth/guards.ts';
import { userActor } from '../commands/common.ts';
import { getConsultation, searchConsultations } from '../consultations/read.ts';
import { shareConsultationOutcomeIn } from '../consultations/share.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { conflict, notFound } from '../errors.ts';
import { typed } from './util.ts';

/**
 * Consultations in the organization audit log: search and read for the people who may see them (an Owner or Admin all
 * of the organization, a member only those of projects they are on), with secrets masked. The record is append-only:
 * there is no edit or delete route; the one write records a shared outcome in the ledger.
 */
export function consultationRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/consultations', { schema: { querystring: ConsultationSearchQuerySchema } }, async (req) => {
      const a = await requireOrg(ctx, req);
      return searchConsultations(ctx.pool, a.orgId, { kind: 'user', userId: a.session.user.id }, req.query);
    });

    app.get('/api/consultations/:id', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      const manager = await one(
        ctx.pool,
        `SELECT 1 FROM consultations c JOIN org_members om ON om.org_id = c.org_id
          WHERE c.id = $1 AND om.user_id = $2 AND om.status = 'active' AND om.role IN ('owner','admin')`,
        [req.params.id, s.user.id],
      );
      const c = await getConsultation(
        ctx.pool,
        req.params.id,
        { kind: 'user', userId: s.user.id },
        { canShare: !!manager },
      );
      if (!c) throw notFound('consultation not found', 'consultation_not_found');
      return c;
    });

    app.post('/api/consultations/:id/share', { schema: { params: IdParamsSchema } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      const c = await one(ctx.pool, 'SELECT id FROM consultations WHERE id=$1 AND org_id=$2', [
        req.params.id,
        a.orgId,
      ]);
      if (!c) throw notFound('consultation not found', 'consultation_not_found');
      const r = await withAppendTx(ctx.pool, (tx) =>
        shareConsultationOutcomeIn(ctx, tx, req.params.id, userActor(a.session.user.id), 'admin'),
      );
      if (r.refused === 'no_outcome')
        throw conflict(
          'no_outcome',
          'only an ended consultation with an answer or a decision goes to the ledger',
        );
      return { entryIds: r.entryIds };
    });
  };
}
