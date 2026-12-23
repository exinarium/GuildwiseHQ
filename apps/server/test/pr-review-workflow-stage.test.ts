import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepSubworkflows } from '../src/commands/subworkflows.ts';
import { prReviewStagePass } from '../src/review/workflow-stage.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

/** The 'Review on GitHub' workflow stage: it routes on with a reason instead of waiting when nothing can run. */

const MERGE = 'e'.repeat(40);
let w: World;
let wfId: string;
let toStage: string;
let qaWfId: string;

/** A copy of the card's workflow with a `github_review` server stage whose outcomes go to the terminal stage. */
async function reviewStageWorkflow(baseId: string, target?: string): Promise<string> {
  const base = (await q('SELECT * FROM workflow_versions WHERE id=$1', [baseId]))[0] as any;
  const def = structuredClone(base.definition);
  const terminal = def.stages.find((s: any) => s.kind === 'terminal') ?? def.stages[def.stages.length - 1];
  toStage = target ?? terminal.id;
  const template = def.stages.find((s: any) => s.outcomes?.length > 0);
  def.stages.push({
    ...structuredClone(template),
    id: 'github_review',
    name: 'Review on GitHub',
    kind: 'server',
    server: { action: 'pr_review' },
    claimRole: null,
    worktree: 'none',
    when: undefined,
    outcomes: [
      {
        ...structuredClone(template.outcomes[0]),
        id: 'posted',
        label: 'Posted',
        kind: 'success',
        to: toStage,
        effect: 'none',
      },
      {
        ...structuredClone(template.outcomes[0]),
        id: 'not_posted',
        label: 'Not posted',
        kind: 'failure',
        to: toStage,
        effect: 'none',
      },
    ],
  });
  const id = randomUUID();
  await q(
    `INSERT INTO workflow_versions (id, org_id, key, version, name, department, definition, status, created_at)
     VALUES ($1,$2,$3,1,$4,$5,$6,'active',now())`,
    [id, base.org_id, `pr-review-stage-${id.slice(0, 8)}`, base.name, base.department, JSON.stringify(def)],
  );
  await q(
    `INSERT INTO workflow_stages (workflow_version_id, stage_id, ordinal, kind, claim_role, senior_only, column_key)
     SELECT $1, stage_id, ordinal, kind, claim_role, senior_only, column_key FROM workflow_stages WHERE workflow_version_id=$2`,
    [id, baseId],
  );
  await q(
    `INSERT INTO workflow_stages (workflow_version_id, stage_id, ordinal, kind, column_key)
     VALUES ($1,'github_review',98,'server','review')`,
    [id],
  );
  return id;
}

/** A card that finished with a merge into main and now waits in the review stage. */
async function cardInStage(workflowId = wfId, merge = MERGE): Promise<string> {
  const card = await w.card();
  await q(
    `UPDATE cards SET workflow_version_id=$2, stage='github_review', status='queued', claim_id=NULL, queued_at=now(),
       repo_id=$3, base_branch='main', finalize_action='merge', finalize_result=$4 WHERE id=$1`,
    [card.id, workflowId, w.repoId, JSON.stringify({ mergeCommit: merge })],
  );
  return card.id as string;
}

const stageCompleted = async (cardId: string) =>
  (await q(`SELECT payload FROM events WHERE type='StageCompleted' AND payload->>'cardId'=$1`, [
    cardId,
  ])) as any[];

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  const card = await w.card();
  const row = (await q('SELECT workflow_version_id FROM cards WHERE id=$1', [card.id]))[0] as any;
  wfId = await reviewStageWorkflow(row.workflow_version_id as string);
  const doneStage = toStage;
  qaWfId = await reviewStageWorkflow(row.workflow_version_id as string, 'qa_steps');
  toStage = doneStage;
});
afterAll(async () => {
  await w?.t.close();
  await closeAdminPool();
});

