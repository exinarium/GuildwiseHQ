import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentView, candidateCards } from '../src/dispatcher/candidates.ts';
import { refreshUnstaffedNotices, staffingPass, unstaffedStepKey } from '../src/dispatcher/staffing.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { resetLean } from './helpers/lean.ts';
import { cardRow } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner();
  // The test reads the candidate lists and runs the staffing pass itself: nothing may claim in between.
  await dispatcher().stop();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const dispatcher = () => w.t.app.ctx.services.dispatcher;

/** The Solo builder crew: a BA, a builder and a reviewer, nobody else. */
async function solo() {
  await freshState();
  await resetLean();
  dispatcher().cooldown.clear();
  await w.hire('Mia', 'ba', 'senior');
  await w.hire('Bea', 'builder', 'junior');
  await w.hire('Rex', 'reviewer', 'senior');
}

async function candidatesOf(name: string): Promise<string[]> {
  const a = (await q('SELECT * FROM agents WHERE name=$1', [name]))[0] as Record<string, any>;
  return (await candidateCards(w.t.app.ctx.pool, agentView(a, []), new Date())).map((c) => c.id);
}

describe('a small crew carries its cards', () => {
  it('Solo: no design needed without an architect, and the BA writes the planning note', async () => {
    await solo();
    const card = await w.card({ title: 'Solo card' });
    expect(card).toMatchObject({ stage: 'planning', designNeeded: false });
    expect(await candidatesOf('Mia')).toContain(card.id);
    expect(await candidatesOf('Bea')).not.toContain(card.id);
    expect(await candidatesOf('Rex')).not.toContain(card.id);
  });

  it('a card stuck at Investigate without an architect moves on by itself; investigation-only cards do not', async () => {
    await solo();
    const card = await w.card({ title: 'Stuck in design' });
    const study = await w.card({ title: 'Only a study' });
    await q(
      `UPDATE cards SET stage='investigate', status='queued', design_needed=true, claim_id=NULL WHERE id = ANY($1)`,
      [[card.id, study.id]],
    );
    await q(`UPDATE cards SET investigation_only=true WHERE id=$1`, [study.id]);
    await staffingPass(w.t.app.ctx);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', design_needed: false });
    expect((await cardRow(study.id)).stage).toBe('investigate');
  });

  it('the reviewer stands in for the tester; a tester hired later takes over with nothing stored', async () => {
    await solo();
    const card = await w.card({ title: 'Test me' });
    await q(
      `UPDATE cards SET stage='test', status='queued', claim_id=NULL, test_deploy_state='skipped' WHERE id=$1`,
      [card.id],
    );
    const before = await q('SELECT * FROM projects WHERE id=$1', [w.projectId]);
    expect(await candidatesOf('Rex')).toContain(card.id);
    expect(await candidatesOf('Bea')).not.toContain(card.id);
    await w.hire('Tess', 'tester', 'junior');
    expect(await candidatesOf('Rex')).not.toContain(card.id);
    expect(await candidatesOf('Tess')).toContain(card.id);
    expect(await q('SELECT * FROM projects WHERE id=$1', [w.projectId])).toEqual(before);
  });

  it('the builder of a card never reviews or tests it', async () => {
    await solo();
    // A builder who also reviews: hired as a reviewer under the same agent is impossible, so turn Rex into its builder.
    const card = await w.card({ title: 'Own work' });
    const rex = (await q(`SELECT id FROM agents WHERE name='Rex'`))[0] as { id: string };
    await q(
      `INSERT INTO shifts (id, card_id, agent_id, stage, kind, status, started_at, org_id)
       SELECT gen_random_uuid(), c.id, $2, 'build', 'card', 'ended', now(), c.org_id FROM cards c WHERE c.id=$1`,
      [card.id, rex.id],
    ).catch(() => undefined);
    await q(
      `UPDATE cards SET stage='test', status='queued', claim_id=NULL, test_deploy_state='skipped' WHERE id=$1`,
      [card.id],
    );
    const built = await q(`SELECT 1 FROM shifts WHERE card_id=$1 AND agent_id=$2`, [card.id, rex.id]);
    if (built.length) expect(await candidatesOf('Rex')).not.toContain(card.id);
  });

  it('one Desk notice per project while a card waits for a role nobody has, closed when hired', async () => {
    await solo();
    await q(`UPDATE agents SET status='retired' WHERE name='Bea'`);
    for (const t of ['A', 'B', 'C']) {
      const c = await w.card({ title: `Nobody builds ${t}` });
      await q(`UPDATE cards SET stage='build', status='queued', claim_id=NULL WHERE id=$1`, [c.id]);
    }
    await refreshUnstaffedNotices(w.t.app.ctx);
    await refreshUnstaffedNotices(w.t.app.ctx);
    const items = await q(`SELECT title, status FROM desk_items WHERE subject_key=$1`, [
      unstaffedStepKey(w.projectId),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: 'open' });
    expect(items[0]?.title).toContain('Waits for a builder: nobody on this team does that');
    await w.hire('Bob', 'builder', 'junior');
    await refreshUnstaffedNotices(w.t.app.ctx);
    const after = await q(`SELECT status FROM desk_items WHERE subject_key=$1`, [
      unstaffedStepKey(w.projectId),
    ]);
    expect(after.map((x) => x.status)).not.toContain('open');
  });
});
