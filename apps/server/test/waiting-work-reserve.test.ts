import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { takesSlotSql } from '../src/runner-gateway/shift-limit.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * GWP-694: a BA task, a question or a DevOps request that waited longer than WAITING_WORK_PRIORITY_MS gets the next
 * free shift of a workstation at its limit before a new card does; at most one such reserved shift runs on a
 * workstation at a time, and the owner's limit is never passed.
 */
const MIN = 60_000;
let w: World;
let r: FakeRunner;

beforeEach(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner();
});
afterEach(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const conn = () => w.t.app.ctx.services.runners.get(w.workstationId)!;
const runPass = () => w.t.app.ctx.services.dispatcher.runPass();
const ago = (ms: number) => new Date(w.t.clock.now().getTime() - ms);

async function keepAlive() {
  await q(`UPDATE workstations SET connected=true, last_seen_at=$2 WHERE id=$1`, [
    w.workstationId,
    w.t.clock.now(),
  ]);
}

/** Shifts running now that take a slot of the limit. */
const running = async () =>
  (
    await q(
      `SELECT id, kind, reserved FROM shifts s WHERE s.workstation_id=$1 AND s.status <> 'ended' AND ${takesSlotSql('s')}
        ORDER BY s.started_at, s.id`,
      [w.workstationId],
    )
  ).map((s) => ({ id: s.id as string, kind: s.kind as string, reserved: s.reserved as boolean }));

/** Checks the limit and the cap after every step. */
async function step(limit: number) {
  await keepAlive();
  await runPass();
  const now = await running();
  expect(now.length).toBeLessThanOrEqual(limit);
  expect(now.filter((s) => s.reserved).length).toBeLessThanOrEqual(1);
  return now;
}

const endShift = (id: string) =>
  q(`UPDATE shifts SET status='ended', ended_at=$2, outcome='reported' WHERE id=$1`, [id, w.t.clock.now()]);

/** `n` busy shifts of an agent that takes no more work (fired), and the limit. */
async function fill(n: number, limit: number): Promise<string[]> {
  const filler = await w.hire(`Filler ${randomUUID().slice(0, 4)}`, 'builder', 'junior');
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, stage, status, runtime, model, overflow, started_at)
       VALUES ($1,$2,$3,$4,'card','build','running','mock','mock',false,$5)`,
      [id, w.owner.id, filler.id, w.workstationId, ago(10 * MIN)],
    );
    ids.push(id);
  }
  await ok(w.t.req('POST', `/api/agents/${filler.id}/fire`, { cookie: w.owner.cookie }));
  conn().maxShifts = limit;
  return ids;
}

async function builders(n: number) {
  for (let i = 0; i < n; i++) await w.hire(`Builder ${i + 1}`, 'builder', 'senior');
}

async function queuedCards(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await w.card({ title: `Queued ${i + 1}` })).id);
  const cards = await q(`SELECT id, status FROM cards WHERE id = ANY($1::uuid[])`, [ids]);
  expect(cards.map((c) => c.status)).toEqual(ids.map(() => 'queued'));
  return ids;
}

/** A draft sent to the BA: the server queues a `spec_card` task. Returns the task id. */
async function baTask(title: string, waited: number): Promise<string> {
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
  await ok(w.t.req('POST', `/api/cards/${res.card.id}/send-to-ba`, { cookie: w.owner.cookie }));
  const task = (await q(`SELECT id FROM ba_tasks WHERE card_id=$1 AND status='queued'`, [res.card.id]))[0]!;
  await q(`UPDATE ba_tasks SET updated_at=$2 WHERE id=$1`, [task.id, ago(waited)]);
  return task.id as string;
}

async function question(waited: number): Promise<string> {
  const sam = await w.hire(`Sam ${randomUUID().slice(0, 4)}`, 'builder', 'senior');
  const itemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(itemId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId: itemId,
          projectId: w.projectId,
          askedBy: { kind: 'system' },
          question: 'Should the retry delay be 5 or 10 seconds?',
          options: [],
          blocking: false,
          routedTo: 'agent',
          routedAgentId: sam.id,
          pinned: false,
          affectedCardIds: [],
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' },
    },
  ]);
  await q(`UPDATE desk_items SET updated_at=$2 WHERE id=$1`, [itemId, ago(waited)]);
  return itemId;
}

async function devopsRequest(waited: number): Promise<string> {
  await ok(
    w.t.req('POST', '/api/devops/requests', {
      cookie: w.owner.cookie,
      body: { workstationId: w.workstationId, summary: 'Install the toolchain' },
    }),
    201,
  );
  const req = (await q(`SELECT id FROM devops_requests ORDER BY created_at DESC LIMIT 1`))[0]!;
  await q(`UPDATE devops_requests SET created_at=$2 WHERE id=$1`, [req.id, ago(waited)]);
  return req.id as string;
}

const newOf = (before: { id: string }[], after: { id: string; kind: string; reserved: boolean }[]) =>
  after.filter((s) => !before.some((b) => b.id === s.id));

describe('a reserved shift for overdue waiting work', () => {
  const nextSlotGoesTo = async (kind: string, add: () => Promise<unknown>) => {
    await builders(3);
    const busy = await fill(2, 2);
    await queuedCards(3);
    await add();
    // AC1-3: one shift ends; the next free shift goes to the overdue work, not to a card.
    await endShift(busy[0]!);
    const before = await running();
    const first = newOf(before, await step(2));
    expect(first).toEqual([expect.objectContaining({ kind, reserved: true })]);
    // The one after that goes to a card.
    await endShift(busy[1]!);
    const mid = await running();
    const second = newOf(mid, await step(2));
    expect(second).toEqual([expect.objectContaining({ kind: 'card', reserved: false })]);
  };

  it('AC1: limit 2, both busy, three cards and a BA task waiting 3 minutes: the BA task, then a card', async () => {
    await w.hire('Ben', 'ba', 'senior');
    await nextSlotGoesTo('ba_task', () => baTask('Draft', 3 * MIN));
  });

  it('AC2: the same with a question', async () => {
    await nextSlotGoesTo('question', () => question(3 * MIN));
  });

  it('AC3: the same with a DevOps request', async () => {
    await nextSlotGoesTo('devops', () => devopsRequest(3 * MIN));
  });

  it('AC4: the oldest of an overdue BA task, question and DevOps request goes first', async () => {
    await w.hire('Ben', 'ba', 'senior');
    await builders(1);
    const busy = await fill(2, 2);
    await queuedCards(1);
    await baTask('Draft', 4 * MIN);
    await devopsRequest(3 * MIN);
    await question(5 * MIN);
    await endShift(busy[0]!);
    const before = await running();
    expect(newOf(before, await step(2))).toEqual([
      expect.objectContaining({ kind: 'question', reserved: true }),
    ]);
  });

  it('AC4: the DevOps request when it waited longest', async () => {
    await w.hire('Ben', 'ba', 'senior');
    const busy = await fill(2, 2);
    await baTask('Draft', 4 * MIN);
    await devopsRequest(6 * MIN);
    await question(5 * MIN);
    await endShift(busy[0]!);
    const before = await running();
    expect(newOf(before, await step(2))).toEqual([
      expect.objectContaining({ kind: 'devops', reserved: true }),
    ]);
  });

  it('AC5: work that waited less than the threshold does not go before a queued card', async () => {
    await w.hire('Ben', 'ba', 'senior');
    await builders(1);
    const busy = await fill(2, 2);
    await queuedCards(1);
    await baTask('Draft', 1 * MIN);
    await endShift(busy[0]!);
    const before = await running();
    expect(newOf(before, await step(2))).toEqual([
      expect.objectContaining({ kind: 'card', reserved: false }),
    ]);
  });

  it('AC6/AC7: ten BA tasks and ten cards both keep moving, never more than one reserved shift, never over the limit', async () => {
    await w.hire('Ben', 'ba', 'senior');
    await w.hire('Bea', 'ba', 'senior');
    // A claimed card keeps its builder busy (its shift is only ended here), so one builder per card.
    await builders(10);
    await fill(2, 2);
    await queuedCards(10);
    for (let i = 0; i < 10; i++) await baTask(`Draft ${i + 1}`, 3 * MIN);
    const started = { card: 0, ba_task: 0 };
    for (let i = 0; i < 16; i++) {
      w.t.clock.advance(1000);
      const now = await running();
      if (now[0]) await endShift(now[0].id);
      const before = await running();
      for (const s of newOf(before, await step(2)))
        if (s.kind === 'card' || s.kind === 'ba_task') started[s.kind]++;
    }
    expect(started.card).toBeGreaterThanOrEqual(4);
    expect(started.ba_task).toBeGreaterThanOrEqual(4);
  });

  it('AC6: a workstation with a limit of 1 alternates between waiting work and cards', async () => {
    await w.hire('Ben', 'ba', 'senior');
    await builders(4);
    await fill(1, 1);
    await queuedCards(4);
    for (let i = 0; i < 4; i++) await baTask(`Draft ${i + 1}`, 3 * MIN);
    const kinds: string[] = [];
    for (let i = 0; i < 6; i++) {
      w.t.clock.advance(1000);
      for (const s of await running()) await endShift(s.id);
      for (const s of await step(1)) kinds.push(s.kind);
    }
    expect(kinds).toEqual(['ba_task', 'card', 'ba_task', 'card', 'ba_task', 'card']);
  });

  it('AC8: without waiting work the cards are claimed as before (order and number per pass)', async () => {
    // One builder per card: a claimed card keeps its builder busy (its shift is only ended here).
    await builders(5);
    await fill(0, 2);
    const ids = await queuedCards(5);
    const refs = new Map(
      (await q(`SELECT id, ref FROM cards WHERE id = ANY($1::uuid[])`, [ids])).map((c) => [c.id, c.ref]),
    );
    const perPass: string[][] = [];
    for (let i = 0; i < 4; i++) {
      const made = await runPass();
      perPass.push(made.map((m) => refs.get(m.cardId) as string));
      for (const s of await running()) await endShift(s.id);
      await keepAlive();
    }
    const [a, b, c, d, e] = ids.map((id) => refs.get(id) as string);
    expect(perPass).toEqual([[a, b], [c, d], [e], []]);
    expect((await q(`SELECT count(*)::int AS n FROM shifts WHERE reserved`))[0]!.n).toBe(0);
  });
});

describe('why a BA task waits', () => {
  it('a BA task behind a full workstation records the shift limit and since when; a dispatch clears it', async () => {
    await w.hire('Ben', 'ba', 'senior');
    const busy = await fill(1, 1);
    const taskId = await baTask('Draft', 0);
    await step(1);
    const t = (await q(`SELECT wait_reason, wait_since FROM ba_tasks WHERE id=$1`, [taskId]))[0]!;
    expect(t.wait_reason).toBe('shift_limit');
    expect(t.wait_since).not.toBeNull();
    // The board shows it on the draft card.
    const cardId = (await q(`SELECT card_id FROM ba_tasks WHERE id=$1`, [taskId]))[0]!.card_id;
    const board = await ok<any>(
      w.t.req('GET', `/api/board?projectId=${w.projectId}`, { cookie: w.owner.cookie }),
    );
    const cards = (board.columns ?? []).flatMap((c: any) => c.cards ?? []);
    expect(cards.find((c: any) => c.id === cardId)?.baWait).toEqual({
      reason: 'shift_limit',
      since: new Date(t.wait_since).toISOString(),
    });
    // So does the card page.
    const card = await ok<any>(w.t.req('GET', `/api/cards/${cardId}`, { cookie: w.owner.cookie }));
    expect(card.baWait).toEqual({ reason: 'shift_limit', since: new Date(t.wait_since).toISOString() });
    // Unchanged on the next pass: no new event.
    const events = async () =>
      (await q(`SELECT count(*)::int AS n FROM events WHERE type='BaTaskWaiting'`))[0]!.n as number;
    const n = await events();
    await step(1);
    expect(await events()).toBe(n);
    await endShift(busy[0]!);
    await step(1);
    const after = (await q(`SELECT status, wait_reason, wait_since FROM ba_tasks WHERE id=$1`, [taskId]))[0]!;
    expect(after).toMatchObject({ status: 'running', wait_reason: null, wait_since: null });
    const cleared = await ok<any>(w.t.req('GET', `/api/cards/${cardId}`, { cookie: w.owner.cookie }));
    expect(cleared.baWait).toBeUndefined();
  });
});

describe('overdue work no pass would start does not hide work that can run', () => {
  /** Moves BA tasks to a second project and pauses it: they stay queued and overdue, but no pass starts them. */
  async function heldElsewhere(taskIds: string[]) {
    const other = await ok<any>(
      w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key: 'HLD', name: 'Held' } }),
      201,
    );
    const otherId = (other.project ?? other).id as string;
    await ok(w.t.req('POST', `/api/projects/${otherId}/pause`, { cookie: w.owner.cookie, body: {} }));
    await q(`UPDATE ba_tasks SET project_id=$2 WHERE id = ANY($1::uuid[])`, [taskIds, otherId]);
  }

  it('35 older overdue tasks of a paused project: the servable draft still gets the reserved shift', async () => {
    await w.hire('Ben', 'ba', 'senior');
    await builders(3);
    const held: string[] = [];
    for (let i = 0; i < 35; i++) held.push(await baTask(`Held ${i + 1}`, 10 * MIN));
    await heldElsewhere(held);
    const busy = await fill(2, 2);
    await queuedCards(3);
    const servable = await baTask('Servable', 3 * MIN);
    await endShift(busy[0]!);
    const before = await running();
    expect(newOf(before, await step(2))).toEqual([
      expect.objectContaining({ kind: 'ba_task', reserved: true }),
    ]);
    expect((await q(`SELECT status FROM ba_tasks WHERE id=$1`, [servable]))[0]?.status).toBe('running');
    const heldStates = await q(`SELECT DISTINCT status FROM ba_tasks WHERE id = ANY($1::uuid[])`, [held]);
    expect(heldStates.map((s) => s.status)).toEqual(['queued']);
  });

  it('the overdue list leaves out held work and batches at their in-flight limit, puts batch work last and pages on', async () => {
    const { overdueWaitingWork } = await import('../src/dispatcher/waiting-work.ts');
    const ctx = w.t.app.ctx;
    // A BA to send drafts to, on a full workstation, so nothing starts while the list is built.
    await w.hire('Ben', 'ba', 'senior');
    await fill(2, 2);
    const held = await baTask('Held', 9 * MIN);
    await heldElsewhere([held]);
    // A batch with two items running (its in-flight limit) and one queued: the queued one is not overdue work now.
    const full = randomUUID();
    const fullItems = [
      await baTask('Full 1', 8 * MIN),
      await baTask('Full 2', 8 * MIN),
      await baTask('Full 3', 8 * MIN),
    ];
    await q(`UPDATE ba_tasks SET batch_id=$2 WHERE id = ANY($1::uuid[])`, [fullItems, full]);
    await q(`UPDATE ba_tasks SET status='running' WHERE id = ANY($1::uuid[])`, [fullItems.slice(0, 2)]);
    // A batch intake task that waited longest still comes after the other work.
    const batchTask = await baTask('Batch', 7 * MIN);
    await q(`UPDATE ba_tasks SET kind='batch_intake', batch_id=$2 WHERE id=$1`, [batchTask, randomUUID()]);
    const a = await baTask('A', 6 * MIN);
    const b = await baTask('B', 5 * MIN);
    const c = await baTask('C', 4 * MIN);
    const now = w.t.clock.now();
    const limited = [w.workstationId];
    const all = await overdueWaitingWork(ctx, now, limited, null, 100);
    expect(all.map((i) => i.id)).toEqual([a, b, c, batchTask]);
    // Page by page (two at a time) gives the same order.
    const first = await overdueWaitingWork(ctx, now, limited, null, 2);
    const second = await overdueWaitingWork(ctx, now, limited, first[1] ?? null, 2);
    const third = await overdueWaitingWork(ctx, now, limited, second[1] ?? null, 2);
    expect([...first, ...second, ...third].map((i) => i.id)).toEqual([a, b, c, batchTask]);
    expect(third).toHaveLength(0);
  });
});
