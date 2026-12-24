import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../src/db/tx.ts';
import { releaseStaleHolds } from '../src/projections/desk-attention.ts';
import { badgeCountFor } from '../src/push/sender.ts';
import { releaseNote } from '../src/queries/desk-attention.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { twoStoredOptions } from './helpers/questions.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

let w: World;
let orgId: string;
beforeAll(async () => {
  w = await createWorld({
    env: {
      AOM_FIRST_RUN_HIRE_CAP: 'false',
      AOM_VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
      AOM_VAPID_PRIVATE_KEY: 'privateKeyForTests',
      AOM_VAPID_SUBJECT: 'mailto:ops@example.com',
      AOM_PUSH_OFFLINE_GRACE_SECONDS: '0',
    },
  });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q('TRUNCATE desk_items, ledger_entries CASCADE');
  await q('DELETE FROM desk_snoozes');
  await q(`UPDATE users SET timezone='Africa/Johannesburg' WHERE id=$1`, [w.owner.id]);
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
          question: 'The test database refuses connections. What should I do?',
          ...twoStoredOptions(),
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

const cancel = (cardId: string) =>
  seed(w, [
    {
      streamId: streamId.card(cardId),
      event: { type: 'CardCancelled', payload: { cardId, reason: 'not needed' } },
      actor: system,
      scope: scope(),
    },
  ]);

const desk = (qs = '') => ok<any>(w.t.req('GET', `/api/desk${qs}`, { cookie: w.owner.cookie }));
const item = async (id: string) => (await desk('?status=all')).items.find((i: any) => i.id === id);
const row = async (id: string) => (await q('SELECT * FROM desk_items WHERE id=$1', [id]))[0]!;

describe('Desk attention: classification', () => {
  it('blocking with a live card is waiting; non-blocking and alerts are FYI', async () => {
    const card = await w.card();
    const blocking = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    const plain = await raise({ cardId: card.id, affectedCardIds: [card.id] });
    const alert = await createItem({ kind: 'alert' });
    const list = await desk();
    const by = new Map(list.items.map((i: any) => [i.id, i]));
    expect((by.get(blocking) as any).attention).toBe('waiting');
    expect((by.get(blocking) as any).holds).toMatchObject({
      action: 'answer_question',
      label: 'answer question',
      subject: { kind: 'card', id: card.id, ref: card.ref },
    });
    expect((by.get(plain) as any).attention).toBe('fyi');
    expect((by.get(plain) as any).holds).toBeNull();
    expect((by.get(alert) as any).attention).toBe('fyi');
    // Waiting items come first; only they count as open.
    expect(list.items[0].id).toBe(blocking);
    expect(list.counts).toMatchObject({ open: 1, waiting: 1, fyi: 2 });
  });

  it('an item that holds two cards stays waiting until both moved on', async () => {
    const a = await w.card();
    const b = await w.card();
    const id = await raise({ blocking: true, cardId: a.id, affectedCardIds: [a.id, b.id] });
    await finalize(a.id);
    expect((await item(id)).attention).toBe('waiting');
    expect((await row(id)).released_at).toBeNull();
    await cancel(b.id);
    const after = await item(id);
    expect(after.status).toBe('open');
    expect(after.attention).toBe('fyi');
  });

  it('a decision item with no card (a deploy approval) is waiting while open', async () => {
    const id = await createItem({
      kind: 'approval',
      subkind: 'platform_deploy_approval',
      data: { deployId: 'd-1' },
    });
    const i = await item(id);
    expect(i.attention).toBe('waiting');
    expect(i.holds).toMatchObject({ action: 'approve_deploy', subject: { kind: 'deploy', id: 'd-1' } });
  });

  it('a CI-blocked item ("<Env> is blocked: CI fails in …") is waiting while open, not FYI', async () => {
    const id = await createItem({
      kind: 'alert',
      subkind: 'ci_blocked',
      title: 'CIG: UAT is blocked: CI fails in core on 3189bd8',
      pinned: true,
      data: { projectId: w.projectId, env: 'uat', runId: 'r-1', repos: [] },
    });
    const list = await desk();
    const i = list.items.find((x: any) => x.id === id);
    expect(i.attention).toBe('waiting');
    expect(i.holds).toMatchObject({ action: 'other', label: 'fix CI' });
    expect(i.markReadable).toBeUndefined();
    expect(list.counts).toMatchObject({ waiting: 1, fyi: 0 });
    // the backfill never releases it: it stays waiting until CI passes again and the item is closed
    await withTx(w.t.app.ctx.pool, (tx) => releaseStaleHolds(tx, { eventSeq: null, source: 'backfill' }));
    expect((await row(id)).released_at).toBeNull();
    expect((await item(id)).attention).toBe('waiting');
  });

  it('another approval stays open and waiting after the card it came from is done', async () => {
    const card = await w.card();
    const id = await createItem({ kind: 'approval', subkind: 'taste_rule', cardId: card.id });
    await finalize(card.id);
    const i = await item(id);
    expect(i.status).toBe('open');
    expect(i.attention).toBe('waiting');
    expect((await row(id)).released_at).toBeNull();
  });
});

describe('Desk attention: automatic release', () => {
  it('merging a card turns its blocking question into FYI with a note in org time, not closed', async () => {
    const card = await w.card();
    const id = await raise({
      blocking: true,
      subkind: 'environment_problem',
      cardId: card.id,
      affectedCardIds: [card.id],
    });
    expect((await item(id)).attention).toBe('waiting');
    await finalize(card.id);
    const i = await item(id);
    expect(i.status).toBe('open');
    expect(i.attention).toBe('fyi');
    expect(i.blocking).toBe(true);
    const r = await row(id);
    expect(r.released).toMatchObject({ reason: 'merged', cardRef: card.ref, source: 'event' });
    const expected = releaseNote(r.released, 'Africa/Johannesburg');
    expect(i.releasedNote).toBe(expected);
    expect(i.releasedNote).toMatch(new RegExp(`^${card.ref} merged at \\d{2}:\\d{2}, no longer needs you$`));
    expect(i.attentionTrail).toHaveLength(1);
    expect(i.attentionTrail[0]).toMatchObject({
      kind: 'released',
      note: `${card.ref} merged, no longer needs you`,
    });
  });

  it('cancelling a card releases a blocking escalation and records why its questions closed', async () => {
    const card = await w.card();
    const esc = await createItem({
      kind: 'escalation',
      blocking: true,
      cardId: card.id,
      affectedCardIds: [card.id],
    });
    const question = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    await cancel(card.id);
    const e = await item(esc);
    expect(e.status).toBe('open');
    expect(e.attention).toBe('fyi');
    expect(e.releasedNote).toMatch(new RegExp(`^${card.ref} cancelled at`));
    const qRow = await row(question);
    expect(qRow.status).toBe('superseded');
    expect(qRow.attention_trail).toEqual([
      expect.objectContaining({ kind: 'closed', note: `${card.ref} cancelled, no longer needs you` }),
    ]);
  });

  it('a merge approval decided elsewhere is closed by the system with the reason in the trail', async () => {
    const card = await w.card();
    const id = await createItem({
      kind: 'approval',
      subkind: 'large_merge',
      cardId: card.id,
      affectedCardIds: [card.id],
      title: `Merge ${card.ref}?`,
    });
    // Raised before its finalize event: left alone by the step on its own creation event.
    expect((await row(id)).status).toBe('open');
    await finalize(card.id);
    const r = await row(id);
    expect(r.status).toBe('answered');
    expect(r.answer).toBe(`Closed by the system: ${card.ref} merged; this is no longer needed.`);
    expect(r.attention_trail).toEqual([expect.objectContaining({ kind: 'closed', note: r.answer })]);
    expect(r.blocking).toBe(false);
  });

  it('a blocking question raised for a card that already moved on is FYI at once', async () => {
    const card = await w.card();
    await finalize(card.id);
    const id = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    const i = await item(id);
    expect(i.attention).toBe('fyi');
    expect(i.releasedNote).toContain(`${card.ref} merged`);
  });
});

describe('Desk attention: badge', () => {
  it('badgeCountFor equals the Desk open and waiting counts, with snoozed items left out', async () => {
    const a = await w.card();
    const b = await w.card();
    await raise({ blocking: true, cardId: a.id, affectedCardIds: [a.id] });
    const snoozed = await raise({ blocking: true, cardId: b.id, affectedCardIds: [b.id] });
    await raise({});
    await createItem({ kind: 'alert' });
    await ok(w.t.req('POST', `/api/desk/${snoozed}/snooze`, { cookie: w.owner.cookie, body: { days: 3 } }));
    const list = await desk();
    const badge = await badgeCountFor(w.t.app.ctx, w.owner.id);
    expect(list.counts.open).toBe(1);
    expect(list.counts.waiting).toBe(1);
    expect(badge).toBe(
      list.items.filter((i: any) => i.status === 'open' && i.attention === 'waiting').length,
    );
    expect(badge).toBe(1);
  });
});

describe('Desk attention: push', () => {
  it('a waiting question with the manager sends no push; once it is made blocking it sends one blocking push', async () => {
    send.mockReset();
    send.mockResolvedValue({ statusCode: 201 });
    await q('DELETE FROM push_subscriptions');
    await q('DELETE FROM push_deliveries');
    const r = await w.t.req('POST', '/api/push/subscriptions', {
      cookie: w.owner.cookie,
      body: { endpoint: `https://push.example.com/send/${randomUUID()}`, keys: { p256dh: 'k', auth: 'a' } },
    });
    expect(r.status).toBe(201);
    const flush = () => w.t.app.ctx.services.push?.flush();
    const card = await w.card();
    const id = await raise({ cardId: card.id, affectedCardIds: [card.id], routedTo: 'manager' });
    await flush();
    expect((await item(id)).attention).toBe('fyi');
    expect(send).not.toHaveBeenCalled();
    await seed(w, [
      {
        streamId: streamId.desk(id),
        event: { type: 'QuestionMadeBlocking', payload: { deskItemId: id, cardId: card.id } },
        actor: system,
        scope: scope(),
      },
    ]);
    await flush();
    expect((await item(id)).attention).toBe('waiting');
    const tags = send.mock.calls.map((c) => JSON.parse(c[1] as string).tag);
    expect(tags).toEqual([`desk_blocking:${id}`]);
  });
});

describe('Desk attention: merged card parked in QA on an open item', () => {
  const answer = (id: string) =>
    ok(
      w.t.req('POST', `/api/desk/${id}/answer`, {
        cookie: w.owner.cookie,
        body: { answer: 'Use the local one.' },
      }),
    );
  const release = () =>
    withTx(w.t.app.ctx.pool, (tx) => releaseStaleHolds(tx, { eventSeq: null, source: 'backfill' }));

  for (const stage of ['qa_steps', 'manual_qa']) {
    it(`a blocking question on a merged card in ${stage} stays waiting, is counted and survives the release`, async () => {
      const card = await w.card();
      await finalize(card.id, stage);
      const id = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
      expect((await item(id)).attention).toBe('waiting');
      expect((await desk()).counts).toMatchObject({ open: 1, waiting: 1 });
      expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(1);
      expect(await release()).toEqual({ released: [], closed: [] });
      expect((await row(id)).released_at).toBeNull();
      expect((await item(id)).attention).toBe('waiting');
    });
  }

  it('answering settles the card again; a second open question keeps it live', async () => {
    const card = await w.card();
    await finalize(card.id, 'qa_steps');
    const a = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    const b = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    await answer(a);
    expect((await item(b)).attention).toBe('waiting');
    await answer(b);
    expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(0);
    expect((await desk()).counts.waiting).toBe(0);
  });

  it('a dismissed question no longer holds the merged card', async () => {
    const card = await w.card();
    await finalize(card.id, 'qa_steps');
    const id = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [id]);
    expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(0);
  });

  it('regression: a question raised before the merge to qa_steps is released as merged', async () => {
    const card = await w.card();
    const id = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    await finalize(card.id, 'qa_steps');
    expect((await item(id)).attention).toBe('fyi');
    expect((await row(id)).released).toMatchObject({ reason: 'merged' });
  });

  it('a blocking question on a merged card in qa_steps sends the blocking push', async () => {
    send.mockReset();
    send.mockResolvedValue({ statusCode: 201 });
    await q('DELETE FROM push_subscriptions');
    await q('DELETE FROM push_deliveries');
    await w.t.req('POST', '/api/push/subscriptions', {
      cookie: w.owner.cookie,
      body: { endpoint: `https://push.example.com/send/${randomUUID()}`, keys: { p256dh: 'k', auth: 'a' } },
    });
    const card = await w.card();
    await finalize(card.id, 'qa_steps');
    const id = await raise({
      blocking: true,
      cardId: card.id,
      affectedCardIds: [card.id],
      routedTo: 'manager',
    });
    await w.t.app.ctx.services.push?.flush();
    const tags = send.mock.calls.map((c) => JSON.parse(c[1] as string).tag);
    expect(tags).toEqual([`desk_blocking:${id}`]);
  });
});

describe('Desk attention: backfill', () => {
  it('releases stale holds once; a second run changes nothing', async () => {
    const card = await w.card();
    const other = await w.card();
    const question = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    const merge = await createItem({
      kind: 'approval',
      subkind: 'large_merge',
      cardId: other.id,
      affectedCardIds: [other.id],
    });
    // Settled before the release existed: written past the projector.
    await q(`UPDATE cards SET status='done', finalized_at=$2 WHERE id = ANY($1::uuid[])`, [
      [card.id, other.id],
      new Date('2026-12-05T23:57:00Z'),
    ]);
    const first = await withTx(w.t.app.ctx.pool, (tx) =>
      releaseStaleHolds(tx, { eventSeq: null, source: 'backfill' }),
    );
    expect(first.released.map((r) => r.id)).toEqual([question]);
    expect(first.closed.map((r) => r.id)).toEqual([merge]);
    const r = await row(question);
    expect(r.released).toMatchObject({ reason: 'done', source: 'backfill', at: '2026-12-05T23:57:00.000Z' });
    expect(releaseNote(r.released, 'Africa/Johannesburg', new Date('2026-12-06T08:00:00Z'))).toBe(
      `${card.ref} done at 01:57, no longer needs you`,
    );
    const second = await withTx(w.t.app.ctx.pool, (tx) =>
      releaseStaleHolds(tx, { eventSeq: null, source: 'backfill' }),
    );
    expect(second).toEqual({ released: [], closed: [] });
    expect((await row(question)).attention_trail).toHaveLength(1);
  });
});

describe('releaseNote', () => {
  const rel = {
    at: '2026-12-05T23:57:00.000Z',
    reason: 'merged' as const,
    cardId: null,
    cardRef: 'GWP-45',
    eventSeq: null,
    source: 'event' as const,
  };
  it('uses the org time zone and names the day when it was not today', () => {
    expect(releaseNote(rel, 'Africa/Johannesburg', new Date('2026-12-06T10:00:00Z'))).toBe(
      'GWP-45 merged at 01:57, no longer needs you',
    );
    expect(releaseNote(rel, 'UTC', new Date('2026-12-06T10:00:00Z'))).toBe(
      'GWP-45 merged on 5 Dec at 23:57, no longer needs you',
    );
    expect(releaseNote(rel, 'Not/AZone', new Date('2026-12-05T23:58:00Z'))).toBe(
      'GWP-45 merged at 23:57, no longer needs you',
    );
  });
});