describe('Review on GitHub workflow stage', () => {
  it('on a repository not configured for PR review, the card goes on not_posted with the reason at once', async () => {
    await q('UPDATE project_repos SET pr_only=false, pr_review_settings=NULL WHERE id=$1', [w.repoId]);
    const cardId = await cardInStage();
    expect(await prReviewStagePass(w.t.app.ctx)).toBeGreaterThanOrEqual(1);
    const done = await stageCompleted(cardId);
    expect(done).toHaveLength(1);
    expect(done[0].payload).toMatchObject({ fromStage: 'github_review', toStage, outcome: 'not_posted' });
    expect(await q('SELECT 1 FROM pr_review_requests WHERE card_id=$1', [cardId])).toEqual([]);
    const msgs = (await q(
      `SELECT payload->>'body' AS body FROM events WHERE type='ThreadMessagePosted' AND payload->>'cardId'=$1`,
      [cardId],
    )) as any[];
    expect(msgs.some((m) => String(m.body).includes('not configured for PR review'))).toBe(true);
  });

  it('on a configured repository the card waits on its request, and goes on posted when the review is posted', async () => {
    await q('UPDATE project_repos SET pr_only=true WHERE id=$1', [w.repoId]);
    await q('UPDATE projects SET pr_review_daily_cap=0 WHERE id=$1', [w.projectId]);
    const cardId = await cardInStage();
    await prReviewStagePass(w.t.app.ctx);
    expect(await stageCompleted(cardId)).toEqual([]);
    const req = (await q('SELECT id, state FROM pr_review_requests WHERE card_id=$1', [cardId])) as any[];
    expect(req).toHaveLength(1);
    await q(`UPDATE pr_review_requests SET state='posted', ended_at=now() WHERE id=$1`, [req[0].id]);
    await prReviewStagePass(w.t.app.ctx);
    expect((await stageCompleted(cardId))[0].payload).toMatchObject({ outcome: 'posted', toStage });
  });

  describe('into manual QA', () => {
    const qaOpened = async (cardId: string) =>
      (await q(`SELECT payload FROM events WHERE type='QaOpened' AND payload->>'cardId'=$1`, [
        cardId,
      ])) as any[];
    const asked = async (cardId: string) =>
      (await q(`SELECT payload FROM events WHERE type='QuestionRaised' AND payload->>'cardId'=$1`, [
        cardId,
      ])) as any[];
    const postReview = async (cardId: string) => {
      await q('UPDATE project_repos SET pr_only=true WHERE id=$1', [w.repoId]);
      await q('UPDATE projects SET pr_review_daily_cap=0, manual_qa=true WHERE id=$1', [w.projectId]);
      await prReviewStagePass(w.t.app.ctx);
      const req = (await q('SELECT id FROM pr_review_requests WHERE card_id=$1', [cardId])) as any[];
      await q(`UPDATE pr_review_requests SET state='posted', ended_at=now() WHERE id=$1`, [req[0].id]);
      await prReviewStagePass(w.t.app.ctx);
    };

    it('with nobody to write the steps the card goes to manual QA and the assignee is asked once', async () => {
      await q(`UPDATE agents SET status='retired'`);
      const cardId = await cardInStage(qaWfId, randomUUID().replaceAll('-', '').padEnd(40, '0'));
      await postReview(cardId);
      expect(((await q('SELECT stage FROM cards WHERE id=$1', [cardId])) as any[])[0].stage).toBe(
        'manual_qa',
      );
      const opened = await qaOpened(cardId);
      expect(opened).toHaveLength(1);
      expect(opened[0].payload).toMatchObject({ toStage: 'manual_qa' });
      expect((await asked(cardId)).filter((e) => e.payload.subkind === 'manual_qa')).toHaveLength(1);
      await sweepSubworkflows(w.t.app.ctx);
      expect(await qaOpened(cardId)).toHaveLength(1);
    });

    it('with a tester hired the card goes to the QA steps and the assignee is asked once', async () => {
      await w.hire('Tess', 'tester', 'junior');
      const cardId = await cardInStage(qaWfId, randomUUID().replaceAll('-', '').padEnd(40, '0'));
      await postReview(cardId);
      expect(((await q('SELECT stage FROM cards WHERE id=$1', [cardId])) as any[])[0].stage).toBe('qa_steps');
      const opened = await qaOpened(cardId);
      expect(opened).toHaveLength(1);
      expect(opened[0].payload).toMatchObject({ toStage: 'qa_steps' });
      await sweepSubworkflows(w.t.app.ctx);
      expect(await qaOpened(cardId)).toHaveLength(1);
    });
  });
});
