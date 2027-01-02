import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testEnvironmentPass } from '../src/commands/test-environments.ts';
import {
  NO_REVIEWER_READY_TEXT,
  PR_REVIEW_STAGE_REVIEWER_WAIT_MS,
  prReviewStagePass,
} from '../src/review/workflow-stage.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * The server-stage passes select only the cards of their own action before the LIMIT (many cards waiting for a PR
 * review never hide a test deploy, and the other way round), and a PR review stage does not wait for ever for a reviewer.
 */

let w: World;
let wfId: string;
let toStage: string;

/** A copy of the card's workflow with a `github_review` (pr_review) and a `deploy_test` (test_deploy) server stage. */
async function serverStagesWorkflow(baseId: string): Promise<string> {
  const base = (await q('SELECT * FROM workflow_versions WHERE id=$1', [baseId]))[0] as any;
  const def = structuredClone(base.definition);
  const terminal = def.stages.find((s: any) => s.kind === 'terminal') ?? def.stages[def.stages.length - 1];
  toStage = terminal.id;
  const template = def.stages.find((s: any) => s.outcomes?.length > 0);
  const outcome = (id: string, kind: string) => ({
    ...structuredClone(template.outcomes[0]),
    id,
    label: id,
    kind,
    to: toStage,
    effect: 'none',
  });
  const serverStage = (id: string, action: string, outcomes: unknown[]) => ({
    ...structuredClone(template),
    id,
    name: id,
    kind: 'server',
    server: { action },
    claimRole: null,
    worktree: 'none',
    when: undefined,
    outcomes,
  });
  def.stages.push(
    serverStage('github_review', 'pr_review', [
      outcome('posted', 'success'),
      outcome('not_posted', 'failure'),
    ]),
    serverStage('deploy_test', 'test_deploy', [outcome('ready', 'success')]),
  );
  const id = randomUUID();
  await q(
    `INSERT INTO workflow_versions (id, org_id, key, version, name, department, definition, status, created_at)
     VALUES ($1,$2,$3,1,$4,$5,$6,'active',now())`,
    [id, base.org_id, `server-stages-${id.slice(0, 8)}`, base.name, base.department, JSON.stringify(def)],
  );
  await q(
    `INSERT INTO workflow_stages (workflow_version_id, stage_id, ordinal, kind, claim_role, senior_only, column_key)
     SELECT $1, stage_id, ordinal, kind, claim_role, senior_only, column_key FROM workflow_stages WHERE workflow_version_id=$2`,
    [id, baseId],
  );
  await q(
    `INSERT INTO workflow_stages (workflow_version_id, stage_id, ordinal, kind, column_key)
     VALUES ($1,'github_review',97,'server','review'), ($1,'deploy_test',98,'server','review')`,
    [id],
  );
  return id;
}

/** A card waiting in `stage`, queued `agoMinutes` ago, with its own merge commit (its own review). */
async function cardIn(stage: string, agoMinutes: number): Promise<string> {
  const card = await w.card();
  await q(
    `UPDATE cards SET workflow_version_id=$2, stage=$3, status='queued', claim_id=NULL,
       queued_at=now() - make_interval(mins => $4), repo_id=$5, base_branch='main', finalize_action='merge',
       finalize_result=$6 WHERE id=$1`,
    [
      card.id,
      wfId,
      stage,
      agoMinutes,
      w.repoId,
      JSON.stringify({ mergeCommit: randomUUID().replace(/-/g, '').padEnd(40, 'a') }),
    ],
  );
  return card.id as string;
}

/** Moves every waiting card of this workflow out of the server stages (each case starts from an empty queue). */
const clearQueue = () =>
  q(`UPDATE cards SET stage=$2 WHERE workflow_version_id=$1 AND stage IN ('github_review','deploy_test')`, [
    wfId,
    toStage,
  ]);

const stageCompleted = async (cardId: string) =>
  (await q(`SELECT payload FROM events WHERE type='StageCompleted' AND payload->>'cardId'=$1`, [
    cardId,
  ])) as any[];

const messages = async (cardId: string) =>
  (
    (await q(
      `SELECT payload->>'body' AS body FROM events WHERE type='ThreadMessagePosted' AND payload->>'cardId'=$1`,
      [cardId],
    )) as any[]
  ).map((m) => String(m.body));

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  const card = await w.card();
  const row = (await q('SELECT workflow_version_id FROM cards WHERE id=$1', [card.id]))[0] as any;
  wfId = await serverStagesWorkflow(row.workflow_version_id as string);
  // the review cards wait on their requests (a configured repository, no reviewer runs)
  await q('UPDATE project_repos SET pr_only=true WHERE id=$1', [w.repoId]);
  await q('UPDATE projects SET pr_review_daily_cap=0 WHERE id=$1', [w.projectId]);
  // a test deploy that needs no environment moves on at once (proves the card was selected)
  await q('UPDATE projects SET test_without_environment=true WHERE id=$1', [w.projectId]);
}, 120_000);
afterAll(async () => {
  await w?.t.close();
  await closeAdminPool();
});

