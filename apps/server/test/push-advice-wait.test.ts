import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { wakesCeoForDeskItem } from '../src/ceo/wakes.ts';
import { releaseAdviceWaits } from '../src/push/notifier.ts';
import { appoint, blockingQuestion } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

/**
 * A decision push waits briefly for the CEO's advice (AOM_PUSH_ADVICE_WAIT_SECONDS), so one notification carries it:
 * released by her advice or when the wait runs out, never for an item that was closed in the meantime.
 */

let w: World;
let ceoAgentId: string;
const ctx = () => w.t.app.ctx;
const sent = () => send.mock.calls.map((c) => JSON.parse(c[1] as string));
const flush = () => ctx().services.push?.flush();
const waits = async (id: string) =>
  (await q('SELECT 1 FROM push_advice_wait WHERE desk_item_id=$1', [id])).length;

beforeAll(async () => {
  w = await createWorld({
    env: {
      AOM_FIRST_RUN_HIRE_CAP: 'false',
      AOM_VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
      AOM_VAPID_PRIVATE_KEY: 'privateKeyForTests',
      AOM_VAPID_SUBJECT: 'mailto:ops@example.com',
      AOM_PUSH_OFFLINE_GRACE_SECONDS: '0',
      AOM_PUSH_ADVICE_WAIT_SECONDS: '180',
    },
  });
  ceoAgentId = await appoint(w, 'Ada');
  await ok(
    w.t.req('POST', '/api/push/subscriptions', {
      cookie: w.owner.cookie,
      body: {
        endpoint: `https://push.example.com/send/${randomUUID()}`,
        keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
      },
    }),
    201,
  );
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
  (ctx().config.push as { adviceWaitSeconds: number }).adviceWaitSeconds = 180;
  await q('DELETE FROM push_advice_wait');
  await q('DELETE FROM push_deliveries');
});

/** The CEO's advice on an item, as her recommendation action records it. */
async function advise(deskItemId: string, option: string, reason: string) {
  await seed(w, [
    {
      streamId: streamId.ceo(w.owner.id),
      event: {
        type: 'CeoRecommendationMade',
        payload: {
          actionId: randomUUID(),
          orgId: w.owner.id,
          class: 'desk.answer_question',
          deskItemId,
          onExistingItem: true,
          option,
          reason,
          confidence: 0.9,
        },
      },
      actor: { kind: 'agent', id: ceoAgentId },
      scope: { orgId: w.owner.id, projectId: null, audience: 'org' },
    },
  ]);
  await flush();
}

async function question(title: string) {
  const { id, card } = await blockingQuestion(w, { title, options: ['Postgres', 'SQLite'] });
  await flush();
  return { id, card };
}

