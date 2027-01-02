import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { handoffEv, leanAttach, leanPipeline, planned, resetLean, SHA1, verdict } from './helpers/lean.ts';
import { cardRow, testPass } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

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
const docsDone = { kind: 'outcome', outcomeId: 'done', note: 'docs written', data: {} };

/** Who worked each stage of the card, with the role the shift ran as. */
const shiftsOf = async (cardId: string) =>
  (await q(
    `SELECT s.stage, a.name, a.role_key, s.acting_role FROM shifts s JOIN agents a ON a.id = s.agent_id
      WHERE s.card_id=$1 AND s.kind='card' ORDER BY s.started_at`,
    [cardId],
  )) as { stage: string; name: string; role_key: string; acting_role: string | null }[];

describe('a Solo builder project takes a card from Spec to Done', () => {
  it('the BA plans, no design runs, the reviewer tests as the tester and the builder writes the docs', async () => {
    await freshState();
    await resetLean();
    dispatcher().cooldown.clear();
    // The Solo builder crew: a BA, a builder and a reviewer, nobody else.
    await w.hire('Mia', 'ba', 'senior');
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Rex', 'reviewer', 'senior');
    await q('UPDATE projects SET design_step=true WHERE id=$1', [w.projectId]);

    const card = await w.card({ title: 'Solo card', docsNeeded: true, designNeeded: true });
    expect(card).toMatchObject({ stage: 'planning', designNeeded: false });

    // Planning: the BA writes the planning note; the card goes straight to Build (no architect, no design).
    await p.run('Mia', planned());
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', design_needed: false });

    await p.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
    expect((await cardRow(card.id)).stage).toBe('pre_review');
    // Pre-review: the reviewer, the workflow's declared fallback, as itself.
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('review');
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('test_deploy');
    await dispatcher().run();
    await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy to finish');

    // Test: the reviewer stands in for the tester and works the shift as the tester.
    const test = await p.runAt('Rex', testPass(), {}, SHA1);
    expect(test.start.brief.shift.stage).toBe('test');
    expect(test.start.agent.roleKey).toBe('tester');
    expect((await cardRow(card.id)).stage).toBe('docs');

    // Docs: the builder stands in for the writer.
    const docs = await p.run('Bea', docsDone);
    expect(docs.start.brief.shift.stage).toBe('docs');
    expect((await cardRow(card.id)).stage).toBe('finalize');

    const out = await ok<any>(
      w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }),
    );
    expect(out).toMatchObject({ state: 'running', action: 'merge' });
    const cmd = (await r.waitFor(
      'command',
      (f) => f.command === 'finalize.execute' && f.payload.cardId === card.id,
    )) as any;
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: { ok: true, action: 'merge', mergeCommit: 'abc1234567' },
    });
    await until(async () => (await cardRow(card.id)).status === 'done', 5000, 'card finalized');

    const worked = await shiftsOf(card.id);
    expect(worked.map((s) => [s.stage, s.name, s.acting_role])).toEqual([
      // the BA stands in for the planner (the architect, the declared fallback, is not on the team)
      ['planning', 'Mia', 'planner'],
      ['build', 'Bea', null],
      ['pre_review', 'Rex', null],
      ['review', 'Rex', null],
      ['test', 'Rex', 'tester'],
      ['docs', 'Bea', 'writer'],
    ]);
    // No design step ran and the card never needed one.
    expect(worked.some((s) => ['investigate', 'design_review', 'design_gate'].includes(s.stage))).toBe(false);
    expect((await cardRow(card.id)).design_needed).toBe(false);
  });
});
