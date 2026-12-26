import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { questionStatus } from '../src/commands/question-flow.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * The wait for a free shift stored on a DevOps request or a question is on the API the web and the runner read: the
 * DevOps request DTO, the card page's blockers and `question.status`. Absent (never null) when there is no wait.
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

const ctx = () => w.t.app.ctx;
const conn = () => ctx().services.runners.get(w.workstationId)!;
const ago = (ms: number) => new Date(w.t.clock.now().getTime() - ms);

async function step() {
  await q(`UPDATE workstations SET connected=true, last_seen_at=$2 WHERE id=$1`, [
    w.workstationId,
    w.t.clock.now(),
  ]);
  await ctx().services.dispatcher.runPass();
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

async function devopsRequest(summary: string): Promise<string> {
  await ok(
    w.t.req('POST', '/api/devops/requests', {
      cookie: w.owner.cookie,
      body: { workstationId: w.workstationId, summary },
    }),
    201,
  );
  return (await q(`SELECT id FROM devops_requests ORDER BY created_at DESC LIMIT 1`))[0]!.id as string;
}

/** A blocking question about a new card, routed to `routedTo`. */
async function question(
  routedTo: 'agent' | 'manager' = 'agent',
): Promise<{ itemId: string; cardId: string }> {
  const sam = await w.hire(`Sam ${randomUUID().slice(0, 4)}`, 'builder', 'senior');
  const card = await w.card({ title: `Card ${randomUUID().slice(0, 4)}` });
  const itemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(itemId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId: itemId,
          projectId: w.projectId,
          cardId: card.id,
          askedBy: { kind: 'system' },
          question: 'Should the retry delay be 5 or 10 seconds?',
          options: [],
          blocking: true,
          routedTo,
          ...(routedTo === 'agent' ? { routedAgentId: sam.id } : {}),
          pinned: false,
          affectedCardIds: [card.id],
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' },
    },
  ]);
  return { itemId, cardId: card.id };
}

const sinceOf = async (table: 'devops_requests' | 'desk_items', id: string) => {
  const row = (await q(`SELECT wait_reason, wait_since FROM ${table} WHERE id=$1`, [id]))[0]!;
  expect(row.wait_reason).toBe('shift_limit');
  return new Date(row.wait_since).toISOString();
};

const listed = async (id: string) => {
  const body = await ok<any>(w.t.req('GET', '/api/devops/requests', { cookie: w.owner.cookie }));
  return body.requests.find((x: any) => x.id === id);
};
const fetched = async (id: string) =>
  (await ok<any>(w.t.req('GET', `/api/devops/requests/${id}`, { cookie: w.owner.cookie }))).request;
const blockersOf = async (cardId: string) =>
  (await ok<any>(w.t.req('GET', `/api/cards/${cardId}`, { cookie: w.owner.cookie }))).blockers as any[];

