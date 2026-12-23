import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { baTaskPass } from '../src/dispatcher/ba-tasks.ts';
import { phasePass } from '../src/dispatcher/phases.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * GWP-558: a queued BA task waits while a BA can work it, however long the queue is. The "no BA was available" fallback
 * runs only when no BA can work: none hired (at once), or all paused or offline for the fallback wait, counted from when
 * the last of them stopped. One world for the file (its database is dropped when it closes); each test starts by firing
 * the BAs of the test before, so it has no BA but the ones it hires.
 */
const MIN = 60_000;
let w: World;
let r: FakeRunner;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

/**
 * Fires the BAs of earlier tests and gives each test a fresh runner connection (an earlier test may have taken the
 * old one offline or left it in a state of its own).
 */
beforeEach(async () => {
  const bas = await q(`SELECT id FROM agents WHERE org_id=$1 AND role_key='ba' AND status='active'`, [
    w.owner.id,
  ]);
  for (const ba of bas) await ok(w.t.req('POST', `/api/agents/${ba.id}/fire`, { cookie: w.owner.cookie }));
  r.close();
  r = await w.connectRunner();
});

const dispatchBa = () => baTaskPass(w.t.app.ctx);
/** Agent names stay taken after a BA is fired, so every hire gets a new one. */
let hired = 0;
const hireBa = () => w.hire(`Ben ${++hired}`, 'ba', 'senior');
/**
 * The runner is still there: `last_seen_at` moves with the fake clock, which does not move by itself (the same way the
 * `keepOnline` test helper keeps a workstation online). The runner connection stays as it is.
 */
async function keepAlive() {
  await q(`UPDATE workstations SET connected=true, last_seen_at=$2 WHERE id=$1`, [
    w.workstationId,
    w.t.clock.now(),
  ]);
}
const taskOf = async (cardId: string) =>
  (await q(`SELECT * FROM ba_tasks WHERE card_id=$1 AND kind='spec_card'`, [cardId]))[0]!;
const specNeededItems = async () => q(`SELECT id, title FROM desk_items WHERE subkind='spec_needed'`);

/** A draft that lacks its requirements, sent to the BA as "Send to BA" does: the server queues a spec task. */
async function draft(title: string) {
  const res = await ok<any>(
    w.t.req('POST', '/api/cards', {
      cookie: w.owner.cookie,
      body: {
        projectId: w.projectId,
        title,
        cardType: 'feature',
        fields: { context: `${title} context` },
        completionAction: 'merge',
      },
    }),
    201,
  );
  const sent = await ok<any>(
    w.t.req('POST', `/api/cards/${res.card.id}/send-to-ba`, { cookie: w.owner.cookie }),
  );
  expect(await taskOf(res.card.id), JSON.stringify(sent.baNotice)).toMatchObject({ status: 'queued' });
  return res.card as { id: string; ref: string };
}

async function endShift(shiftId: string) {
  r.ended(shiftId, 'reported');
  await until(
    async () => (await q(`SELECT 1 FROM shifts WHERE id=$1 AND status='ended'`, [shiftId]))[0],
    3000,
    'shift ended',
  );
}

/** The BA writes every missing field of a started spec shift and reports it done. */
async function reportSpecDone(start: any) {
  const task = start.baTask.specCard;
  const fields = Object.fromEntries(
    (task.missing as string[]).map((k) => [
      k,
      (task.listFields as string[]).includes(k) ? [`${k} text`] : `${k} text`,
    ]),
  );
  const sent = r.report(start.shiftId, {
    kind: 'outcome',
    outcomeId: 'spec_card_done',
    note: 'done',
    data: { fields },
  });
  const res = (await r.waitFor('shift.report.result', (f) => f.reportId === sent.reportId)) as any;
  expect(res.accepted, JSON.stringify(res)).toBe(true);
  await endShift(start.shiftId);
}

/** One BA shift on the next queued spec task, specified by the BA. */
async function specifyOne() {
  const from = r.received.length;
  await dispatchBa();
  const start = (await r.waitFor(
    'shift.start',
    (f) => f.kind === 'ba_task' && f.baTask?.kind === 'spec_card',
    5000,
    from,
  )) as any;
  r.accepted(start.shiftId);
  r.started(start.shiftId);
  await reportSpecDone(start);
  return start;
}

/** A BA is paused or offline: the draft is still queued at the fallback wait, and gets the Desk item after it. */
async function expectFallbackAfterWait(cardId: string) {
  const before = (await specNeededItems()).length;
  await dispatchBa();
  w.t.clock.advance(14 * MIN);
  await dispatchBa();
  expect(await taskOf(cardId)).toMatchObject({ status: 'queued' });
  expect(await specNeededItems()).toHaveLength(before);
  w.t.clock.advance(2 * MIN);
  await dispatchBa();
  expect(await taskOf(cardId)).toMatchObject({ status: 'fallback' });
  expect(await specNeededItems()).toHaveLength(before + 1);
}

