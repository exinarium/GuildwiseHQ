import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baTaskPass } from '../src/dispatcher/ba-tasks.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { hireLeanTeam, leanPipeline, planned, resetLean } from './helpers/lean.ts';
import { cardRow } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';
import { twoOptions } from './helpers/questions.ts';

/**
 * A card that reaches planning without the fields the planner needs (a webhook card) goes back to the BA's specify step,
 * once. It never starts a question shift: a question shift cannot write card fields.
 */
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

async function team() {
  await freshState();
  await resetLean();
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  await hireLeanTeam(w);
  await w.hire('Ben', 'ba', 'senior');
}

/** A card waiting in planning whose test plan and constraints were removed (the webhook bypass). */
async function incompleteCard() {
  const card = await w.card();
  expect((await cardRow(card.id)).stage).toBe('planning');
  await q(`UPDATE cards SET fields = fields - 'testPlan' - 'constraints' WHERE id=$1`, [card.id]);
  return card;
}

const count = async (sql: string, args: unknown[]) => Number((await q(sql, args))[0]!.n);
const questionShifts = (cardId: string) =>
  count(`SELECT count(*)::int AS n FROM shifts WHERE card_id=$1 AND kind='question'`, [cardId]);
const specTasks = (cardId: string) =>
  count(`SELECT count(*)::int AS n FROM ba_tasks WHERE card_id=$1 AND kind='spec_card'`, [cardId]);
const returns = (cardId: string) =>
  count(`SELECT count(*)::int AS n FROM events WHERE stream_id=$1 AND type='CardReturnedForSpec'`, [
    `card-${cardId}`,
  ]);

/** Dispatches the queued `spec_card` task to the BA and returns its `shift.start`. */
async function dispatchBa() {
  await keepOnline(w);
  const from = r.received.length;
  await baTaskPass(w.t.app.ctx);
  const start = (await r.waitFor(
    'shift.start',
    (f) => f.kind === 'ba_task' && f.baTask?.kind === 'spec_card',
    8000,
    from,
  )) as any;
  r.accepted(start.shiftId);
  r.started(start.shiftId);
  return start;
}
async function baReport(start: any, outcomeId: string, note: string, data: unknown) {
  const sent = r.report(start.shiftId, { kind: 'outcome', outcomeId, note, data });
  const res = (await r.waitFor('shift.report.result', (f) => f.reportId === sent.reportId)) as any;
  r.ended(start.shiftId, 'reported');
  return res;
}

describe('the planner finds the card incomplete', () => {
  it('(a) a plan report sends the card to the BA once, with no question shift', async () => {
    await team();
    const card = await incompleteCard();
    const { res } = await p.run('Pia', planned('first look: the card has no test plan'));
    expect(res.accepted, JSON.stringify(res)).toBe(true);
    expect(await cardRow(card.id)).toMatchObject({ status: 'draft', stage: 'spec' });
    expect(await specTasks(card.id)).toBe(1);
    expect(await returns(card.id)).toBe(1);
    expect(await questionShifts(card.id)).toBe(0);
    const [note] = await q(
      `SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [card.id],
    );
    expect(note!.body).toContain('first look: the card has no test plan');
  });

  it('(b) when the BA writes the fields the card is planned without the owner', async () => {
    await team();
    const card = await incompleteCard();
    await p.run('Pia', planned());
    const start = await dispatchBa();
    const task = start.baTask.specCard;
    const fields = Object.fromEntries(
      (task.missing as string[]).map((k) => [
        k,
        (task.listFields as string[]).includes(k) ? [`${k} text`] : `${k} text`,
      ]),
    );
    const done = await baReport(start, 'spec_card_done', 'done', { fields });
    expect(done.accepted, JSON.stringify(done)).toBe(true);
    expect((await cardRow(card.id)).stage).toBe('planning');
    const { res } = await p.run('Pia', planned());
    expect(res.accepted, JSON.stringify(res)).toBe(true);
    expect((await cardRow(card.id)).stage).toBe('investigate');
  });

  it('(c) when the BA cannot specify it the alert is unpinned, held for the CEO, with the BA note', async () => {
    await team();
    const card = await incompleteCard();
    await p.run('Pia', planned());
    const start = await dispatchBa();
    const res = await baReport(start, 'spec_card_fail', 'The card says nothing a test could check', {});
    expect(res.accepted).toBe(true);
    const items = await q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind='spec_needed'`, [card.id]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ pinned: false });
    expect(items[0]!.title).toContain('The card says nothing a test could check');
    expect((await cardRow(card.id)).status).toBe('draft');
    expect(await questionShifts(card.id)).toBe(0);
  });

  it('(d) a second return goes to the CEO alert, with no second BA task or question shift', async () => {
    await team();
    const card = await incompleteCard();
    await p.run('Pia', planned());
    expect(await specTasks(card.id)).toBe(1);
    // a person moves the card back to planning, still incomplete
    await q(`UPDATE ba_tasks SET status='cancelled' WHERE card_id=$1`, [card.id]);
    await q(`UPDATE cards SET stage='planning', status='queued' WHERE id=$1`, [card.id]);
    await p.run('Pia', planned());
    expect(await specTasks(card.id)).toBe(1);
    expect(await returns(card.id)).toBe(2);
    expect(await questionShifts(card.id)).toBe(0);
    const items = await q(`SELECT pinned FROM desk_items WHERE card_id=$1 AND subkind='spec_needed'`, [
      card.id,
    ]);
    expect(items).toEqual([{ pinned: false }]);
    expect((await cardRow(card.id)).status).toBe('draft');
  });

  it('a blocking question in planning takes the same route (B); a non-blocking one is refused', async () => {
    await team();
    const card = await incompleteCard();
    const start = await p.next('Pia');
    await p.startShift(r, start);
    const soft = await p.report(r, start.shiftId, {
      kind: 'question',
      text: 'The test plan is missing: what should it say?',
      ...twoOptions(),
      blocking: false,
      doing: 'planning',
    });
    expect(soft.accepted).toBe(false);
    expect(soft.error).toContain('aom plan');
    const hard = await p.report(r, start.shiftId, {
      kind: 'question',
      text: 'The test plan is missing: what should it say, exactly?',
      ...twoOptions(),
      blocking: true,
      doing: 'planning',
    });
    expect(hard.accepted, JSON.stringify(hard)).toBe(true);
    r.ended(start.shiftId, 'reported');
    expect(await cardRow(card.id)).toMatchObject({ status: 'draft', stage: 'spec' });
    expect(await specTasks(card.id)).toBe(1);
    expect(await questionShifts(card.id)).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM desk_items WHERE card_id=$1`, [card.id])).toBe(0);
  });

  it('(e) a complete card keeps the question route', async () => {
    await team();
    const card = await w.card();
    const start = await p.next('Pia');
    await p.startShift(r, start);
    const res = await p.report(r, start.shiftId, {
      kind: 'question',
      text: 'Which of the two payment providers should this use?',
      ...twoOptions(),
      blocking: true,
      doing: 'planning',
    });
    expect(res.accepted, JSON.stringify(res)).toBe(true);
    r.ended(start.shiftId, 'reported');
    expect(await returns(card.id)).toBe(0);
    expect(await specTasks(card.id)).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM desk_items WHERE card_id=$1`, [card.id])).toBe(1);
  });
});
