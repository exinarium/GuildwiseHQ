import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyBacklogLinksIn } from '../src/commands/backlog.ts';
import { cancelCardIn } from '../src/commands/cards.ts';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { rowToEvent } from '../src/eventstore/pg-event-store.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, until, type World } from './helpers/world.ts';

/** Backlog items linked to intake cards: drop when the card(s) finish, stay open on cancel (GWP-130). */
let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  await hangUp();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const call = async (method: string, url: string, body?: unknown, status = 200) => {
  const res = await w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
let baseSeq = '0';
const eventsOfType = async (type: string) =>
  (await q('SELECT payload, actor_kind FROM events WHERE type=$1 AND seq > $2 ORDER BY seq', [
    type,
    baseSeq,
  ])) as any[];
const item = async (id: string) => (await q('SELECT * FROM backlog_items WHERE id=$1', [id]))[0]!;
const links = async (cardId: string) =>
  (await q('SELECT item_id FROM backlog_item_cards WHERE card_id=$1 ORDER BY item_id', [cardId])).map(
    (x) => x.item_id,
  );
const cardOf = async (ref: string) => (await q('SELECT * FROM cards WHERE ref=$1', [ref]))[0]!;

async function hangUp() {
  if (!r) return;
  r.close();
  await until(async () => !ctx().services.runners.isOnline(w.workstationId), 3000, 'runner offline');
  await until(
    async () => !(await q('SELECT connected FROM workstations WHERE id=$1', [w.workstationId]))[0]?.connected,
    3000,
    'disconnect recorded',
  );
}

async function setup() {
  await hangUp();
  await freshState();
  await q('TRUNCATE intakes, intake_cards, backlog_items, backlog_item_cards CASCADE');
  baseSeq = String((await q('SELECT COALESCE(max(seq),0) AS s FROM events'))[0]!.s);
  r = await w.connectRunner();
  await w.hire('Ben', 'ba', 'senior');
}

const add = (title: string, projectId = w.projectId) =>
  call('POST', `/api/projects/${projectId}/backlog`, { title }, 201).then((b) => b.item.id as string);

async function openIntake() {
  const from = r.received.length;
  const { intake } = await call('POST', '/api/intakes', { note: 'ABC-123' }, 201);
  const start = (await r.waitFor('chat.start', (f) => f.threadId === intake.threadId, 15_000, from)) as any;
  await rpc(start.chatId, 'intake.map', { project: 'TOY' });
  return start;
}

async function rpc(chatId: string, method: string, params: Record<string, unknown> = {}) {
  const rpcId = randomUUID();
  const from = r.received.length;
  r.send('rpc.request', { rpcId, shiftId: chatId, method, params });
  return (await r.waitFor('rpc.response', (f) => f.rpcId === rpcId, 15_000, from)) as {
    ok: boolean;
    result?: any;
    error?: string;
  };
}

const draft = (over: Record<string, unknown> = {}) => ({
  title: 'Add the login page',
  cardType: 'feature',
  repo: 'toy',
  fields: { context: 'Users cannot sign in.' },
  ...over,
});

/** Card events as the finish paths append them, on the card stream. */
async function appendCard(card: any, event: any) {
  await withAppendTx(ctx().pool, (tx) =>
    ctx().store.append(
      [
        {
          streamId: streamId.card(card.id),
          event,
          actor: SYSTEM_ACTOR,
          scope: projectScope(card.org_id, card.project_id),
        },
      ],
      { tx },
    ),
  );
}
const finalize = (card: any) =>
  appendCard(card, {
    type: 'CardFinalized',
    payload: { cardId: card.id, action: 'merge', resultRef: {}, toStage: 'done' },
  });
const cancel = (card: any) => call('POST', `/api/cards/${card.id}/cancel`, { reason: 'not needed' });

async function linkedCard(itemIds: string[]) {
  const start = await openIntake();
  const made = await rpc(start.chatId, 'card.create', draft({ backlogItemIds: itemIds }));
  expect(made.ok, made.error).toBe(true);
  return { start, made, card: await cardOf(made.result.ref) };
}

describe('linking through intake', () => {
  it('card.create links the items; the item and the card show the link', async () => {
    await setup();
    const a = await add('Dark mode');
    const b = await add('Light mode');
    const { made, card } = await linkedCard([a, b, a]);
    expect(made.result.backlogItemIds).toEqual([a, b]);
    expect(await links(card.id)).toEqual([a, b].sort());
    const got = await call('GET', `/api/backlog/${a}`);
    expect(got.item.linkedCards).toEqual([
      { cardId: card.id, ref: card.ref, title: card.title, status: card.status },
    ]);
    const listed = await call('GET', `/api/projects/${w.projectId}/backlog`);
    expect(listed.items.find((i: any) => i.id === b).linkedCards.map((c: any) => c.ref)).toEqual([card.ref]);
    const detail = await call('GET', `/api/cards/${card.id}`);
    expect(detail.card.backlogItems.map((i: any) => i.title).sort()).toEqual(['Dark mode', 'Light mode']);
    expect((await eventsOfType('BacklogItemLinked')).map((e) => e.payload.cardRef)).toEqual([
      card.ref,
      card.ref,
    ]);
  });

  it('card.update links idempotently and removes a link', async () => {
    await setup();
    const a = await add('A');
    const b = await add('B');
    const { start, card } = await linkedCard([a]);
    const before = (await eventsOfType('BacklogItemLinked')).length;
    const up = await rpc(start.chatId, 'card.update', { ref: card.ref, backlogItemIds: [a, b] });
    expect(up.ok, up.error).toBe(true);
    expect((await eventsOfType('BacklogItemLinked')).length).toBe(before + 1);
    expect(await links(card.id)).toEqual([a, b].sort());
    const rm = await rpc(start.chatId, 'card.update', { ref: card.ref, removeBacklogItemIds: [a] });
    expect(rm.ok, rm.error).toBe(true);
    expect(await links(card.id)).toEqual([b]);
    expect((await eventsOfType('BacklogItemUnlinked')).map((e) => e.payload.reason)).toEqual(['removed']);
    const both = await rpc(start.chatId, 'card.update', {
      ref: card.ref,
      backlogItemIds: [a],
      removeBacklogItemIds: [a],
    });
    expect(both.ok).toBe(false);
  });

  it('a closed, other-project, unknown or malformed id is refused with nothing written', async () => {
    await setup();
    const good = await add('Good');
    const dropped = await add('Dropped');
    await call('POST', `/api/backlog/${dropped}/drop`);
    const other = (await call('POST', '/api/projects', { key: 'OTB', name: 'Other backlog' }, 201)).project
      ?.id as string;
    const foreign = await add('Foreign', other);
    const start = await openIntake();
    const cards = async () => (await q('SELECT count(*)::int AS n FROM cards'))[0]!.n;
    const n = await cards();
    for (const bad of [
      [good, dropped],
      [good, foreign],
      [good, randomUUID()],
    ]) {
      const res = await rpc(start.chatId, 'card.create', draft({ backlogItemIds: bad }));
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/cannot link backlog items/);
      expect(res.error).not.toContain('Foreign');
    }
    const malformed = await rpc(start.chatId, 'card.create', draft({ backlogItemIds: ['nope'] }));
    expect(malformed.ok).toBe(false);
    expect(malformed.error).toMatch(/backlogItemIds/);
    expect(await cards()).toBe(n);
    expect(await q('SELECT 1 FROM backlog_item_cards')).toHaveLength(0);
    // on update: no partial link, no event
    const made = await rpc(start.chatId, 'card.create', draft());
    const linked = (await eventsOfType('BacklogItemLinked')).length;
    const res = await rpc(start.chatId, 'card.update', {
      ref: made.result.ref,
      backlogItemIds: [good, dropped],
    });
    expect(res.ok).toBe(false);
    expect((await eventsOfType('BacklogItemLinked')).length).toBe(linked);
    expect(await q('SELECT 1 FROM backlog_item_cards')).toHaveLength(0);
  });
});