describe('the decision push waits for the CEO advice', () => {
  it('holds the push while the CEO is active, then sends one push with the advice when she advises', async () => {
    const { id } = await question('Which database should the report use?');
    expect(send).not.toHaveBeenCalled();
    expect(await waits(id)).toBe(1);

    await advise(id, 'o1', 'It is already in use on the server.');
    expect(send).toHaveBeenCalledTimes(1);
    const p = sent()[0];
    expect(p.body).toBe(
      'Which database should the report use? Ada advises Postgres: it is already in use on the server.',
    );
    expect(p.url).toBe(`/desk#desk-item-${id}`);
    expect(p.deskItemId).toBe(id);
    expect(await waits(id)).toBe(0);

    // the wait was released: the tick sends nothing more
    ctx().clock.advance(200_000);
    expect(await releaseAdviceWaits(ctx())).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends the push without advice once the wait runs out', async () => {
    const { id } = await question('Which queue should the importer use?');
    expect(send).not.toHaveBeenCalled();
    // not due yet
    expect(await releaseAdviceWaits(ctx())).toBe(0);
    expect(send).not.toHaveBeenCalled();

    ctx().clock.advance(181_000);
    expect(await releaseAdviceWaits(ctx())).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    const p = sent()[0];
    expect(p.body).toBe('Which queue should the importer use?');
    expect(p.body).not.toMatch(/advises/);
    expect(p.deskItemId).toBe(id);
  });

  it('sends nothing when the item was answered during the wait', async () => {
    const { id } = await question('Which cache should the report use?');
    await q(`UPDATE desk_items SET status='answered' WHERE id=$1`, [id]);
    ctx().clock.advance(181_000);
    expect(await releaseAdviceWaits(ctx())).toBe(1);
    await advise(id, 'o1', 'Late advice.');
    expect(send).not.toHaveBeenCalled();
  });

  it('pushes at once when the wait is switched off (0)', async () => {
    (ctx().config.push as { adviceWaitSeconds: number }).adviceWaitSeconds = 0;
    const { id } = await question('Which logger should the report use?');
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent()[0].deskItemId).toBe(id);
    expect(await waits(id)).toBe(0);
  });

  it('pushes at once when the advice is already recorded or no advice is expected', async () => {
    // asked by the CEO herself: no wake, so no wait
    const id = randomUUID();
    await seed(w, [
      {
        streamId: streamId.desk(id),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId: id,
            kind: 'approval',
            title: 'Rotate the deploy key',
            body: '',
            options: [],
            blocking: true,
            pinned: true,
            affectedCardIds: [],
            askedBy: { kind: 'agent', agentId: ceoAgentId },
          },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId: w.owner.id, projectId: null, audience: 'org' },
      },
    ]);
    await flush();
    expect(await waits(id)).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('holds a card approval until the CEO advises, then pushes it with her advice and still opens the card', async () => {
    const card = await w.card({ title: 'Watch-readable notifications' });
    const deskItemId = randomUUID();
    await seed(w, [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'QuestionRaised',
          payload: {
            deskItemId,
            cardId: card.id,
            projectId: w.projectId,
            askedBy: { kind: 'system' },
            question: `Approve ${card.ref}?`,
            options: [
              { id: 'approve', label: 'Approve' },
              { id: 'send_back', label: 'Send back' },
            ],
            blocking: true,
            routedTo: 'manager',
            pinned: true,
            affectedCardIds: [card.id],
            subkind: 'approval_step',
          },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' },
      },
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'ApprovalRequested',
          payload: {
            cardId: card.id,
            stageId: 'review',
            approverUserId: w.owner.id,
            approverKind: 'org_owner',
            deskItemId,
          },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' },
      },
    ]);
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(await waits(deskItemId)).toBe(1);

    await advise(deskItemId, 'approve', 'It meets all criteria.');
    expect(send).toHaveBeenCalledTimes(1);
    const p = sent()[0];
    expect(p.title).toBe(`Approve ${card.ref}`);
    expect(p.body).toMatch(/Ada advises approve: it meets all criteria\.$/);
    expect(p.url).toBe(`/cards/${card.ref}`);
  });
});

describe('wakesCeoForDeskItem', () => {
  const ceoId = randomUUID();
  const item = { kind: 'approval', subkind: 'large_merge', askedByAgentId: null, involvement: null };
  it('wakes the CEO for a decision she did not ask herself', () => {
    expect(wakesCeoForDeskItem(item, ceoId)).toBe(true);
  });
  it('does not wake her for her own items, ratings, her own output or a DevOps approval without involvement', () => {
    expect(wakesCeoForDeskItem({ ...item, askedByAgentId: ceoId }, ceoId)).toBe(false);
    expect(wakesCeoForDeskItem({ ...item, kind: 'rating' }, ceoId)).toBe(false);
    expect(wakesCeoForDeskItem({ ...item, subkind: 'ceo_notice' }, ceoId)).toBe(false);
    expect(wakesCeoForDeskItem({ ...item, subkind: 'devops' }, ceoId)).toBe(false);
    expect(wakesCeoForDeskItem({ ...item, subkind: 'devops', involvement: 'devops' }, ceoId)).toBe(true);
  });
});
