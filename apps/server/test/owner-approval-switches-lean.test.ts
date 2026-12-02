import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  verdict,
} from './helpers/lean.ts';
import { cardRow, eventsOfType } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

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

const MIGRATION = ['apps/server/migrations/2200_x.sql', 'src/a.ts'];

async function team(highRisk: boolean) {
  await freshState();
  await resetLean();
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  await q('UPDATE projects SET owner_approval_high_risk=$2, merge_large_without_approval=false WHERE id=$1', [
    w.projectId,
    highRisk,
  ]);
  await hireLeanTeam(w, { reviewers: ['Rex', 'Ria'] });
}

/** A high-risk (migration path) card through both Opus approvals. */
async function reviewedHighRiskCard() {
  const card = await w.card();
  await p.run('Pia', planned());
  await p.run('Arc', designed(card.ref));
  await p.runAt('Bea', handoffEv(), leanAttach(SHA1, MIGRATION), SHA1);
  expect((await cardRow(card.id)).high_risk).toBe(true);
  await p.runAt('Pre', verdict('approve'), {}, SHA1);
  await p.runAt('Rex', verdict('approve'), {}, SHA1);
  // still two Opus approvals for a high-risk card, whatever the switch says
  expect(await cardRow(card.id)).toMatchObject({ stage: 'review', review_approvals: 1 });
  await p.runAt('Ria', verdict('approve'), {}, SHA1);
  return card;
}

describe('owner approval for high-risk cards in the lean team flow', () => {
  it('on (default): a high-risk card stops at the owner approval', async () => {
    await team(true);
    const card = await reviewedHighRiskCard();
    expect(await cardRow(card.id)).toMatchObject({
      stage: 'owner_approval',
      owner_approval_required: true,
      owner_approval_reason: 'high_risk',
    });
  });

  it('off: the high-risk card still gets both reviews and goes on without an owner approval item', async () => {
    await team(false);
    const desksBefore = (await eventsOfType('DeskItemCreated')).length;
    const card = await reviewedHighRiskCard();
    const row = await cardRow(card.id);
    expect(row.stage).not.toBe('owner_approval');
    expect(row).toMatchObject({ owner_approval_required: false, owner_approval_reason: 'waived_high_risk' });
    const approvals = (await eventsOfType('ReviewApproved')).filter((e) => e.cardId === card.id);
    expect(approvals.map((e) => [e.approvalsSoFar, e.approvalsRequired])).toEqual([
      [1, 2],
      [2, 2],
    ]);
    const desk = (await eventsOfType('DeskItemCreated')).slice(desksBefore);
    expect(desk.filter((d) => d.cardId === card.id && /owner/i.test(`${d.subkind ?? ''}`))).toEqual([]);
    expect(
      (await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }))).items.filter(
        (i: any) => i.cardId === card.id && i.subkind === 'owner_approval',
      ),
    ).toEqual([]);
  });
});