describe('server-stage passes select their own action before the LIMIT', () => {
  it('with 60 older cards waiting for a PR review, the next dispatcher pass still starts the test deploy', async () => {
    await clearQueue();
    for (let i = 0; i < 60; i++) await cardIn('github_review', 60 + i);
    const deploy = await cardIn('deploy_test', 1);
    await testEnvironmentPass(w.t.app.ctx);
    const done = await stageCompleted(deploy);
    expect(done).toHaveLength(1);
    expect(done[0].payload).toMatchObject({ fromStage: 'deploy_test', outcome: 'ready' });
  }, 180_000);

  it('with 60 older cards waiting for a test deploy, the PR review pass still picks up the review card', async () => {
    await clearQueue();
    for (let i = 0; i < 60; i++) await cardIn('deploy_test', 60 + i);
    const review = await cardIn('github_review', 1);
    await prReviewStagePass(w.t.app.ctx);
    expect(await q('SELECT 1 FROM pr_review_requests WHERE card_id=$1', [review])).toHaveLength(1);
  }, 180_000);
});

describe('a PR review stage does not wait for ever for a reviewer', () => {
  const back = `${PR_REVIEW_STAGE_REVIEWER_WAIT_MS / 60_000 + 1} minutes`;

  it('a request no reviewer took within the limit goes on not_posted with the reason on the thread', async () => {
    await clearQueue();
    const cardId = await cardIn('github_review', 0);
    await prReviewStagePass(w.t.app.ctx);
    const req = (await q('SELECT id, state FROM pr_review_requests WHERE card_id=$1', [cardId])) as any[];
    expect(req).toHaveLength(1);
    expect(req[0].state).toBe('queued');
    // within the limit: still waiting
    await prReviewStagePass(w.t.app.ctx);
    expect(await stageCompleted(cardId)).toEqual([]);
    await q(`UPDATE cards SET queued_at = queued_at - $2::interval WHERE id=$1`, [cardId, back]);
    await q(`UPDATE pr_review_requests SET requested_at = requested_at - $2::interval WHERE id=$1`, [
      req[0].id,
      back,
    ]);
    await prReviewStagePass(w.t.app.ctx);
    const done = await stageCompleted(cardId);
    expect(done).toHaveLength(1);
    expect(done[0].payload).toMatchObject({ fromStage: 'github_review', toStage, outcome: 'not_posted' });
    expect(await messages(cardId)).toContain(NO_REVIEWER_READY_TEXT);
    expect(NO_REVIEWER_READY_TEXT).toContain('no reviewer was ready within 2 hours');
    // the request is left alone (other waiters may share it)
    expect((await q('SELECT state FROM pr_review_requests WHERE id=$1', [req[0].id]))[0]).toMatchObject({
      state: 'queued',
    });
  }, 60_000);

  it('a review that is already running at the limit is not timed out', async () => {
    await clearQueue();
    const cardId = await cardIn('github_review', 0);
    await prReviewStagePass(w.t.app.ctx);
    const req = (await q('SELECT id FROM pr_review_requests WHERE card_id=$1', [cardId])) as any[];
    await q(`UPDATE cards SET queued_at = queued_at - $2::interval WHERE id=$1`, [cardId, back]);
    await q(
      `UPDATE pr_review_requests SET state='started', requested_at = requested_at - $2::interval WHERE id=$1`,
      [req[0].id, back],
    );
    await prReviewStagePass(w.t.app.ctx);
    expect(await stageCompleted(cardId)).toEqual([]);
  }, 60_000);

  it('the wait counts from when the card entered the stage, not from an older request', async () => {
    await clearQueue();
    const cardId = await cardIn('github_review', 0);
    await prReviewStagePass(w.t.app.ctx);
    const req = (await q('SELECT id FROM pr_review_requests WHERE card_id=$1', [cardId])) as any[];
    await q(`UPDATE pr_review_requests SET requested_at = requested_at - $2::interval WHERE id=$1`, [
      req[0].id,
      back,
    ]);
    await prReviewStagePass(w.t.app.ctx);
    expect(await stageCompleted(cardId)).toEqual([]);
  }, 60_000);
});
