import { VERDICT_HEAD_MISSING } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveLargeMergeIn } from '../src/commands/finalize.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  designed,
  handoffEv,
  hireLeanTeam,
  leanAttach,
  leanPipeline,
  planned,
  resetLean,
  SHA1,
  SHA2,
  verdict,
} from './helpers/lean.ts';
import { cardRow, eventsOfType, testFail, testPass } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, until, type World } from './helpers/world.ts';

/** Lean workflows (code v6 and later): a review or test verdict without the head commit it is for is refused. */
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
const NO_HEAD = { headSha: undefined };
const VERDICT_EVENTS = ['ReviewApproved', 'ChangesRequested', 'TestPassed', 'TestFailed', 'StageCompleted'];

async function team() {
  await freshState();
  await resetLean();
  dispatcher().cooldown.clear();
  await hireLeanTeam(w);
}

/** The events of a card of the given types, in order. */
const cardEvents = async (cardId: string, types = VERDICT_EVENTS) =>
  (
    await q(`SELECT type FROM events WHERE type = ANY($1) AND payload->>'cardId' = $2 ORDER BY seq`, [
      types,
      cardId,
    ])
  ).map((e) => String(e.type));

/** A card planned, designed and handed off at SHA1: it waits in Pre-review. Planner and architect report no head. */
async function cardInPreReview() {
  await team();
  const card = await w.card();
  const plan = await p.run('Pia', planned(), NO_HEAD);
  expect(plan.res).toMatchObject({ accepted: true });
  const design = await p.run('Arc', designed(card.ref), NO_HEAD);
  expect(design.res).toMatchObject({ accepted: true });
  await p.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
  expect((await cardRow(card.id)).stage).toBe('pre_review');
  return card;
}

/** A card reviewed at SHA1 and deployed for the tests: it waits in Test. */
async function cardInTest() {
  const card = await cardInPreReview();
  await p.runAt('Pre', verdict('approve'), {}, SHA1);
  await p.runAt('Rex', verdict('approve'), {}, SHA1);
  await dispatcher().run();
  await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy to finish');
  return card;
}

/** The refusal of a headless verdict: the stable code, the card, the verdict kind and the missing commit. */
function expectRefused(res: Record<string, unknown>, ref: string, kind: 'review' | 'test') {
  expect(res).toMatchObject({ accepted: false, code: VERDICT_HEAD_MISSING });
  expect(String(res.error)).toContain(`the ${kind} verdict for ${ref} arrived without the head commit`);
}

describe('lean: a review verdict without a head is refused', () => {
  it('a pre-review approval: refused with verdict_head_missing, no verdict stored, the card stays', async () => {
    const card = await cardInPreReview();
    const before = await cardRow(card.id);
    const eventsBefore = await cardEvents(card.id);
    const { res } = await p.runAt('Pre', verdict('approve'), NO_HEAD, SHA1);
    expectRefused(res as Record<string, unknown>, card.ref, 'review');
    expect(await cardEvents(card.id)).toEqual(eventsBefore);
    expect(await cardRow(card.id)).toMatchObject({
      stage: 'pre_review',
      head_sha: SHA1,
      reviewed_sha: before.reviewed_sha,
    });
  });

  it('a review approval and a change request: both refused the same way', async () => {
    const card = await cardInPreReview();
    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('review');
    const eventsBefore = await cardEvents(card.id);

    const approval = await p.runAt('Rex', verdict('approve'), NO_HEAD, SHA1);
    expectRefused(approval.res as Record<string, unknown>, card.ref, 'review');
    const change = await p.runAt('Rex', verdict('changes'), NO_HEAD, SHA1);
    expectRefused(change.res as Record<string, unknown>, card.ref, 'review');

    expect(await cardEvents(card.id)).toEqual(eventsBefore);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'review', head_sha: SHA1, reviewed_sha: null });
  });

  it('the same approval with the head the review read is accepted as before', async () => {
    const card = await cardInPreReview();
    const { res } = await p.runAt('Pre', verdict('approve'), { headSha: SHA1 }, SHA1);
    expect(res).toMatchObject({ accepted: true });
    expect((await cardRow(card.id)).stage).toBe('review');
  });
});

describe('lean: a test verdict without a head is refused', () => {
  it('a test pass and a test failure: refused with verdict_head_missing, nothing stored, the card stays in Test', async () => {
    const card = await cardInTest();
    const before = await cardRow(card.id);
    const eventsBefore = await cardEvents(card.id);

    const pass = await p.runAt('Tess', testPass(), NO_HEAD, SHA1);
    expectRefused(pass.res as Record<string, unknown>, card.ref, 'test');
    const fail = await p.runAt('Tess', testFail(), NO_HEAD, SHA1);
    expectRefused(fail.res as Record<string, unknown>, card.ref, 'test');

    expect(await cardEvents(card.id)).toEqual(eventsBefore);
    expect(await cardRow(card.id)).toMatchObject({
      stage: 'test',
      head_sha: SHA1,
      reviewed_sha: SHA1,
      tested_sha: before.tested_sha,
    });
  });

  it('a test pass with the head is accepted: the card goes on to Finalize', async () => {
    const card = await cardInTest();
    const { res } = await p.runAt('Tess', testPass(), { headSha: SHA1 }, SHA1);
    expect(res).toMatchObject({ accepted: true });
    expect(await cardRow(card.id)).toMatchObject({ stage: 'finalize', tested_sha: SHA1 });
  });
});

describe('lean: a desk-approved large merge checks the verdicts again', () => {
  /** A card reviewed and tested at SHA1 whose large merge waits for the owner on the desk. */
  async function waitingForMergeApproval() {
    const card = await cardInTest();
    await p.runAt('Tess', testPass(), {}, SHA1);
    await q(
      `UPDATE cards SET status='waiting', finalize_state='awaiting_approval', finalize_action='merge' WHERE id=$1`,
      [card.id],
    );
    return card;
  }
  const approveOnDesk = (cardId: string) =>
    withAppendTx(w.t.app.ctx.pool, (tx) =>
      resolveLargeMergeIn(w.t.app.ctx, tx, { id: w.owner.id }, { id: null, card_id: cardId }, 'approved'),
    );

  it('the head moved after the review: the card is sent back, nothing is landed', async () => {
    const card = await waitingForMergeApproval();
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, SHA2]);
    expect(await approveOnDesk(card.id)).toBeNull();
    expect((await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
      { verdict: 'review', expectedSha: SHA1, actualSha: SHA2 },
    ]);
    expect((await eventsOfType('FinalizeRequested')).filter((e) => e.cardId === card.id)).toHaveLength(0);
    expect((await cardRow(card.id)).stage).not.toBe('finalize');
  });

  it('reviewed and tested at the head: the merge goes ahead', async () => {
    const card = await waitingForMergeApproval();
    await approveOnDesk(card.id);
    expect((await eventsOfType('FinalizeRequested')).filter((e) => e.cardId === card.id)).toHaveLength(1);
    expect((await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === card.id)).toHaveLength(0);
  });
});
