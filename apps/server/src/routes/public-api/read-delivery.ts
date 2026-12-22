import {
  ciFilePath,
  opOf,
  type PublicCiRun,
  type PublicCiStatus,
  type PublicDeployRun,
  type PublicEnvironment,
  pageLimit,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { operatorOf } from '../../commands/org-key-actions.ts';
import { authenticateOrgKey } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { iso, rows } from '../../db/sql.ts';
import { latestCiRunsByPath, listCiRuns } from '../../delivery/ci-runs.ts';
import { environmentsStatus } from '../../delivery/environments.ts';
import { toRunDto } from '../../delivery/queries.ts';
import { listDeployRuns } from '../../delivery/runs.ts';
import { typed } from '../util.ts';
import { pageOf, readCursor, uuidAt } from './paging.ts';
import { ListQuery, ProjectParams } from './read-projects.ts';
import { projectSubject } from './resolve.ts';

const CiRunsQuery = ListQuery.extend({ repoId: z.uuid().optional() });
const DeploysQuery = ListQuery.extend({ env: z.string().min(1).max(60).optional() });

export function readDeliveryRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get(
      '/api/v1/projects/:projectId/ci',
      { schema: { params: ProjectParams } },
      async (req, reply): Promise<PublicCiStatus> => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('ci.status'));
        await projectSubject(ctx, key, req.params.projectId);
        const repos = await rows(
          ctx.pool,
          `SELECT id, name FROM project_repos WHERE project_id=$1 AND removed_at IS NULL ORDER BY name`,
          [req.params.projectId],
        );
        const latest = await latestCiRunsByPath(ctx.pool, req.params.projectId);
        const envs = await environmentsStatus(ctx, await operatorOf(ctx, key), req.params.projectId);
        return {
          repos: repos.map((r) => {
            const run = latest.get(ciFilePath(r.name));
            return {
              repoId: r.id as string,
              name: r.name as string,
              latest: run
                ? {
                    runId: run.id as string,
                    commit: run.commit as string,
                    status: run.status as string,
                    finishedAt: iso(run.finished_at),
                  }
                : null,
            };
          }),
          environments: envs.environments.map((e) => ({ env: e.env, ciStatus: e.ci?.state ?? null })),
        };
      },
    );

    app.get(
      '/api/v1/projects/:projectId/ci/runs',
      { schema: { params: ProjectParams, querystring: CiRunsQuery } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('ci.runs'));
        await projectSubject(ctx, key, req.params.projectId);
        const filters = { repoId: req.query.repoId ?? null };
        const after = readCursor(req.query.cursor, filters, 1);
        const limit = pageLimit(req.query.limit);
        const runs = await listCiRuns(ctx.pool, req.params.projectId, req.query.repoId ?? null, limit + 1, {
          afterId: after ? uuidAt(after, 0) : null,
        });
        return pageOf(
          runs.map(
            (r): PublicCiRun => ({
              id: r.id,
              repoId: r.repoId,
              repoName: r.repoName,
              commit: r.commit,
              trigger: r.trigger,
              status: r.status,
              requestedAt: r.requestedAt,
              finishedAt: r.finishedAt,
              durationMs: r.durationMs,
              // Names and statuses only: never the log tail, a failing step's command or a secret.
              jobs: r.jobs.map((j) => ({
                name: j.name,
                status: j.status,
                durationMs: j.durationMs,
                failingStep: j.failingStep ? { name: j.failingStep.name, index: j.failingStep.index } : null,
                secrets: j.secrets.map((s) => ({ name: s.name, supplied: s.supplied })),
              })),
            }),
          ),
          limit,
          (r) => [r.id],
          filters,
        );
      },
    );

    app.get(
      '/api/v1/projects/:projectId/environments',
      { schema: { params: ProjectParams } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('deploy.environments'));
        await projectSubject(ctx, key, req.params.projectId);
        const s = await environmentsStatus(ctx, await operatorOf(ctx, key), req.params.projectId);
        return {
          data: s.environments.map(
            (e): PublicEnvironment => ({
              env: e.env,
              production: e.role === 'live',
              live: e.current ? { commit: e.current.commit, at: e.current.since } : null,
              health: e.health.state,
              releasedBy: e.releasedBy,
            }),
          ),
        };
      },
    );

    app.get(
      '/api/v1/projects/:projectId/deploys',
      { schema: { params: ProjectParams, querystring: DeploysQuery } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('deploy.runs'));
        await projectSubject(ctx, key, req.params.projectId);
        const filters = { env: req.query.env ?? null };
        const after = readCursor(req.query.cursor, filters, 1);
        const limit = pageLimit(req.query.limit);
        const runs = await listDeployRuns(ctx.pool, {
          orgId: key.orgId,
          projectId: req.params.projectId,
          limit: limit + 1,
          afterId: after ? uuidAt(after, 0) : null,
          ...(req.query.env ? { env: req.query.env } : {}),
        });
        return pageOf(
          runs.map((row): PublicDeployRun => {
            const r = toRunDto(row);
            return {
              id: r.id,
              env: r.env,
              production: row.target_production === true,
              commit: r.commit,
              status: r.status,
              waitingFor: r.waitingFor,
              requestedBy: r.requestedBy?.name ?? null,
              createdAt: r.createdAt,
              finishedAt: r.finishedAt,
            };
          }),
          limit,
          (r) => [r.id],
          filters,
        );
      },
    );
  };
}
