import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { followUpSweep } from '../src/commands/follow-up.ts';
import { deskRecipients } from '../src/queries/desk-recipients.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { addMember, type Member } from './helpers/members.ts';
import { mintOrgKey } from './helpers/org-keys.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, type World } from './helpers/world.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

const DAY = 86_400_000;
let w: World;
let ownerEndpoint: string;
let person: Member;
let personEndpoint: string;
let operator: string;
let keySecret: string;

async function subscribe(cookie: string): Promise<string> {
  const endpoint = `https://push.example.com/send/${randomUUID()}`;
  const r = await w.t.req('POST', '/api/push/subscriptions', {
    cookie,
    body: { endpoint, keys: { p256dh: 'p', auth: 'a' } },
  });
  expect(r.status).toBe(201);
  return endpoint;
}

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
  ownerEndpoint = await subscribe(w.owner.cookie);
  person = await addMember(w, 'person');
  await w.t.addOrgMember(w.owner.id, person.id, 'member');
  personEndpoint = await subscribe(person.cookie);
  const key = await mintOrgKey(w, ['cards:write'], { cardAccess: 'all' });
  keySecret = key.secret;
  operator = (await q('SELECT operator_user_id FROM org_api_keys WHERE id=$1', [key.key.id]))[0]!
    .operator_user_id as string;
  // An operator that is an active project owner (what 'all' is meant to grant) must still never be told
  await q(`UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2`, [
    w.projectId,
    operator,
  ]);
  const role = await q('SELECT role, status FROM project_members WHERE project_id=$1 AND user_id=$2', [
    w.projectId,
    operator,
  ]);
  expect(role[0]).toMatchObject({ role: 'owner', status: 'active' });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
  await q('TRUNCATE desk_items, ledger_entries CASCADE');
  await q('DELETE FROM desk_follow_ups');
  await q('DELETE FROM push_deliveries');
});

async function keyCard(): Promise<string> {
  const r = await w.t.req('POST', '/api/v1/cards', {
    headers: { authorization: `Bearer ${keySecret}`, 'idempotency-key': randomUUID() },
    body: { projectId: w.projectId, title: `From a key ${randomUUID().slice(0, 4)}`, description: 'x' },
  });
  expect(r.status).toBe(201);
  const id = r.body.card.id as string;
  expect((await q('SELECT owner_user_id FROM cards WHERE id=$1', [id]))[0]!.owner_user_id).toBe(operator);
  return id;
}

async function personCard(): Promise<string> {
  const card = await w.card({ title: `Person card ${randomUUID().slice(0, 4)}` });
  await q('UPDATE cards SET owner_user_id=$1 WHERE id=$2', [person.id, card.id]);
  return card.id;
}

/** A question on the card, waiting on the manager; `push` keeps the pushes its creation sent. */
async function ask(cardId: string, opts: { blocking?: boolean; push?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(id),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId: id,
          cardId,
          projectId: w.projectId,
          askedBy: { kind: 'system' },
          question: `Which option for ${id}?`,
          options: [{ id: 'o1', label: 'A' }],
          blocking: opts.blocking ?? false,
          routedTo: 'manager',
          pinned: false,
          affectedCardIds: [cardId],
        },
      } as never,
      actor: SYSTEM_ACTOR,
      scope: projectScope(w.owner.id, w.projectId),
    },
  ]);
  await w.t.app.ctx.services.push?.flush();
  if (!opts.push) send.mockClear();
  return id;
}

async function age(ms: number) {
  const iv = `${ms} * interval '1 millisecond'`;
  await q(`UPDATE desk_items SET created_at = created_at - ${iv}, updated_at = updated_at - ${iv}`);
}
const endpoints = () => send.mock.calls.map((c) => (c[0] as { endpoint: string }).endpoint);
const nudgedTo = async (id: string) =>
  (
    await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='DeskItemNudged'`, [streamId.desk(id)])
  ).map((r) => (r.payload as { recipients: string[] }).recipients);
const delivered = async (subject: string) =>
  (await q('SELECT user_id FROM push_deliveries WHERE subject=$1', [subject])).map((r) => r.user_id);

describe('who is told about a Desk item on a card', () => {
  it('a follow-up nudge on a card an API key created goes to the project person owner, never the operator', async () => {
    const id = await ask(await keyCard());
    await age(3 * DAY + 1000);
    expect(await followUpSweep(w.t.app.ctx)).toEqual({ nudged: 1, requeued: 0 });
    expect(await nudgedTo(id)).toEqual([[w.owner.id]]);
    expect(endpoints()).toEqual([ownerEndpoint]);
    expect(await delivered(id)).toEqual([w.owner.id]);
  });

  it('the decision push for the same item goes to the project person owner, never the operator', async () => {
    const id = await ask(await keyCard(), { blocking: true, push: true });
    expect(endpoints()).toEqual([ownerEndpoint]);
    expect(await delivered(id)).toEqual([w.owner.id]);
    expect(await delivered(id)).not.toContain(operator);
  });

  it('a card owned by a person still tells only that person (nudge and push)', async () => {
    const id = await ask(await personCard(), { blocking: true, push: true });
    expect(endpoints()).toEqual([personEndpoint]);
    expect(await delivered(id)).toEqual([person.id]);
    send.mockClear();
    await age(3 * DAY + 1000);
    expect(await followUpSweep(w.t.app.ctx)).toEqual({ nudged: 1, requeued: 0 });
    expect(await nudgedTo(id)).toEqual([[person.id]]);
    expect(endpoints()).toEqual([personEndpoint]);
  });
});

describe('deskRecipients', () => {
  const warn = vi.fn();
  const row = (over: Record<string, unknown>) => ({
    id: randomUUID(),
    org_id: w.owner.id,
    project_id: w.projectId,
    addressee_user_id: null,
    card_owner: null,
    ...over,
  });

  it('keeps the addressee and a person card owner first, as before', async () => {
    const db = w.t.app.ctx.pool;
    expect(await deskRecipients(db, row({ addressee_user_id: person.id, card_owner: w.owner.id }))).toEqual([
      person.id,
    ]);
    expect(await deskRecipients(db, row({ card_owner: person.id, card_owner_kind: 'user' }))).toEqual([
      person.id,
    ]);
  });

  it('skips an operator addressee or card owner, read from the row or looked up when not selected', async () => {
    const db = w.t.app.ctx.pool;
    expect(await deskRecipients(db, row({ card_owner: operator, card_owner_kind: 'operator' }))).toEqual([
      w.owner.id,
    ]);
    expect(await deskRecipients(db, row({ card_owner: operator }))).toEqual([w.owner.id]);
    expect(await deskRecipients(db, row({ addressee_user_id: operator }))).toEqual([w.owner.id]);
  });

  it('sends to nobody (and logs) when the operator is the only candidate', async () => {
    warn.mockReset();
    await q(`UPDATE project_members SET role='manager' WHERE project_id=$1 AND user_id=$2`, [
      w.projectId,
      w.owner.id,
    ]);
    try {
      const r = row({ org_id: randomUUID(), card_owner: operator });
      expect(await deskRecipients(w.t.app.ctx.pool, r, { warn } as never)).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ deskItemId: r.id }),
        'desk item has no person to notify',
      );
    } finally {
      await q(`UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2`, [
        w.projectId,
        w.owner.id,
      ]);
    }
  });
});
