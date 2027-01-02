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
} from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * GWP-11: a card whose remaining work is in the E2E spec went tester -> builder (who may not change E2E paths) ->
 * tester, every 20 seconds. GWP-214: a product failure sends the card itself back to Build as rework (no bug card).
 */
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

/** A product-scope failure whose report names `paths` and says `what`. */
const failing = (
  title: string,
  over: { note?: string; output?: string; scope?: 'product' | 'e2e_spec' } = {},
) => {
  const base = testFail(title);
  return {
    ...base,
    note: over.note ?? base.note,
    data: {
      ...base.data,
      ...(over.output !== undefined ? { outputExcerpt: over.output } : {}),
      ...(over.scope ? { failureScope: over.scope } : {}),
    },
  };
};
const E2E_ONLY = {
  note: 'The capture run did not produce the 9 jpgs. e2e/tests/guide-screenshots.spec.ts still has the old selectors.',
  output: 'Error: ENOENT: no such file or directory, open e2e/screenshots/guide-01.jpg',
};
const PRODUCT = {
  note: 'Open login, submit. apps/server/src/auth/login.ts returns 500.',
  output: 'Error: 500 at apps/server/src/auth/login.ts:42',
};
const children = (parentId: string) =>
  q('SELECT * FROM cards WHERE parent_card_id=$1 ORDER BY created_at', [parentId]);
