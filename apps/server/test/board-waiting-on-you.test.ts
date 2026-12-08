import { randomUUID } from 'node:crypto';
import { BoardResponseSchema, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { badgeCountFor } from '../src/push/sender.ts';
import { waitingOnYouByCard } from '../src/queries/desk.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { addMember, type Member } from './helpers/members.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** The board marks every card held by an open Desk item that waits on the viewer, from the one Desk classification. */
let w: World;
let orgId: string;
let other: Member;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
  other = await addMember(w, 'second');
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q('TRUNCATE desk_items, ledger_entries CASCADE');
  await q('DELETE FROM desk_snoozes');
});

const scope = () => ({ orgId, projectId: w.projectId, audience: 'project' as const });
const system = { kind: 'system', id: null } as const;

async function raise(over: Record<string, unknown> = {}): Promise<string> {
  const deskItemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId,
          question: 'Which database should the tests use?',
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
          ...over,
        },
      },
      actor: system,
      scope: scope(),
    },
  ]);
  return deskItemId;
}

async function createItem(over: Record<string, unknown>): Promise<string> {
  const deskItemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          title: 'Something happened',
          body: '',
          options: [],
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
          ...over,
        },
      },
      actor: system,
      scope: scope(),
    },
  ]);
  return deskItemId;
}

const finalize = (cardId: string, toStage = 'done') =>
  seed(w, [
    {
      streamId: streamId.card(cardId),
      event: {
        type: 'CardFinalized',
        payload: { cardId, action: 'merge', resultRef: { mergeCommit: 'abc1234' }, toStage },
      },
      actor: system,
      scope: scope(),
    },
  ]);

const board = async (cookie = w.owner.cookie) => {
  const b = await ok<any>(w.t.req('GET', `/api/board?projectId=${w.projectId}`, { cookie }));
  expect(BoardResponseSchema.safeParse(b).success).toBe(true);
  return b.columns.flatMap((c: any) => c.cards) as any[];
};
const tileOf = async (cardId: string, cookie = w.owner.cookie) =>
  (await board(cookie)).find((c) => c.id === cardId);
const marks = async (cardId: string, userId = w.owner.id) =>
  (await waitingOnYouByCard(w.t.app.ctx.pool, userId, [cardId], new Date())).get(cardId) ?? [];

/** A card whose merge waits for the owner's approval (the state finalize leaves it in). */
async function awaitingMerge() {
  const card = await w.card();
  await q(`UPDATE cards SET status='waiting', finalize_state='awaiting_approval' WHERE id=$1`, [card.id]);
  const id = await createItem({
    kind: 'approval',
    subkind: 'large_merge',
    cardId: card.id,
    affectedCardIds: [card.id],
    title: `Merge ${card.ref}?`,
  });
  return { card, id };
}

