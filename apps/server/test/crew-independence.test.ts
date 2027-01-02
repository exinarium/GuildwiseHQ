import { OTHER_REVIEWER_WAIT, SAME_REVIEWER_NOTE } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { handoffEv, leanAttach, leanPipeline, planned, resetLean, SHA1, verdict } from './helpers/lean.ts';
import { cardRow } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner();
  p = leanPipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const dispatcher = () => w.t.app.ctx.services.dispatcher;
const pause = (name: string, paused: boolean) =>
  q(`UPDATE agents SET paused_at=${paused ? 'now()' : 'NULL'} WHERE name=$1`, [name]);
const worker = async (cardId: string, stage: string) =>
  (
    (await q(
      `SELECT a.name FROM shifts s JOIN agents a ON a.id = s.agent_id
        WHERE s.card_id=$1 AND s.kind='card' AND s.stage=$2 ORDER BY s.started_at DESC LIMIT 1`,
      [cardId, stage],
    )) as { name: string }[]
  )[0]?.name;
const said = async (cardId: string) =>
  (
    (await q(`SELECT m.body FROM thread_messages m JOIN threads t ON t.id = m.thread_id WHERE t.card_id=$1`, [
      cardId,
    ])) as { body: string }[]
  ).map((m) => m.body);

/** Drives a new card through planning and build to pre-review. */
async function toPreReview(title: string) {
  const card = await w.card({ title, docsNeeded: false, designNeeded: false });
  await p.run('Mia', planned());
  await p.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
  expect((await cardRow(card.id)).stage).toBe('pre_review');
  return card;
}

describe('pre-review and final review go to different people', () => {
  it('with two reviewers, the pre-reviewer never does the final review of the same card', async () => {
    await freshState();
    await resetLean();
    dispatcher().cooldown.clear();
    // no pre-reviewer: the reviewers take the pre-review as the workflow's declared fallback
    await w.hire('Mia', 'ba', 'senior');
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Rex', 'reviewer', 'senior');
    await w.hire('Ria', 'reviewer', 'senior');
    // a tester, so no reviewer stands in for the Test step of an earlier card
    await w.hire('Tess', 'tester', 'junior');

    for (const [i, pre, fin] of [
      [1, 'Rex', 'Ria'],
      [2, 'Ria', 'Rex'],
      [3, 'Rex', 'Ria'],
    ] as const) {
      const card = await toPreReview(`Two reviewers ${i}`);
      // the other reviewer is paused while the pre-review is taken, so the pre-reviewer is known
      await pause(fin, true);
      await p.runAt(pre, verdict('approve'), {}, SHA1);
      expect((await cardRow(card.id)).stage).toBe('review');
      await pause(fin, false);
      if (i === 1) {
        // the other reviewer is busy: the card says it waits for them, not for the pre-reviewer who is free
        const other = (await q(`SELECT id FROM agents WHERE name=$1`, [fin]))[0]!.id as string;
        const busyCard = await w.card({ title: 'Keeps the other reviewer busy', specify: false });
        await q(`UPDATE cards SET claim_id=gen_random_uuid(), claimed_by_agent_id=$2 WHERE id=$1`, [
          busyCard.id,
          other,
        ]);
        const wk = (await w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie })).body
          ?.workability;
        expect(wk?.reason, JSON.stringify(wk)).toBe(OTHER_REVIEWER_WAIT);
        await q(`UPDATE cards SET claim_id=NULL, claimed_by_agent_id=NULL, status='done' WHERE id=$1`, [
          busyCard.id,
        ]);
      }
      await p.runAt(fin, verdict('approve'), {}, SHA1);
      expect(await worker(card.id, 'pre_review')).toBe(pre);
      expect(await worker(card.id, 'review')).toBe(fin);
      expect(await said(card.id)).not.toContain(SAME_REVIEWER_NOTE);
      // the builder reviewed nothing of their own card
      expect([await worker(card.id, 'pre_review'), await worker(card.id, 'review')]).not.toContain('Bea');
    }
  });

  it('with one reviewer, the same person does both and the card says so', async () => {
    await freshState();
    await resetLean();
    dispatcher().cooldown.clear();
    await w.hire('Mia', 'ba', 'senior');
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Rex', 'reviewer', 'senior');

    const card = await toPreReview('One reviewer');
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('review');
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    expect(await worker(card.id, 'review')).toBe('Rex');
    expect(await said(card.id)).toContain(SAME_REVIEWER_NOTE);
  });
});
