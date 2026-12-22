import {
  deployOutcomeError,
  type NeverByKeyCode,
  type PublicRegressionRunResponse,
  type PublicTestDeployRequest,
  type PublicTestDeployResponse,
  type PublicTestDeployRun,
  type RegressionPlatform,
  RUN_START_RATE,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import {
  type DeployRequester,
  type DeployRunOutcome,
  envProductionCheck,
  listDeployRuns,
  requestDeployRun,
} from '../delivery/runs.ts';
import { conflict, HttpError, notFound } from '../errors.ts';
import { getCardDetail } from '../queries/cards.ts';
import { cardSummaryOfDetail, toPublicDeployRun } from '../routes/public-api/project-dto.ts';
import { cardSubject, projectSubject } from '../routes/public-api/resolve.ts';
import { neverByKey } from '../routes/public-api-write.ts';
import type { OrgKeyAuth } from './org-keys.ts';
import { requestRegression } from './regression.ts';

/**
 * Regression runs and test deploys started by an organization API key (API-1 section 8.2). Both go through the same
 * server commands as the web app, as the key's operator user: `requestRegression` and `requestDeployRun`. The key never
 * reaches the runner itself, and never deploys to production.
 */

export const RUN_START_OPERATIONS = ['regression.start', 'deploys.test'] as const;

type Operator = AuthSession['user'];

/** At most `RUN_START_RATE.limit` started runs or deploys per key per hour (the current request's audit row counts). */
export async function assertRunStartRate(ctx: Ctx, key: OrgKeyAuth): Promise<void> {
  const now = ctx.clock.now();
  const n = (
    await one(
      ctx.pool,
      `SELECT count(*)::int AS n FROM org_api_log WHERE key_id=$1 AND operation = ANY($2::text[]) AND status < 400
         AND code IS DISTINCT FROM 'idempotent_replay' AND at >= $3`,
      [key.keyId, [...RUN_START_OPERATIONS], new Date(now.getTime() - RUN_START_RATE.windowMs)],
    )
  )?.n as number;
  if (n > RUN_START_RATE.limit)
    throw new HttpError(
      429,
      'rate_limited',
      `at most ${RUN_START_RATE.limit} run or deploy starts per hour per key`,
      { limit: 'run_starts_per_hour', retryAfterSeconds: Math.ceil(RUN_START_RATE.windowMs / 2000) },
    );
}

/** `POST /projects/{projectId}/regression-runs`: the web's regression start, as the operator user. */
export async function startRegressionAsKey(
  ctx: Ctx,
  key: OrgKeyAuth,
  operator: Operator,
  projectId: string,
  platform: RegressionPlatform,
): Promise<PublicRegressionRunResponse> {
  await assertRunStartRate(ctx, key);
  await projectSubject(ctx, key, projectId);
  const r = await requestRegression(ctx, operator, projectId, platform);
  ctx.services.dispatcher.trigger();
  const cards = [];
  for (const c of r.cards)
    cards.push({ ...cardSummaryOfDetail(await getCardDetail(ctx, operator.id, c.id)), platform: c.platform });
  return { cards };
}

/**
 * The never-list classifier of `deploys.test`: production when any target the environment names (in the approved or the
 * observed recipe) is marked production. The project is checked first, so a key never learns about another project.
 */
export async function productionClassifier(
  ctx: Ctx,
  key: OrgKeyAuth,
  projectId: string,
  env: unknown,
): Promise<NeverByKeyCode | null> {
  await projectSubject(ctx, key, projectId);
  if (typeof env !== 'string') return null;
  return (await envProductionCheck(ctx.pool, projectId, env)).production ? 'production' : null;
}

/** The merge commit of a finished card of this project; a card that was not merged is not deployable by a key. */
export async function mergeCommitOfCard(
  ctx: Ctx,
  key: OrgKeyAuth,
  projectId: string,
  idOrRef: string,
): Promise<string> {
  const { cardId, projectId: cardProject } = await cardSubject(ctx, key, idOrRef);
  if (cardProject !== projectId) throw notFound('card not found', 'card_not_found');
  const row = await one(
    ctx.pool,
    `SELECT e.payload->'resultRef'->>'mergeCommit' AS commit FROM events e
      WHERE e.project_id=$1 AND e.type='CardFinalized' AND e.payload->>'cardId' = $2
        AND e.payload->'resultRef'->>'mergeCommit' IS NOT NULL
      ORDER BY e.seq DESC LIMIT 1`,
    [projectId, cardId],
  );
  const commit = typeof row?.commit === 'string' ? row.commit : null;
  if (!commit)
    throw conflict('card_not_merged', 'this card has no merge commit: only a merged card is deployed');
  return commit;
}

/** The public deploy runs of these outcomes, in the order of the outcomes. */
export async function publicDeployRuns(
  ctx: Ctx,
  orgId: string,
  outcomes: DeployRunOutcome[],
): Promise<PublicTestDeployRun[]> {
  const ids = outcomes.map((o) => o.runId);
  const byId = new Map(
    (await listDeployRuns(ctx.pool, { orgId, ids, limit: Math.max(ids.length, 1) })).map((r) => [
      r.id as string,
      r,
    ]),
  );
  const out: PublicTestDeployRun[] = [];
  for (const o of outcomes) {
    const row = byId.get(o.runId);
    if (!row) continue;
    out.push({
      ...toPublicDeployRun(row),
      target: o.target,
      ...(o.status === 'refused'
        ? {
            ...(o.refusal ? { refusal: o.refusal } : {}),
            ...(o.detail ? { detail: o.detail } : {}),
            ...(o.missing ? { missing: o.missing } : {}),
          }
        : {}),
    });
  }
  return out;
}

/** `POST /projects/{projectId}/test-deploys`: `requestDeployRun` with the key's operator as an automated requester. */
export async function testDeployAsKey(
  ctx: Ctx,
  key: OrgKeyAuth,
  operator: Operator,
  projectId: string,
  body: PublicTestDeployRequest,
): Promise<PublicTestDeployResponse> {
  await assertRunStartRate(ctx, key);
  await projectSubject(ctx, key, projectId);
  // Again here: a target may have been marked production since the classifier ran. Nothing is written yet.
  const pre = await envProductionCheck(ctx.pool, projectId, body.env);
  if (pre.production) throw neverByKey('production');
  if (pre.known === false) throw notFound(`the recipe has no environment ${body.env}`, 'env_not_found');
  const commit = body.card ? await mergeCommitOfCard(ctx, key, projectId, body.card) : body.commit;
  const requester: DeployRequester = {
    kind: 'operator',
    id: operator.id,
    name: operator.displayName,
    provenance: 'api_key',
    untrusted: true,
  };
  const result = await requestDeployRun(ctx, {
    projectId,
    env: body.env,
    ...(commit ? { commit } : {}),
    trigger: 'request',
    requester,
  });
  const err = deployOutcomeError(result.runs);
  if (err) throw new HttpError(err.status, err.code, err.message, err.details);
  const runs = await publicDeployRuns(ctx, key.orgId, result.runs);
  const run = runs.find((r) => r.status !== 'refused') ?? runs[0];
  if (!run) throw new HttpError(500, 'internal', 'the deploy run was not recorded');
  return { run, runs, message: result.message };
}