describe('finish and cancel', () => {
  it('finishing the card drops its open items, by the system, naming the card; a hand drop before is fine', async () => {
    await setup();
    const a = await add('A');
    const b = await add('B');
    const c = await add('C');
    const { card } = await linkedCard([a, b, c]);
    await call('POST', `/api/backlog/${c}/drop`);
    await finalize(card);
    expect((await cardOf(card.ref)).status).toBe('done');
    for (const id of [a, b])
      expect(await item(id)).toMatchObject({ status: 'dropped', dropped_by_card_ref: card.ref });
    expect((await item(c)).dropped_by_card_ref).toBeNull();
    const drops = (await eventsOfType('BacklogItemDropped')).filter((e) => e.payload.cardRef);
    expect(drops.map((e) => [e.payload.cardId, e.actor_kind])).toEqual([
      [card.id, 'system'],
      [card.id, 'system'],
    ]);
    // the item still shows the card that closed it
    const got = await call('GET', `/api/backlog/${a}`);
    expect(got.item).toMatchObject({ droppedByCardRef: card.ref, linkedCards: [{ ref: card.ref }] });
    const note = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [card.id]);
    expect(note.map((m) => m.body).join('\n')).toContain('Dropped the backlog items this card closes');
    // another event on the done card changes nothing
    await finalize(card);
    expect((await eventsOfType('BacklogItemDropped')).filter((e) => e.payload.cardRef)).toHaveLength(2);
  });

  it('the manual QA path (QaPassed) drops the items when QA ends, not at the merge', async () => {
    await setup();
    const a = await add('A');
    const { card } = await linkedCard([a]);
    await appendCard(card, {
      type: 'CardFinalized',
      payload: { cardId: card.id, action: 'merge', resultRef: {}, toStage: 'manual_qa' },
    });
    expect((await item(a)).status).toBe('open');
    await appendCard(card, { type: 'QaPassed', payload: { cardId: card.id, by: w.owner.id } });
    expect((await cardOf(card.ref)).status).toBe('done');
    expect(await item(a)).toMatchObject({ status: 'dropped', dropped_by_card_ref: card.ref });
  });

  it('cancelling the card unlinks the items and leaves them open', async () => {
    await setup();
    const a = await add('A');
    const { card } = await linkedCard([a]);
    await cancel(card);
    expect((await item(a)).status).toBe('open');
    expect(await links(card.id)).toEqual([]);
    expect((await eventsOfType('BacklogItemUnlinked')).map((e) => e.payload.reason)).toEqual([
      'card_cancelled',
    ]);
  });
});