describe('one BA busy with a queue of drafts', () => {
  it('20 drafts and one BA: all 20 are specified, past the old 15 minute window, with no Desk item', async () => {
    await hireBa();
    const before = (await specNeededItems()).length;
    const cards = [];
    for (let i = 1; i <= 20; i++) cards.push(await draft(`Draft ${i}`));

    for (let i = 0; i < 20; i++) {
      w.t.clock.advance(1 * MIN); // the last draft waits 20 minutes behind the others
      await keepAlive();
      await specifyOne();
    }
    for (const c of cards) expect(await taskOf(c.id)).toMatchObject({ status: 'done' });
    expect(await specNeededItems()).toHaveLength(before);
  });

  it('a BA that is busy with a shift keeps the other draft queued, and no fallback runs', async () => {
    await hireBa();
    const before = (await specNeededItems()).length;
    await draft('First');
    const second = await draft('Second');
    await keepAlive();
    const from = r.received.length;
    await dispatchBa();
    const running = (await r.waitFor('shift.start', (f) => f.kind === 'ba_task', 5000, from)) as any;
    r.accepted(running.shiftId);
    r.started(running.shiftId);
    // the first shift still runs 20 minutes later (past the old window, inside the shift limit): the second draft
    // waits, because the BA is busy and is not a missing one
    w.t.clock.advance(20 * MIN);
    await keepAlive();
    await dispatchBa();
    expect(await taskOf(second.id)).toMatchObject({ status: 'queued' });
    expect(await specNeededItems()).toHaveLength(before);
    // the BA finishes the first draft, then takes the second
    await reportSpecDone(running);
    await specifyOne();
    expect(await taskOf(second.id)).toMatchObject({ status: 'done' });
    expect(await specNeededItems()).toHaveLength(before);
  });
});

describe('no BA can work: the fallback', () => {
  it('with no BA hired any more, a waiting draft gets the Desk item after the wait', async () => {
    const ben = await hireBa();
    const before = (await specNeededItems()).length;
    const card = await draft('Lonely draft');
    await ok(w.t.req('POST', `/api/agents/${ben.id}/fire`, { cookie: w.owner.cookie }));
    w.t.clock.advance(16 * MIN);
    await dispatchBa();
    expect(await taskOf(card.id)).toMatchObject({ status: 'fallback' });
    expect(await specNeededItems()).toHaveLength(before + 1);
  });

  it('with every BA paused, the Desk item is raised after the wait and not before', async () => {
    const ben = await hireBa();
    const card = await draft('Paused draft');
    await ok(w.t.req('POST', `/api/agents/${ben.id}/pause`, { cookie: w.owner.cookie }));
    await expectFallbackAfterWait(card.id);
  });

  it('with the BA computer offline, the Desk item is raised after the wait and not before', async () => {
    await hireBa();
    r.close();
    await until(async () => !w.t.app.ctx.services.runners.isOnline(w.workstationId), 3000, 'offline');
    await until(
      async () =>
        !(await q('SELECT connected FROM workstations WHERE id=$1', [w.workstationId]))[0]?.connected,
      3000,
      'disconnect recorded',
    );
    const card = await draft('Offline draft');
    await expectFallbackAfterWait(card.id);
  });
});