const mine = (rows: any[], id: string) => rows.filter((e) => e.cardId === id);
/** What the runner measures when the tester committed only spec changes since the review: the review is kept. */
const specOnlyMove = async (cardId: string, to: string) => {
  const from = (await cardRow(cardId)).reviewed_sha as string;
  return { verdictDiffs: [{ from, to, paths: ['e2e/login.spec.ts'], truncated: false }] };
};
const openItem = async (cardId: string) =>
  (
    await q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind='tester_loop' ORDER BY created_at DESC`, [
      cardId,
    ])
  )[0];
const answerItem = (id: string, optionId: string | undefined, answer: string) =>
  ok(
    w.t.req('POST', `/api/desk/${id}/answer`, {
      cookie: w.owner.cookie,
      body: { answer, ...(optionId ? { optionId } : {}), ledger: { scope: 'feature' } },
    }),
  );

/** A card in Test whose E2E-spec reworks hit the cap: one open `tester_loop` question. */
async function cappedCard(title: string) {
  await freshState();
  await hireTeam(w);
  const card = await w.card({ title });
  await p.toTest('Bea', ['Rex']);
  for (let i = 0; i < 4; i++) await p.run('Tess', failing('Spec still wrong', { scope: 'e2e_spec' }));
  expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'blocked' });
  return { card };
}

describe('a product failure (GWP-214)', () => {
  it('sends the card back to Build as rework: no child card, rework_round + 1, the evidence in the note', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Normal bug' });
    await p.toTest('Bea', ['Rex']);
    const before = await cardRow(card.id);
    const cardsBefore = (await q('SELECT count(*)::int AS n FROM cards'))[0]!.n;
    await p.run('Tess', failing('Login is broken', PRODUCT));
    expect(await children(card.id)).toHaveLength(0);
    expect((await q('SELECT count(*)::int AS n FROM cards'))[0]!.n).toBe(cardsBefore);
    expect(await cardRow(card.id)).toMatchObject({
      stage: 'build',
      status: 'queued',
      rework_round: before.rework_round + 1,
    });
    expect(mine(await eventsOfType('TestReworkRequested'), card.id)).toHaveLength(0);
    expect(await openItem(card.id)).toBeUndefined();
    const failed = mine(await eventsOfType('TestFailed'), card.id);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ rework: true, toStage: 'build' });
    expect(failed[0].bugCardId).toBeUndefined();
    expect(failed[0].reworkNote).toContain('Test failed on');
    expect(failed[0].reworkNote).toContain(PRODUCT.note);
    expect(failed[0].reworkNote).toContain(PRODUCT.output);
    expect(failed[0].reworkNote).toContain('Repro commands:');
    expect(failed[0].reworkNote).toMatch(/at commit \S+:/);
  });

  it('caps the output of the failure in the rework note at 4000 characters', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Long output' });
    await p.toTest('Bea', ['Rex']);
    await p.run('Tess', failing('Long', { note: PRODUCT.note, output: 'y'.repeat(5000) }));
    const [ev] = mine(await eventsOfType('TestFailed'), card.id);
    expect((ev.reworkNote.match(/y/g) ?? []).length).toBe(4000);
  });

  it('the builder brief shows the failure as the review comments, and the card goes on to review and Test again', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Round trip' });
    await p.toTest('Bea', ['Rex']);
    await p.run('Tess', failing('Login is broken', PRODUCT));
    const { start } = await p.run('Bea', handoff('fixed'), DIFF_SMALL);
    expect(start.brief.reviewComments[0]!.comments).toContain(PRODUCT.note);
    expect(start.brief.reviewComments[0]!.reviewerName).toContain('Test: tests failed');
    expect(await cardRow(card.id)).toMatchObject({ stage: expect.stringMatching(/review/) });
    await p.run('Rex', approve());
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test' });
    expect(await children(card.id)).toHaveLength(0);
  });

  it("naming only E2E paths in the note or the command still reworks the card: the scope is the tester's", async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Docs card' });
    await p.toTest('Bea', ['Rex']);
    const f = failing('Spec path failure', { note: 'e2e/x.spec.ts:12 fails', output: '' });
    f.data.commands = ['pnpm exec playwright test e2e/x.spec.ts:12'];
    await p.run('Tess', f);
    expect(await children(card.id)).toHaveLength(0);
    expect(mine(await eventsOfType('TestReworkRequested'), card.id)).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', status: 'queued' });
  });

  it('a second failure keeps counting on rework_round and creates no card', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Twice' });
    await p.toTest('Bea', ['Rex']);
    await p.run('Tess', failing('First', PRODUCT));
    await p.toTest('Bea', ['Rex']);
    await p.run('Tess', failing('Second', PRODUCT));
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', rework_round: 2 });
    expect(await children(card.id)).toHaveLength(0);
  });
});

describe('the tester_loop question after the rework cap', () => {
  it('option builder: the card goes back to Build as rework, no bug card', async () => {
    const { card } = await cappedCard('Option builder');
    const item = (await openItem(card.id))!;
    expect(item.options.map((o: any) => o.id)).toEqual(['builder', 'tester', 'cancel']);
    expect(item.options[0].label).toMatch(/rework/);
    await answerItem(item.id, 'builder', 'The product is wrong');
    expect(await children(card.id)).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', status: 'queued' });
  });

  it('option tester: the card goes back to the tester with the decision as instruction', async () => {
    const { card } = await cappedCard('Option tester');
    await answerItem((await openItem(card.id))!.id, 'tester', 'Edit the spec and run the capture yourself');
    expect(await children(card.id)).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'queued' });
    const rework = mine(await eventsOfType('TestReworkRequested'), card.id).filter((e) => e.instruction);
    expect(rework).toHaveLength(1);
    expect(rework[0].instruction).toContain('run the capture yourself');
  });

  it('option cancel: the card is cancelled', async () => {
    const { card } = await cappedCard('Option cancel');
    await answerItem((await openItem(card.id))!.id, 'cancel', 'Give up on it');
    expect(await cardRow(card.id)).toMatchObject({ status: 'cancelled' });
  });
});

describe('the rework cap', () => {
  it('asks the CEO route after 3 reworks with no new commit; a new commit counts afresh', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Never converges' });
    await p.toTest('Bea', ['Rex']);
    const specFail = () => failing('Spec still wrong', { scope: 'e2e_spec' });
    for (let i = 0; i < 3; i++) {
      await p.run('Tess', specFail());
      expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'queued' });
    }
    expect(mine(await eventsOfType('TestReworkRequested'), card.id)).toHaveLength(3);
    // the 4th request would be a rework with the branch unchanged: it becomes a question instead
    await p.run('Tess', specFail());
    expect(mine(await eventsOfType('TestReworkRequested'), card.id)).toHaveLength(3);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'blocked' });
    const item = (await openItem(card.id))!;
    expect(item.title).toMatch(/E2E rework 3 times in a row with no new commit/);
    expect(item.data.reason).toBe('rework_cap');

    // answered "back to the tester": the count starts again
    await answerItem(item.id, 'tester', 'Try once more');
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'queued' });
    await p.run('Tess', specFail());
    expect(await cardRow(card.id)).toMatchObject({ status: 'queued' });
    expect(
      await q(`SELECT 1 FROM desk_items WHERE card_id=$1 AND subkind='tester_loop'`, [card.id]),
    ).toHaveLength(1);
  });

  it('a tester that commits every shift is still capped at 6 reworks in all', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Commits every shift' });
    await p.toTest('Bea', ['Rex']);
    for (let i = 0; i < 7; i++) {
      const start = await p.next('Tess');
      await p.startShift(r, start, `cafe00${i}`, await specOnlyMove(card.id, `cafe00${i}`));
      await p.report(r, start.shiftId, failing('Spec churn', { scope: 'e2e_spec' }));
      r.ended(start.shiftId, 'reported');
      await until(
        async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
        3000,
        'shift ended',
      );
    }
    expect(mine(await eventsOfType('TestReworkRequested'), card.id)).toHaveLength(6);
    const item = (await openItem(card.id))!;
    expect(item.data).toMatchObject({ reason: 'rework_cap', cap: 'total' });
    expect(item.title).toMatch(/rework 6 times since the last test result/);
    expect(await cardRow(card.id)).toMatchObject({ status: 'blocked' });
  }, 90_000);

  it('progress on the branch (a new head commit) resets the count', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Progressing' });
    await p.toTest('Bea', ['Rex']);
    const specFail = () => failing('Spec better', { scope: 'e2e_spec' });
    for (let i = 0; i < 4; i++) {
      // the tester committed in its previous shift: every shift starts at a new commit
      const start = await p.next('Tess');
      await p.startShift(r, start, `beef00${i}`, await specOnlyMove(card.id, `beef00${i}`));
      await p.report(r, start.shiftId, specFail());
      r.ended(start.shiftId, 'reported');
      await until(
        async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
        3000,
        'shift ended',
      );
    }
    expect(mine(await eventsOfType('TestReworkRequested'), card.id)).toHaveLength(4);
    expect(await openItem(card.id)).toBeUndefined();
  }, 60_000);
});
