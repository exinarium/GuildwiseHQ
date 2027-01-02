import {
  type PublicRegressionRunRequest,
  PublicRegressionRunRequestSchema,
  type PublicTestDeployRequest,
  PublicTestDeployRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { productionClassifier, startRegressionAsKey, testDeployAsKey } from '../commands/key-runs.ts';
import type { Ctx } from '../context.ts';
import { ProjectParams } from './public-api/read-projects.ts';
import { registerWrite } from './public-api-write.ts';

/**
 * Starting a regression run and a test deploy through the public API (API-1 section 8.2). Both go through the write
 * pipeline (scope, idempotency key, never-list) and then through the same server commands as the web app.
 */
export function publicApiRunRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    registerWrite(
      fastify,
      ctx,
      'regression.start',
      async ({ ctx, req, key, operator }) => {
        const { projectId } = req.params as { projectId: string };
        const body = req.body as PublicRegressionRunRequest;
        return {
          status: 201,
          body: await startRegressionAsKey(ctx, key, operator, projectId, body.platform),
        };
      },
      { schema: { params: ProjectParams, body: PublicRegressionRunRequestSchema } },
    );

    registerWrite(
      fastify,
      ctx,
      'deploys.test',
      async ({ ctx, req, key, operator }) => {
        const { projectId } = req.params as { projectId: string };
        return {
          status: 202,
          body: await testDeployAsKey(ctx, key, operator, projectId, req.body as PublicTestDeployRequest),
        };
      },
      {
        schema: { params: ProjectParams, body: PublicTestDeployRequestSchema },
        classify: ({ ctx, req, key }) =>
          productionClassifier(
            ctx,
            key,
            (req.params as { projectId: string }).projectId,
            (req.body as { env?: unknown } | null)?.env,
          ),
      },
    );
  };
}