describe('a BA that stops being able to work while drafts are queued', () => {
  it('paused after one draft: the rest fall back after the wait from the pause', async () => {
    const ben = await hireBa();
    const first = await draft('Done first');
    const second = await draft('Left behind');
    await specifyOne();
    expect(await taskOf(first.id)).toMatchObject({ status: 'done' });
    await ok(w.t.req('POST', `/api/agents/${ben.id}/pause`, { cookie: w.owner.cookie }));
    await expectFallbackAfterWait(second.id);
  });

  /**
   * The second draft has already waited 20 minutes behind the BA's running shift when the BA stops: the wait is
   * counted from that moment, not from when the draft was queued.
   */
  async function secondWaitedPastWindow() {
    const ben = await hireBa();
    await draft('Long first');
    const second = await draft('Long wait');
    await keepAlive();
    const from = r.received.length;
    await dispatchBa();
    const running = (await r.waitFor('shift.start', (f) => f.kind === 'ba_task', 5000, from)) as any;
    r.accepted(running.shiftId);
    r.started(running.shiftId);
    w.t.clock.advance(20 * MIN);
    await keepAlive();
    await dispatchBa();
    expect(await taskOf(second.id)).toMatchObject({ status: 'queued' });
    await reportSpecDone(running);
    return { ben, second };
  }

  it('paused after the draft waited past the old window: the wait counts from the pause', async () => {
    const { ben, second } = await secondWaitedPastWindow();
    await ok(w.t.req('POST', `/api/agents/${ben.id}/pause`, { cookie: w.owner.cookie }));
    await expectFallbackAfterWait(second.id);
  });

  it('offline after the draft waited past the old window: the wait counts from the last heartbeat', async () => {
    const { second } = await secondWaitedPastWindow();
    r.close();
    await until(async () => !w.t.app.ctx.services.runners.isOnline(w.workstationId), 3000, 'offline');
    await expectFallbackAfterWait(second.id);
  });

  it('paused, then resumed before the wait ends: the draft stays queued and the BA takes it', async () => {
    const ben = await hireBa();
    const first = await draft('Done first');
    const second = await draft('Waits for the BA');
    await specifyOne();
    expect(await taskOf(first.id)).toMatchObject({ status: 'done' });
    const before = (await specNeededItems()).length;
    await ok(w.t.req('POST', `/api/agents/${ben.id}/pause`, { cookie: w.owner.cookie }));
    w.t.clock.advance(10 * MIN);
    await dispatchBa();
    expect(await taskOf(second.id)).toMatchObject({ status: 'queued' });
    expect(await specNeededItems()).toHaveLength(before);
    await ok(w.t.req('POST', `/api/agents/${ben.id}/resume`, { cookie: w.owner.cookie }));
    w.t.clock.advance(10 * MIN);
    await keepAlive();
    // back before the wait ended: the BA takes the draft, and no fallback ran
    await specifyOne();
    expect(await taskOf(second.id)).toMatchObject({ status: 'done' });
    expect(await specNeededItems()).toHaveLength(before);
  });

  it('offline, then back before the wait ends: the draft stays queued and the BA takes it', async () => {
    await hireBa();
    const first = await draft('Done first');
    const second = await draft('Waits for the computer');
    await specifyOne();
    expect(await taskOf(first.id)).toMatchObject({ status: 'done' });
    const before = (await specNeededItems()).length;
    r.close();
    await until(async () => !w.t.app.ctx.services.runners.isOnline(w.workstationId), 3000, 'offline');
    w.t.clock.advance(10 * MIN);
    await dispatchBa();
    expect(await taskOf(second.id)).toMatchObject({ status: 'queued' });
    expect(await specNeededItems()).toHaveLength(before);
    r = await w.connectRunner();
    w.t.clock.advance(10 * MIN);
    await keepAlive();
    // back before the wait ended: the BA takes the draft, and no fallback ran
    await specifyOne();
    expect(await taskOf(second.id)).toMatchObject({ status: 'done' });
    expect(await specNeededItems()).toHaveLength(before);
  });
});

/** A phase whose single card is merged: the pass completes it and queues the BA's report task. */
async function completedPhase(name: string) {
  const phase = await ok<any>(
    w.t.req('POST', `/api/projects/${w.projectId}/phases`, {
      cookie: w.owner.cookie,
      body: { name, followups: [] },
    }),
    201,
  );
  const card = await w.card({ title: `${name} card`, specify: false });
  await ok(
    w.t.req('PUT', `/api/cards/${card.id}/phase`, { cookie: w.owner.cookie, body: { phaseId: phase.id } }),
  );
  await seed(w, [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'CardFinalized',
        payload: {
          cardId: card.id,
          action: 'merge',
          resultRef: { mergeCommit: 'abc1234567' },
          toStage: 'done',
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' as const },
    },
  ]);
  await phasePass(w.t.app.ctx);
  return phase as { id: string; ref: string };
}

describe('the same rule for another BA task type (phase report)', () => {
  it('six phase reports and one BA: all are written by the BA, none by the template, past the old window', async () => {
    await hireBa();
    const phases = [];
    for (let i = 1; i <= 6; i++) phases.push(await completedPhase(`Phase ${i}`));
    for (const phase of phases) {
      w.t.clock.advance(3 * MIN); // the last report waits 18 minutes behind the others
      await keepAlive();
      const from = r.received.length;
      await dispatchBa();
      const start = (await r.waitFor(
        'shift.start',
        (f) => f.kind === 'ba_task' && f.baTask?.kind === 'phase_report',
        5000,
        from,
      )) as any;
      r.accepted(start.shiftId);
      r.started(start.shiftId);
      const sent = r.report(start.shiftId, {
        kind: 'outcome',
        outcomeId: 'phase_report',
        note: 'report',
        data: { report: `# ${phase.ref} done` },
      });
      const res = (await r.waitFor('shift.report.result', (f) => f.reportId === sent.reportId)) as any;
      expect(res.accepted, JSON.stringify(res)).toBe(true);
      await endShift(start.shiftId);
    }
    for (const phase of phases) {
      const row = (await q('SELECT status, report FROM phases WHERE id=$1', [phase.id]))[0]!;
      expect(row.status).toBe('awaiting_approval');
      expect(row.report).not.toContain('this summary was generated');
    }
    const tasks = await q(`SELECT status FROM ba_tasks WHERE phase_id=ANY($1::uuid[])`, [
      phases.map((p) => p.id),
    ]);
    expect(tasks.map((t) => t.status)).toEqual(Array(6).fill('done'));
  });
});
