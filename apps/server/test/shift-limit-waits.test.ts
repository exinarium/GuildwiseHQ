import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cardFactsRpc } from '../src/commands/card-facts.ts';
import { devopsQueuePosition, devopsQueueSentence, devopsQueueText } from '../src/dispatcher/devops.ts';
import { freeShiftWaitText, waitedText } from '../src/dispatcher/shift-wait.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * A DevOps request or a question routed to an agent that is next to start, on a workstation at its shift limit, stores
 * why it waits (`wait_reason`/`wait_since`, through events) and says so; every other wait keeps today's text.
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
const runPass = () => ctx().services.dispatcher.runPass();
const ago = (ms: number) => new Date(w.t.clock.now().getTime() - ms);

async function step() {
  await q(`UPDATE workstations SET connected=true, last_seen_at=$2 WHERE id=$1`, [
    w.workstationId,
    w.t.clock.now(),
  ]);
  await runPass();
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

async function devopsRequest(summary = 'Install the toolchain'): Promise<string> {
  await ok(
    w.t.req('POST', '/api/devops/requests', {
      cookie: w.owner.cookie,
      body: { workstationId: w.workstationId, summary },
    }),
    201,
  );
  const req = (await q(`SELECT id FROM devops_requests ORDER BY created_at DESC LIMIT 1`))[0]!;
  return req.id as string;
}

/** A blocking question about a new card, routed to a new agent on the workstation. */
async function question(): Promise<{ itemId: string; cardId: string }> {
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
          routedTo: 'agent',
          routedAgentId: sam.id,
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

const waitOf = async (table: 'devops_requests' | 'desk_items', id: string) => {
  const row = (await q(`SELECT wait_reason, wait_since FROM ${table} WHERE id=$1`, [id]))[0]!;
  return {
    reason: (row.wait_reason as string | null) ?? null,
    since: row.wait_since ? new Date(row.wait_since).toISOString() : null,
  };
};

const countEvents = async (type: string) =>
  (await q(`SELECT count(*)::int AS n FROM events WHERE type=$1`, [type]))[0]!.n as number;

const queueText = async (id: string) =>
  devopsQueueText(
    await devopsQueuePosition(ctx().pool, id, { now: w.t.clock.now(), runners: ctx().services.runners }),
  );

const wsName = async () =>
  (await q(`SELECT name FROM workstations WHERE id=$1`, [w.workstationId]))[0]!.name as string;

const facts = async (cardId: string) => {
  const [okay, body] = await cardFactsRpc(ctx(), { card_id: cardId, workstation_id: null }, {});
  expect(okay).toBe(true);
  return body as any;
};

const boardCard = async (cardId: string) => {
  const board = await ok<any>(
    w.t.req('GET', `/api/board?projectId=${w.projectId}`, { cookie: w.owner.cookie }),
  );
  for (const col of board.columns) {
    const found = col.cards.find((c: any) => c.id === cardId);
    if (found) return found;
  }
  throw new Error('card not on the board');
};

describe('wording', () => {
  it('waitedText', () => {
    expect(waitedText(0)).toBe('less than a minute');
    expect(waitedText(59_000)).toBe('less than a minute');
    expect(waitedText(MIN)).toBe('1 minute');
    expect(waitedText(59 * MIN)).toBe('59 minutes');
    expect(waitedText(60 * MIN)).toBe('1 hour');
    expect(waitedText(125 * MIN)).toBe('2 hours 5 minutes');
  });

  it('freeShiftWaitText', () => {
    expect(
      freeShiftWaitText({
        workstation: 'devbox',
        since: new Date('2026-12-25T14:05:00Z'),
        now: new Date('2026-12-25T14:17:30Z'),
      }),
    ).toBe(
      'waits for a free shift on workstation "devbox", which is at its shift limit (waiting 12 minutes, since 14:05 UTC)',
    );
  });
});

describe('a DevOps request on a full workstation', () => {
  it('AC1, AC2, AC6: stores the wait once, shows it, keeps it over passes and a rebuild, clears it on start', async () => {
    const busy = await fill(1, 1);
    const id = await devopsRequest();
    await step();
    const first = await waitOf('devops_requests', id);
    expect(first.reason).toBe('shift_limit');
    expect(first.since).not.toBeNull();
    expect((await q(`SELECT status FROM devops_requests WHERE id=$1`, [id]))[0]!.status).toBe('queued');

    // More passes while it lasts: the same wait_since, one event.
    for (let i = 0; i < 3; i++) {
      w.t.clock.advance(4 * MIN);
      await step();
    }
    expect(await waitOf('devops_requests', id)).toEqual(first);
    expect(await countEvents('DevOpsRequestWaiting')).toBe(1);

    const since = new Date(first.since!);
    const tail = freeShiftWaitText({ workstation: await wsName(), since, now: w.t.clock.now() });
    expect(tail).toContain('(waiting 12 minutes, since');
    expect(await queueText(id)).toBe(`number 1 of 1 in the DevOps queue and ${tail}`);
    expect(
      await devopsQueueSentence(ctx().pool, id, { now: w.t.clock.now(), runners: ctx().services.runners }),
    ).toBe(` The DevOps request is number 1 of 1 in the DevOps queue and ${tail}.`);
    // Without the registry the text is today's.
    expect(devopsQueueText(await devopsQueuePosition(ctx().pool, id, { now: w.t.clock.now() }))).toBe(
      'number 1 of 1 in the DevOps queue',
    );

    // Card facts of a card parked on it.
    const card = await w.card({ title: 'Parked' });
    await q(`UPDATE cards SET status='waiting', parked_request_id=$2 WHERE id=$1`, [card.id, id]);
    expect((await facts(card.id)).environment.devopsRequest.queue).toBe(
      `number 1 of 1 in the DevOps queue and ${tail}`,
    );

    // AC6: the same after a projection rebuild.
    await rebuildProjections(ctx().pool, ctx().store, w.t.clock.now());
    expect(await waitOf('devops_requests', id)).toEqual(first);

    // AC2: the shift starts, the wait is gone.
    await endShift(busy[0]!);
    await step();
    expect((await q(`SELECT status FROM devops_requests WHERE id=$1`, [id]))[0]!.status).toBe('running');
    expect(await waitOf('devops_requests', id)).toEqual({ reason: null, since: null });
    expect(await queueText(id)).toBe('running now: the DevOps engineer is working on it');
  });

  it('AC2: cleared when the request is cancelled or fails before it starts', async () => {
    await fill(1, 1);
    const id = await devopsRequest();
    await step();
    expect((await waitOf('devops_requests', id)).reason).toBe('shift_limit');
    await ok(
      w.t.req('POST', `/api/devops/requests/${id}/cancel`, {
        cookie: w.owner.cookie,
        body: { source: 'desk' },
      }),
    );
    expect((await q(`SELECT status FROM devops_requests WHERE id=$1`, [id]))[0]!.status).toBe('cancelled');
    expect(await waitOf('devops_requests', id)).toEqual({ reason: null, since: null });

    const id2 = await devopsRequest('Open port 8080');
    await step();
    expect((await waitOf('devops_requests', id2)).reason).toBe('shift_limit');
    const org = (await q(`SELECT org_id FROM devops_requests WHERE id=$1`, [id2]))[0]!.org_id as string;
    await seed(w, [
      {
        streamId: streamId.thread(id2),
        event: {
          type: 'DevOpsRequestCompleted',
          payload: { requestId: id2, status: 'failed', summary: 'gave up' },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId: org, projectId: null, audience: 'org' },
      },
    ]);
    expect(await waitOf('devops_requests', id2)).toEqual({ reason: null, since: null });
  });

  it('a stale wait is cleared when the workstation is no longer full, or the request drops out of the pass', async () => {
    await fill(1, 1);
    const id = await devopsRequest();
    await step();
    expect((await waitOf('devops_requests', id)).reason).toBe('shift_limit');
    // The workstation goes offline: the request drops out of the queue read, the reconcile clears it.
    await q(`UPDATE workstations SET connected=false WHERE id=$1`, [w.workstationId]);
    await runPass();
    expect(await waitOf('devops_requests', id)).toEqual({ reason: null, since: null });
    expect(await queueText(id)).toBe('number 1 of 1 in the DevOps queue');
  });

  it("AC3: a request behind another one, or held on its workstation for a reason other than a full one, keeps today's text", async () => {
    await fill(1, 1);
    const first = await devopsRequest('First');
    const second = await devopsRequest('Second');
    await step();
    expect((await waitOf('devops_requests', first)).reason).toBe('shift_limit');
    // The second of the same engineer is not next to start.
    expect(await waitOf('devops_requests', second)).toEqual({ reason: null, since: null });
    expect(await queueText(second)).toBe('number 2 of 2 in the DevOps queue');

    // Waiting for an approval: today's text, no reason.
    await q(`UPDATE devops_requests SET status='needs_approval' WHERE id=$1`, [second]);
    expect(await queueText(second)).toBe('waiting for an approval before the DevOps engineer goes on');
  });

  it("AC3: held on the workstation keeps today's text", async () => {
    const id = await devopsRequest();
    await step();
    const shift = (await q(`SELECT shift_id FROM devops_requests WHERE id=$1`, [id]))[0]!.shift_id as string;
    expect(shift).toBeTruthy();
    await q(`UPDATE shifts SET local_hold_at=$2 WHERE id=$1`, [shift, w.t.clock.now()]);
    expect(await queueText(id)).toBe(
      'held on the workstation: it waits for a yes on that computer (Approvals on this computer) before the DevOps engineer starts',
    );
    expect(await waitOf('devops_requests', id)).toEqual({ reason: null, since: null });
  });

  it('a workstation that is not full stores nothing and starts the request as before', async () => {
    await fill(1, 2);
    const id = await devopsRequest();
    await step();
    expect((await q(`SELECT status FROM devops_requests WHERE id=$1`, [id]))[0]!.status).toBe('running');
    expect(await countEvents('DevOpsRequestWaiting')).toBe(0);
  });
});

describe('a question routed to an agent on a full workstation', () => {
  it('AC4, AC6: stores the wait once, shows it in card facts and on the board, survives a rebuild, clears on start', async () => {
    const busy = await fill(1, 1);
    const { itemId, cardId } = await question();
    await step();
    const first = await waitOf('desk_items', itemId);
    expect(first.reason).toBe('shift_limit');
    const updatedAt = (await q(`SELECT updated_at FROM desk_items WHERE id=$1`, [itemId]))[0]!.updated_at;

    for (let i = 0; i < 2; i++) {
      w.t.clock.advance(3 * MIN);
      await step();
    }
    expect(await waitOf('desk_items', itemId)).toEqual(first);
    expect(await countEvents('QuestionWaiting')).toBe(1);
    // The stall clock does not move.
    expect((await q(`SELECT updated_at FROM desk_items WHERE id=$1`, [itemId]))[0]!.updated_at).toEqual(
      updatedAt,
    );

    const blocker = (await facts(cardId)).blockers[0];
    expect(blocker.waiting).toBe(
      freeShiftWaitText({ workstation: await wsName(), since: new Date(first.since!), now: w.t.clock.now() }),
    );
    expect((await boardCard(cardId)).blockedReason.wait).toEqual({
      reason: 'shift_limit',
      since: first.since,
    });

    await rebuildProjections(ctx().pool, ctx().store, w.t.clock.now());
    expect(await waitOf('desk_items', itemId)).toEqual(first);

    await endShift(busy[0]!);
    await step();
    expect((await q(`SELECT 1 FROM shifts WHERE desk_item_id=$1 AND kind='question'`, [itemId])).length).toBe(
      1,
    );
    expect(await waitOf('desk_items', itemId)).toEqual({ reason: null, since: null });
    expect((await facts(cardId)).blockers[0].waiting).toBeUndefined();
    expect((await boardCard(cardId)).blockedReason.wait).toBeUndefined();
  });

  it('AC4: cleared when the question is answered', async () => {
    await fill(1, 1);
    const { itemId } = await question();
    await step();
    expect((await waitOf('desk_items', itemId)).reason).toBe('shift_limit');
    await ok(
      w.t.req('POST', `/api/desk/${itemId}/answer`, {
        cookie: w.owner.cookie,
        body: { answer: '5 seconds' },
      }),
    );
    expect((await q(`SELECT status FROM desk_items WHERE id=$1`, [itemId]))[0]!.status).toBe('answered');
    expect(await waitOf('desk_items', itemId)).toEqual({ reason: null, since: null });
  });

  it("AC5: a question that waits for another cause stores nothing and keeps today's blocker", async () => {
    // The agent is offline: not reachable.
    await fill(1, 1);
    const { itemId, cardId } = await question();
    await q(`UPDATE workstations SET connected=false WHERE id=$1`, [w.workstationId]);
    await runPass();
    expect(await waitOf('desk_items', itemId)).toEqual({ reason: null, since: null });
    const blocker = (await facts(cardId)).blockers[0];
    expect(blocker).toEqual({ kind: 'question', title: blocker.title, status: 'open' });
    expect((await boardCard(cardId)).blockedReason.wait).toBeUndefined();
  });

  it('AC5: an agent already in a question shift waits for that, not for a free shift', async () => {
    const sam = await w.hire('Sam busy', 'builder', 'senior');
    const other = await question();
    await q(`UPDATE desk_items SET routed_agent_id=$2 WHERE id=$1`, [other.itemId, sam.id]);
    await step();
    expect((await q(`SELECT 1 FROM shifts WHERE desk_item_id=$1`, [other.itemId])).length).toBe(1);
    const { itemId } = await question();
    await q(`UPDATE desk_items SET routed_agent_id=$2 WHERE id=$1`, [itemId, sam.id]);
    await fill(1, 1);
    await step();
    expect(await waitOf('desk_items', itemId)).toEqual({ reason: null, since: null });
  });
});