describe('board: Waiting on you', () => {
  it('marks only the cards held by a waiting item, with the action of each item', async () => {
    const a = await w.card();
    const b = await w.card();
    const c = await w.card();
    const qa = await raise({ blocking: true, cardId: a.id, affectedCardIds: [a.id] });
    await createItem({ kind: 'alert', cardId: b.id, affectedCardIds: [b.id] });
    await raise({ cardId: b.id, affectedCardIds: [b.id] }); // not blocking: FYI
    const { card: d, id: merge } = await awaitingMerge();
    const qd = await raise({ blocking: true, cardId: d.id, affectedCardIds: [d.id] });

    expect((await tileOf(a.id)).waitingOnYou).toEqual([
      { deskItemId: qa, action: 'answer_question', label: 'answer question' },
    ]);
    expect((await tileOf(b.id)).waitingOnYou).toEqual([]);
    expect((await tileOf(c.id)).waitingOnYou).toEqual([]);
    const dList = (await tileOf(d.id)).waitingOnYou;
    expect(dList).toHaveLength(2);
    expect(dList).toEqual(
      expect.arrayContaining([
        { deskItemId: qd, action: 'answer_question', label: 'answer question' },
        { deskItemId: merge, action: 'merge', label: 'merge' },
      ]),
    );
    // Desk order: the blocking question before the merge approval.
    expect(dList[0].deskItemId).toBe(qd);
  });

  it('merging the card removes its marker; the item stays open for your information', async () => {
    const a = await w.card();
    const id = await raise({ blocking: true, cardId: a.id, affectedCardIds: [a.id] });
    expect(await marks(a.id)).toHaveLength(1);
    await finalize(a.id);
    expect(await marks(a.id)).toEqual([]);
    expect((await tileOf(a.id))?.waitingOnYou ?? []).toEqual([]);
    const item = (await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }))).items.find(
      (i: any) => i.id === id,
    );
    expect(item).toMatchObject({ status: 'open', attention: 'fyi' });
    expect(item.releasedNote).toContain(`${a.ref} merged`);
  });

  it('a blocking question on a merged card parked in qa_steps keeps its marker', async () => {
    const a = await w.card();
    await finalize(a.id, 'qa_steps');
    const id = await raise({ blocking: true, cardId: a.id, affectedCardIds: [a.id] });
    const expected = [{ deskItemId: id, action: 'answer_question', label: 'answer question' }];
    expect(await marks(a.id)).toEqual(expected);
    expect((await tileOf(a.id)).waitingOnYou).toEqual(expected);
  });

  it('a question on two cards marks only the card that has not moved on', async () => {
    const a = await w.card();
    const b = await w.card();
    const id = await raise({ blocking: true, cardId: a.id, affectedCardIds: [a.id, b.id] });
    expect(await marks(a.id)).toHaveLength(1);
    expect(await marks(b.id)).toHaveLength(1);
    await finalize(a.id);
    expect(await marks(a.id)).toEqual([]);
    expect(await marks(b.id)).toEqual([
      { deskItemId: id, action: 'answer_question', label: 'answer question' },
    ]);
  });

  it('manual QA of a merged card keeps its marker, as the badge counts it', async () => {
    const card = await w.card();
    await q(
      `UPDATE cards SET stage='manual_qa', status='waiting', finalize_result='{"mergeCommit":"abc"}'::jsonb WHERE id=$1`,
      [card.id],
    );
    const id = await createItem({
      kind: 'approval',
      subkind: 'manual_qa',
      cardId: card.id,
      affectedCardIds: [card.id],
      title: `Test ${card.ref}`,
    });
    expect(await marks(card.id)).toEqual([{ deskItemId: id, action: 'other', label: 'test' }]);
    expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(1);
  });

  it('answering one item leaves the other; snoozing hides it only for the person who snoozed', async () => {
    const { card: d, id: merge } = await awaitingMerge();
    const qd = await raise({ blocking: true, cardId: d.id, affectedCardIds: [d.id] });
    await ok(
      w.t.req('POST', `/api/desk/${qd}/answer`, {
        cookie: w.owner.cookie,
        body: { answer: 'Use the local one.' },
      }),
    );
    expect((await tileOf(d.id)).waitingOnYou).toEqual([
      { deskItemId: merge, action: 'merge', label: 'merge' },
    ]);
    await ok(w.t.req('POST', `/api/desk/${merge}/snooze`, { cookie: w.owner.cookie, body: { days: 3 } }));
    expect((await tileOf(d.id)).waitingOnYou).toEqual([]);
    expect(await marks(d.id, other.id)).toEqual([{ deskItemId: merge, action: 'merge', label: 'merge' }]);
  });

  it('the distinct items behind the markers equal the badge count', async () => {
    const a = await w.card();
    const b = await w.card();
    await raise({ blocking: true, cardId: a.id, affectedCardIds: [a.id, b.id] });
    await raise({ blocking: true, cardId: b.id, affectedCardIds: [b.id] });
    await awaitingMerge();
    await createItem({ kind: 'alert', cardId: a.id, affectedCardIds: [a.id] });
    const snoozed = await raise({ blocking: true, cardId: a.id, affectedCardIds: [a.id] });
    await ok(w.t.req('POST', `/api/desk/${snoozed}/snooze`, { cookie: w.owner.cookie, body: { days: 3 } }));
    const ids = new Set((await board()).flatMap((c) => (c.waitingOnYou ?? []).map((x: any) => x.deskItemId)));
    expect(ids.size).toBe(3);
    expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(ids.size);
  });
});