/** A running card shift of a new agent that claims `cardId` (what `question.status` reads). */
async function claimingShift(cardId: string): Promise<Record<string, unknown>> {
  const bea = await w.hire(`Bea ${randomUUID().slice(0, 4)}`, 'builder', 'junior');
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, stage, status, runtime, model, overflow, started_at, card_id)
     VALUES ($1,$2,$3,$4,'card','build','running','mock','mock',false,$5,$6)`,
    [id, w.owner.id, bea.id, w.workstationId, ago(MIN), cardId],
  );
  await q(`UPDATE cards SET claim_shift_id=$2 WHERE id=$1`, [cardId, id]);
  return (await q(`SELECT * FROM shifts WHERE id=$1`, [id]))[0]!;
}

describe('the DevOps request DTO', () => {
  it('carries the wait of the queued request next to start, and only while it waits', async () => {
    const busy = await fill(1, 1);
    const first = await devopsRequest('Install the toolchain');
    const second = await devopsRequest('Open port 8080');
    await step();
    const since = await sinceOf('devops_requests', first);
    const wait = { reason: 'shift_limit', since };

    const a = await listed(first);
    expect(a).toMatchObject({ id: first, status: 'queued', summary: 'Install the toolchain', wait });
    expect(await fetched(first)).toEqual(a);

    // The second one waits behind the first, not for a free shift: no key.
    const b = await listed(second);
    expect(b.status).toBe('queued');
    expect(b).not.toHaveProperty('wait');
    expect(await fetched(second)).not.toHaveProperty('wait');

    // The shift is free: the request starts and the wait is gone.
    await endShift(busy[0]!);
    await step();
    const started = await listed(first);
    expect(started.status).toBe('running');
    expect(started).not.toHaveProperty('wait');
    expect(await fetched(first)).not.toHaveProperty('wait');
  });

  it('never carries a stored wait once the request is no longer queued', async () => {
    await fill(1, 1);
    const id = await devopsRequest('Install the toolchain');
    await step();
    await sinceOf('devops_requests', id);
    // Only the queued status shows it, even if a stale reason were left behind.
    await q(`UPDATE devops_requests SET status='running' WHERE id=$1`, [id]);
    expect(await fetched(id)).not.toHaveProperty('wait');
  });
});

describe("the card page's blockers", () => {
  it('a question routed to an agent waiting for a free shift carries the wait; it goes when the shift starts', async () => {
    const busy = await fill(1, 1);
    const { itemId, cardId } = await question();
    await step();
    const since = await sinceOf('desk_items', itemId);
    const [b] = await blockersOf(cardId);
    expect(b).toEqual({ deskItemId: itemId, title: b.title, wait: { reason: 'shift_limit', since } });

    await endShift(busy[0]!);
    await step();
    expect((await q(`SELECT wait_reason FROM desk_items WHERE id=$1`, [itemId]))[0]!.wait_reason).toBeNull();
    const [after] = await blockersOf(cardId);
    expect(after).toEqual({ deskItemId: itemId, title: b.title });
  });

  it('a question without a wait, or routed to the manager, has no key', async () => {
    const plain = await question();
    expect(await blockersOf(plain.cardId)).toEqual([{ deskItemId: plain.itemId, title: expect.any(String) }]);

    const desk = await question('manager');
    // Even a stale reason on a manager-routed item is not shown.
    await q(`UPDATE desk_items SET wait_reason='shift_limit', wait_since=now() WHERE id=$1`, [desk.itemId]);
    expect(await blockersOf(desk.cardId)).toEqual([{ deskItemId: desk.itemId, title: expect.any(String) }]);
  });
});

describe('question.status', () => {
  const since = '2026-12-26T09:30:00.000Z';

  it('an open desk question routed to an agent: wait only when one is stored', async () => {
    const { itemId, cardId } = await question();
    const shift = await claimingShift(cardId);
    await q(`UPDATE desk_items SET shift_id=$2 WHERE id=$1`, [itemId, shift.id]);

    const before = await questionStatus(ctx(), shift);
    expect(before).toMatchObject({ state: 'open', routedTo: 'agent' });
    expect(before).not.toHaveProperty('wait');

    await q(`UPDATE desk_items SET wait_reason='shift_limit', wait_since=$2 WHERE id=$1`, [itemId, since]);
    const waiting = await questionStatus(ctx(), shift);
    // Existing fields unchanged, one key added.
    expect(waiting).toEqual({
      ...before,
      remainingMs: expect.any(Number),
      wait: { reason: 'shift_limit', since },
    });

    // Answered: no wait, even with a stale reason.
    await q(`UPDATE desk_items SET status='answered', answer='5 seconds' WHERE id=$1`, [itemId]);
    const answered = await questionStatus(ctx(), shift);
    expect(answered).toMatchObject({ state: 'answered', answer: '5 seconds' });
    expect(answered).not.toHaveProperty('wait');
  });

  it('unattended and parked never carry a wait', async () => {
    const { itemId, cardId } = await question('manager');
    const shift = await claimingShift(cardId);
    await q(`UPDATE desk_items SET shift_id=$2, wait_reason='shift_limit', wait_since=$3 WHERE id=$1`, [
      itemId,
      shift.id,
      since,
    ]);
    const unattended = await questionStatus(ctx(), shift);
    expect(unattended.state).toBe('unattended');
    expect(unattended).not.toHaveProperty('wait');

    await q(`UPDATE desk_items SET routed_to='agent' WHERE id=$1`, [itemId]);
    await q(`UPDATE cards SET claim_shift_id=NULL WHERE id=$1`, [cardId]);
    const parked = await questionStatus(ctx(), shift);
    expect(parked.state).toBe('parked');
    expect(parked).not.toHaveProperty('wait');
  });

  it('the DevOps request the shift filed: wait only while it is queued with a stored wait', async () => {
    const card = await w.card({ title: 'Needs DevOps' });
    const shift = await claimingShift(card.id);
    const id = await devopsRequest('Install the toolchain');
    await q(
      `UPDATE devops_requests SET card_id=$2, requested_by_id=$3, created_at=$4, status='queued' WHERE id=$1`,
      [id, card.id, shift.agent_id, w.t.clock.now()],
    );

    const before = await questionStatus(ctx(), shift);
    expect(before.state).toBe('open');
    expect(before).not.toHaveProperty('wait');

    await q(`UPDATE devops_requests SET wait_reason='shift_limit', wait_since=$2 WHERE id=$1`, [id, since]);
    expect(await questionStatus(ctx(), shift)).toEqual({
      ...before,
      remainingMs: expect.any(Number),
      wait: { reason: 'shift_limit', since },
    });

    await q(`UPDATE devops_requests SET status='running' WHERE id=$1`, [id]);
    expect(await questionStatus(ctx(), shift)).toEqual({ ...before, remainingMs: expect.any(Number) });

    await q(`UPDATE devops_requests SET status='done', result_summary='installed' WHERE id=$1`, [id]);
    const done = await questionStatus(ctx(), shift);
    expect(done.state).toBe('answered');
    expect(done).not.toHaveProperty('wait');
  });
});
