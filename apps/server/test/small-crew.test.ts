import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentView, candidateCards } from '../src/dispatcher/candidates.ts';
import { claim } from '../src/dispatcher/claim.ts';
import { refreshUnstaffedNotices, staffingPass, unstaffedStepKey } from '../src/dispatcher/staffing.ts';
import { buildBrief } from '../src/runner-gateway/brief.ts';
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
    const card = await w.card({ title: 'Own work' });
    await q(
      `UPDATE cards SET stage='test', status='queued', claim_id=NULL, test_deploy_state='skipped' WHERE id=$1`,
      [card.id],
    );
    expect(await candidatesOf('Rex')).toContain(card.id);
    // Rex worked the card's build stage: it may no longer test it.
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, overflow, started_at)
       SELECT gen_random_uuid(), a.org_id, a.id, a.workstation_id, $1, 'card', 'build', 'ended', a.runtime, a.model, false, now()
         FROM agents a WHERE a.name='Rex'`,
      [card.id],
    );
    expect(await candidatesOf('Rex')).not.toContain(card.id);
  });

  it('the tester who wrote a tests-only change still works its tester stages (QA steps, Test)', async () => {
    await freshState();
    await resetLean();
    await w.hire('Mia', 'ba', 'senior');
    await w.hire('Ari', 'architect', 'senior');
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Rex', 'reviewer', 'senior');
    await w.hire('Tess', 'tester', 'junior');
    const card = await w.card({ title: 'Only E2E specs' });
    await q(
      `UPDATE cards SET investigation = '{"testsOnly": true}'::jsonb, test_deploy_state='skipped' WHERE id=$1`,
      [card.id],
    );
    // Tess worked the tests-only build.
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, overflow, started_at)
       SELECT gen_random_uuid(), a.org_id, a.id, a.workstation_id, $1, 'card', 'build', 'ended', a.runtime, a.model, false, now()
         FROM agents a WHERE a.name='Tess'`,
      [card.id],
    );
    for (const stage of ['build', 'test', 'qa_steps']) {
      await q(`UPDATE cards SET stage=$2, status='queued', claim_id=NULL WHERE id=$1`, [card.id, stage]);
      expect(await candidatesOf('Tess'), stage).toContain(card.id);
    }
    // A reviewer stage is still guarded: the same shift by Rex keeps Rex from reviewing it.
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, overflow, started_at)
       SELECT gen_random_uuid(), a.org_id, a.id, a.workstation_id, $1, 'card', 'build', 'ended', a.runtime, a.model, false, now()
         FROM agents a WHERE a.name='Rex'`,
      [card.id],
    );
    await q(`UPDATE cards SET stage='review', status='queued', claim_id=NULL WHERE id=$1`, [card.id]);
    expect(await candidatesOf('Rex')).not.toContain(card.id);
  });

  it('without an architect a card cannot be switched to design needed after filing; investigation-only still can', async () => {
    await solo();
    const patch = (id: string, body: Record<string, unknown>) =>
      w.t.req('PATCH', `/api/cards/${id}`, { cookie: w.owner.cookie, body });
    const d = await w.card({
      title: 'draft',
      specify: false,
      fields: { context: 'why', requirements: 'what' },
    });
    expect((await patch(d.id, { designNeeded: true })).status).toBe(200);
    expect((await cardRow(d.id)).design_needed).toBe(false);
    expect((await patch(d.id, { investigationOnly: true })).status).toBe(200);
    expect(await cardRow(d.id)).toMatchObject({ investigation_only: true, design_needed: true });
    // With an architect on the team the switch works as before.
    await w.hire('Ari', 'architect', 'senior');
    const e = await w.card({
      title: 'draft 2',
      specify: false,
      fields: { context: 'why', requirements: 'what' },
    });
    expect((await patch(e.id, { designNeeded: true })).status).toBe(200);
    expect((await cardRow(e.id)).design_needed).toBe(true);
  });

  it('a stand-in works the step as the stage role; a declared fallback keeps its own role', async () => {
    await solo();
    const card = await w.card({ title: 'Stand-in brief' });
    await q(
      `UPDATE cards SET stage='test', status='queued', claim_id=NULL, test_deploy_state='skipped' WHERE id=$1`,
      [card.id],
    );
    const rex = (await q(`SELECT id FROM agents WHERE name='Rex'`))[0] as { id: string };
    const got = await claim(w.t.app.ctx, { cardId: card.id, agentId: rex.id, expectedStage: 'test' });
    expect(got).not.toBeNull();
    const shift = (await q('SELECT * FROM shifts WHERE id=$1', [got!.shiftId]))[0] as Record<string, any>;
    expect(shift.acting_role).toBe('tester');
    const brief = await buildBrief(w.t.app.ctx, shift);
    expect(brief?.role.key).toBe('tester');
    const said = await q(
      `SELECT m.body FROM thread_messages m JOIN threads t ON t.id = m.thread_id WHERE t.card_id=$1`,
      [card.id],
    );
    expect(said.map((m) => m.body).join('\n')).toContain('works the test step as the tester');
    const { actingAgentRow } = await import('../src/runner-gateway/brief.ts');
    const acting = await actingAgentRow(
      w.t.app.ctx.pool,
      shift,
      (await q(`SELECT * FROM agents WHERE name='Rex'`))[0]!,
    );
    expect(acting.permissions).toMatchObject({ browser: true });
  });

  it('the design is decided at the move into Investigate with the crew as it is then', async () => {
    await solo();
    const card = await w.card({ title: 'Designed later' });
    expect(card).toMatchObject({ designNeeded: false });
    const { designNeededAtMove } = await import('../src/dispatcher/staffing.ts');
    const { loadWorkflowById } = await import('../src/catalogue/loader.ts');
    const { workflowView } = await import('../src/commands/cards.ts');
    const row = await cardRow(card.id);
    const wf = (await loadWorkflowById(w.t.app.ctx.pool, row.workflow_version_id))!;
    const planning = wf.definition.stages.find((s) => s.id === 'planning')!;
    const done = planning.outcomes.find((o) => o.kind === 'success')!;
    const at = { ...row, stage: 'planning' };
    // No architect: the card keeps no design.
    expect(
      await designNeededAtMove(
        w.t.app.ctx.pool,
        at,
        wf.definition,
        { design_step: true },
        workflowView(at),
        done.id,
      ),
    ).toBeNull();
    // An architect hired since the card was filed: it gets the design.
    await q(`UPDATE cards SET created_at = now() - interval '1 hour' WHERE id=$1`, [card.id]);
    await w.hire('Ari', 'architect', 'senior');
    const later = { ...(await cardRow(card.id)), stage: 'planning' };
    expect(
      await designNeededAtMove(
        w.t.app.ctx.pool,
        later,
        wf.definition,
        { design_step: true },
        workflowView(later),
        done.id,
      ),
    ).toBe(true);
    // Investigation-only cards are never changed.
    expect(
      await designNeededAtMove(
        w.t.app.ctx.pool,
        { ...later, investigation_only: true },
        wf.definition,
        { design_step: true },
        workflowView(later),
        done.id,
      ),
    ).toBeNull();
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