describe('several cards on one item (split)', () => {
  async function twoChildren(itemIds: string[]) {
    const { card } = await linkedCard(itemIds);
    const start = await openIntake();
    const k1 = await cardOf((await rpc(start.chatId, 'card.create', draft({ title: 'Child 1' }))).result.ref);
    const k2 = await cardOf((await rpc(start.chatId, 'card.create', draft({ title: 'Child 2' }))).result.ref);
    // what a split does: the parent's links on each child, then the parent cancelled as split
    await withAppendTx(ctx().pool, async (tx) => {
      await copyBacklogLinksIn(ctx(), tx, card, k1, SYSTEM_ACTOR);
      await copyBacklogLinksIn(ctx(), tx, card, k2, SYSTEM_ACTOR);
      await cancelCardIn(ctx(), tx, { id: w.owner.id, displayName: 'Owner' }, card, 'split', {
        cause: 'split',
        childCardIds: [k1.id, k2.id],
        actor: SYSTEM_ACTOR,
      });
    });
    return { parent: card, k1, k2 };
  }

  it('each child has the links; the items drop when the last child finishes', async () => {
    await setup();
    const a = await add('A');
    const b = await add('B');
    const { parent, k1, k2 } = await twoChildren([a, b]);
    expect(await links(k1.id)).toEqual([a, b].sort());
    expect(await links(k2.id)).toEqual([a, b].sort());
    expect(await links(parent.id)).toEqual([]);
    expect((await eventsOfType('BacklogItemUnlinked')).map((e) => e.payload.reason)).toEqual([
      'card_split',
      'card_split',
    ]);
    await finalize(k1);
    expect((await item(a)).status).toBe('open');
    await finalize(k2);
    for (const id of [a, b])
      expect(await item(id)).toMatchObject({ status: 'dropped', dropped_by_card_ref: k2.ref });
  });

  it('a cancelled child does not count: cancel child 2, finish child 1 drops', async () => {
    await setup();
    const a = await add('A');
    const { k1, k2 } = await twoChildren([a]);
    await cancel(k2);
    expect((await item(a)).status).toBe('open');
    await finalize(k1);
    expect(await item(a)).toMatchObject({ status: 'dropped', dropped_by_card_ref: k1.ref });
  });

  it('finish child 1, then cancel child 2: the item drops at the cancel, named after child 1', async () => {
    await setup();
    const a = await add('A');
    const { k1, k2 } = await twoChildren([a]);
    await finalize(k1);
    expect((await item(a)).status).toBe('open');
    await cancel(k2);
    expect(await item(a)).toMatchObject({ status: 'dropped', dropped_by_card_ref: k1.ref });
  });

  it('cancelling every child leaves the item open', async () => {
    await setup();
    const a = await add('A');
    const { k1, k2 } = await twoChildren([a]);
    await cancel(k1);
    await cancel(k2);
    expect((await item(a)).status).toBe('open');
    expect(await q('SELECT 1 FROM backlog_item_cards WHERE item_id=$1', [a])).toHaveLength(0);
  });
});

describe('rebuild', () => {
  it('links and the dropping card survive a projection rebuild', async () => {
    await setup();
    const a = await add('A');
    const b = await add('B');
    const { card } = await linkedCard([a, b]);
    await finalize(card);
    // replay the backlog events onto empty tables, as a rebuild does (reactors do not run on a replay)
    await withAppendTx(ctx().pool, async (tx) => {
      await tx.query('TRUNCATE backlog_items, backlog_item_cards');
      const evs = await tx.query(
        `SELECT seq, id, stream_id, stream_version, type, payload, actor_kind, actor_id, org_id, project_id, audience,
                user_id, correlation_id, causation_id, created_at FROM events WHERE stream_id LIKE 'backlog-%' ORDER BY seq`,
      );
      for (const e of evs.rows) await ctx().store.project(tx, rowToEvent(e));
    });
    expect(await item(a)).toMatchObject({ status: 'dropped', dropped_by_card_ref: card.ref });
    expect(await links(card.id)).toEqual([a, b].sort());
  });
});
