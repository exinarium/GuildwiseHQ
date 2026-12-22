import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  approve,
  cardRow,
  DIFF_SMALL,
  eventsOfType,
  handoff,
  hireTeam,
  pipeline,
  testFail,
  testPass,
} from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const detail = (id: string) => ok<any>(w.t.req('GET', `/api/cards/${id}`, { cookie: w.owner.cookie }));
const board = async () =>
  (await ok<any>(w.t.req('GET', `/api/board?projectId=${w.projectId}`, { cookie: w.owner.cookie }))).columns;

describe('tester fail -> rework to Build -> review -> Test (GWP-214)', () => {
  it('sends the same card back to Build for its original builder; no child card; then review and Test again', async () => {
    await freshState();
    await hireTeam(w, { builders: ['Bea', 'Cy'] });
    const card = await w.card({ title: 'Login page', docsNeeded: true });
    await p.toTest('Bea', ['Rex']);
    expect((await cardRow(card.id)).stage).toBe('test');
    const cardsBefore = (await q('SELECT count(*)::int AS n FROM cards'))[0]!.n;

    const { start: tstart } = await p.run('Tess', testFail());
    expect(tstart.brief.shift.stage).toBe('test');
    // a reviewed classic card keeps its reviewed commit: no rebase before Test
    expect(tstart.prepare.rebase).toBe(false);

    expect(await cardRow(card.id)).toMatchObject({
      stage: 'build',
      status: 'queued',
      claim_id: null,
      rework_round: 1,
    });
    expect((await q('SELECT count(*)::int AS n FROM cards'))[0]!.n).toBe(cardsBefore);
    expect(await q('SELECT 1 FROM cards WHERE parent_card_id=$1', [card.id])).toHaveLength(0);

    // the card is in Rework (nothing waits on a child); the thread carries the evidence
    const cols = await board();
    expect(cols.find((c: any) => c.name === 'Rework').cards.map((c: any) => c.ref)).toContain(card.ref);
    const d = await detail(card.id);
    expect(d.testing.waitingOn ?? null).toBeNull();
    expect(d.testing.testRuns).toHaveLength(1);
    expect(d.testing.testRuns[0]).toMatchObject({ result: 'failed', kind: 'feature' });
    const evidence = (await eventsOfType('ThreadMessagePosted')).filter(
      (e) => e.cardId === card.id && /goes back to .* as rework round 1/.test(e.body),
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]!.body).toContain('Expected redirect, got 500');

    // the original builder (Bea) gets the card first, in the card's own worktree, with the failure as review comments
    const fix = await p.run('Bea', handoff('fixed'), DIFF_SMALL);
    expect(fix.start.brief.card.ref).toBe(card.ref);
    expect(fix.start.brief.reviewComments[0]!.comments).toContain('Expected redirect, got 500');
    expect(fix.start.worktree).toMatchObject({ mode: 'reuse', branchName: tstart.worktree?.branchName });

    // review, then Test again; pass moves to Docs (docsNeeded) with evidence attached
    await p.run('Rex', approve());
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'queued' });
    await p.run('Tess', testPass('all green'));
    expect((await cardRow(card.id)).stage).toBe('docs');
    const runs = (await detail(card.id)).testing.testRuns;
    expect(runs.map((x: any) => x.result)).toEqual(['failed', 'passed']);
    expect(runs[1].evidence).toMatchObject({ summary: 'all green', commands: ['pnpm e2e'] });
  });

  it('pass goes straight to Finalize when no docs are needed', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'No docs' });
    await p.toTest('Bea', ['Rex']);
    await p.run('Tess', testPass());
    expect((await cardRow(card.id)).stage).toBe('finalize');
    expect((await cardRow(card.id)).status).toBe('queued');
    const d = await detail(card.id);
    expect(d.testing.finalize).toMatchObject({ available: true, action: 'merge', state: 'idle' });
  });

  it('a failure in the E2E spec goes back to the tester on the same card: no bug card', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Spec rework' });
    await p.toTest('Bea', ['Rex']);
    const fail = testFail('Selector is stale');
    await p.run('Tess', { ...fail, data: { ...fail.data, failureScope: 'e2e_spec' } });
    expect(await q('SELECT 1 FROM cards WHERE parent_card_id=$1', [card.id])).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'queued', claim_id: null });
    const mine = (rows: any[]) => rows.filter((e) => e.cardId === card.id);
    expect(mine(await eventsOfType('TestReworkRequested'))).toHaveLength(1);
    expect(mine(await eventsOfType('TestFailed'))).toHaveLength(0);
    const { start } = await p.run('Tess', testPass('fixed the spec'));
    expect(start.brief.card.ref).toBe(card.ref);
    expect((await cardRow(card.id)).stage).toBe('finalize');
    expect((await detail(card.id)).testing.testRuns.map((x: any) => x.result)).toEqual(['failed', 'passed']);
  });

  it('a handoff saying the failure is not caused by the card goes on to review: no extra card, no block', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Flaky env' });
    await p.toTest('Bea', ['Rex']);
    await p.run('Tess', testFail('Env down'));
    await p.run(
      'Bea',
      handoff('Not caused by this card: the same test fails at the base commit abc1234'),
      DIFF_SMALL,
    );
    expect(await cardRow(card.id)).toMatchObject({
      stage: expect.stringMatching(/review/),
      status: 'queued',
    });
    expect(await q('SELECT 1 FROM cards WHERE parent_card_id=$1', [card.id])).toHaveLength(0);
    await p.run('Rex', approve());
    expect((await cardRow(card.id)).stage).toBe('test');
  });
});
