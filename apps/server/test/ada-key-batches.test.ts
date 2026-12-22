import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { KEY_BATCH_MESSAGES, KEY_MESSAGE_MAX_ATTEMPTS } from '../src/ceo/key-chat.ts';
import { releaseBatch } from '../src/ceo/shift.ts';
import { enqueueWake } from '../src/ceo/wakes.ts';
import { Browser } from './helpers/browser.ts';
import { appoint, graduate, keepOnline, startCeoShift } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { mintOrgKey } from './helpers/org-keys.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Batches of messages an organization API key sends Ada: how their wakes are grouped, how many one batch takes, and
 * what happens to messages whose batch keeps failing (retried with a count, then failed and recorded, never silent).
 */
let w: World;
let r: FakeRunner;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w);
  await graduate(w);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

beforeEach(async () => {
  await q(`TRUNCATE ceo_wakes, ceo_batches, ceo_flags, ada_key_message_attempts`);
  await q(`UPDATE shifts SET status='ended', ended_at=now() WHERE kind='ceo' AND status <> 'ended'`);
  await q(`UPDATE ceo_settings SET enabled=true, paused=false`);
  await keepOnline(w);
});

const post = (secret: string, body: unknown) =>
  w.t.app.inject({
    method: 'POST',
    url: '/api/v1/ada/messages',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    payload: JSON.stringify(body),
  });
const send = async (secret: string, text: string) => {
  const res = await post(secret, { text, intent: 'chat' });
  expect(res.statusCode, res.payload).toBe(202);
  return res.json() as { messageId: string; threadId: string };
};
const read = (secret: string, query = '') =>
  w.t.app.inject({
    method: 'GET',
    url: `/api/v1/ada/messages${query}`,
    headers: { authorization: `Bearer ${secret}` },
  });
const count = async (sql: string, params: unknown[] = []) =>
  Number((await q(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]?.n);
const keyWakes = (status: string) =>
  q(`SELECT * FROM ceo_wakes WHERE reason='operator_message' AND status=$1 ORDER BY created_at, id`, [
    status,
  ]);
/** The message ids the running batch answers. */
const snapshot = async () =>
  ((await q(`SELECT detail FROM ceo_wakes WHERE status='taken' AND reason='operator_message'`))[0]?.detail
    ?.messageIds ?? []) as string[];
const attemptsOf = async (id: string) =>
  (await q(`SELECT * FROM ada_key_message_attempts WHERE message_id=$1`, [id]))[0];
/** Thread messages oldest first, as the batch orders them. */
const userIds = async (threadId: string) =>
  (
    await q(
      `SELECT id FROM thread_messages WHERE thread_id=$1 AND author_kind='user' ORDER BY created_at, id`,
      [threadId],
    )
  ).map((m) => m.id as string);

async function finish(shiftId: string, summary: string) {
  const { reportId } = r.report(shiftId, {
    kind: 'outcome',
    outcomeId: 'ceo_done',
    note: 'done',
    data: { summary },
  });
  await r.waitFor('shift.report.result', (f) => f.reportId === reportId);
  r.ended(shiftId, 'reported');
  await r.barrier();
}
async function fail(shiftId: string, outcome: 'crashed' | 'timeout' | 'no_report' | 'stopped') {
  r.ended(shiftId, outcome);
  await r.barrier();
}

describe('wake grouping of key messages', () => {
  it('several messages close together make one wake, and its batch answers all of them in order', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    const a = await send(secret, 'one');
    await send(secret, 'two');
    await send(secret, 'three');
    expect(await keyWakes('pending')).toHaveLength(1);
    const s = await startCeoShift(w, r, r.received.length);
    expect(await snapshot()).toEqual(await userIds(a.threadId));
    expect(await snapshot()).toHaveLength(3);
    await finish(s.shiftId, 'all three');
    expect(await keyWakes('pending')).toHaveLength(0);
  });

  it('a message after the batch is taken makes a new wake, answered by the next batch only', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    await send(secret, 'before the batch');
    const s1 = await startCeoShift(w, r, r.received.length);
    const late = await send(secret, 'while the batch runs');
    expect(await keyWakes('taken')).toHaveLength(1);
    expect(await keyWakes('pending')).toHaveLength(1);
    await finish(s1.shiftId, 'first');
    expect(await keyWakes('pending')).toHaveLength(1);
    const s2 = await startCeoShift(w, r, r.received.length);
    expect(await snapshot()).toEqual([late.messageId]);
    expect(s2.ceo.brief).toContain('while the batch runs');
    expect(s2.ceo.brief).not.toContain('before the batch');
    await finish(s2.shiftId, 'second');
  });

  it('two keys never share a wake or a batch', async () => {
    const ka = await mintOrgKey(w, ['ada:chat']);
    const kb = await mintOrgKey(w, ['ada:chat']);
    await send(ka.secret, 'from key A');
    await send(kb.secret, 'from key B');
    const pending = await keyWakes('pending');
    expect(pending.map((x) => x.subject_id).sort()).toEqual([ka.key.id, kb.key.id].sort());
    const s1 = await startCeoShift(w, r, r.received.length);
    const taken = await keyWakes('taken');
    expect(new Set(taken.map((x) => x.subject_id)).size).toBe(1);
    const first = taken[0]!.subject_id === ka.key.id ? 'A' : 'B';
    expect(s1.ceo.brief).toContain(`from key ${first}`);
    expect(s1.ceo.brief).not.toContain(`from key ${first === 'A' ? 'B' : 'A'}`);
    await finish(s1.shiftId, 'one key');
    const s2 = await startCeoShift(w, r, r.received.length);
    expect(s2.ceo.brief).toContain(`from key ${first === 'A' ? 'B' : 'A'}`);
    await finish(s2.shiftId, 'other key');
  });

  it('wakes of two organizations are never grouped, and a batch takes only its own organization', async () => {
    const otherOrg = randomUUID();
    await q(
      `INSERT INTO users (id, email, display_name, password_hash, kind, status, created_at)
       VALUES ($1, $2, 'Other', 'x', 'user', 'active', now())`,
      [otherOrg, `ada-keys-${otherOrg}@example.test`],
    );
    await q(
      `INSERT INTO organizations (id, name, owner_user_id, status, status_changed_at, plan, created_via, created_at)
       VALUES ($1, 'Other org', $1, 'active', now(), 'free', 'cli', now())`,
      [otherOrg],
    );
    const ka = await mintOrgKey(w, ['ada:chat']);
    await send(ka.secret, 'from org A');
    await enqueueWake(
      w.t.app.ctx.pool,
      otherOrg,
      {
        reason: 'operator_message',
        urgency: 'urgent',
        subjectKind: 'api_key',
        subjectId: ka.key.id,
        detail: { keyId: ka.key.id, threadId: randomUUID() },
        untrusted: true,
      },
      w.t.clock.now(),
    );
    const pending = await keyWakes('pending');
    expect(pending).toHaveLength(2);
    expect(new Set(pending.map((x) => x.org_id)).size).toBe(2);
    const s = await startCeoShift(w, r, r.received.length);
    const taken = await keyWakes('taken');
    expect(taken).toHaveLength(1);
    expect(taken[0]!.org_id).toBe(w.owner.id);
    expect((await keyWakes('pending')).map((x) => x.org_id)).toEqual([otherOrg]);
    await finish(s.shiftId, 'org A only');
    await q(`DELETE FROM ceo_wakes WHERE org_id=$1`, [otherOrg]);
  });
});

describe('the unanswered key messages of one batch are bounded', () => {
  it(`one batch takes at most ${KEY_BATCH_MESSAGES}, oldest first; the next batch takes the rest, none is lost`, async () => {
    expect(KEY_BATCH_MESSAGES).toBe(20);
    const { key, secret } = await mintOrgKey(w, ['ada:chat']);
    let threadId = '';
    for (let i = 0; i < 20; i++) threadId = (await send(secret, `m${i}`)).threadId;
    await q(`UPDATE org_api_log SET at = at - interval '61 minutes' WHERE key_id=$1`, [key.id]);
    for (let i = 20; i < 25; i++) await send(secret, `m${i}`);
    const all = await userIds(threadId);
    expect(all).toHaveLength(25);

    const s1 = await startCeoShift(w, r, r.received.length);
    expect(await snapshot()).toEqual(all.slice(0, KEY_BATCH_MESSAGES));
    await finish(s1.shiftId, 'the first twenty');
    const reply = await q(
      `SELECT data FROM thread_messages WHERE thread_id=$1 AND author_kind='agent' ORDER BY created_at`,
      [threadId],
    );
    expect(reply[0]!.data.replyTo).toEqual(all.slice(0, KEY_BATCH_MESSAGES));
    expect(await keyWakes('pending')).toHaveLength(1);

    const s2 = await startCeoShift(w, r, r.received.length);
    expect(await snapshot()).toEqual(all.slice(KEY_BATCH_MESSAGES));
    await finish(s2.shiftId, 'the last five');
    const page = (await read(secret, '?limit=100')).json();
    const fromKey = page.data.filter((m: any) => m.author.kind === 'key');
    expect(fromKey.map((m: any) => m.id).sort()).toEqual([...all].sort());
    expect(fromKey.every((m: any) => m.status === 'answered')).toBe(true);
    expect(
      page.data.filter((m: any) => m.author.kind === 'ada').every((m: any) => m.status === undefined),
    ).toBe(true);
  });
});

describe('a key batch that keeps failing', () => {
  it('is retried with a count, then failed, recorded and shown, and never taken again', async () => {
    expect(KEY_MESSAGE_MAX_ATTEMPTS).toBe(4);
    const { key, secret } = await mintOrgKey(w, ['ada:chat']);
    const m1 = await send(secret, 'this one always fails');

    const s1 = await startCeoShift(w, r, r.received.length);
    await fail(s1.shiftId, 'crashed');
    expect((await attemptsOf(m1.messageId))?.attempts).toBe(1);
    expect(await keyWakes('pending')).toHaveLength(1);
    expect((await read(secret)).json().data[0]).toMatchObject({ id: m1.messageId, status: 'pending' });

    const s2 = await startCeoShift(w, r, r.received.length);
    await fail(s2.shiftId, 'timeout');
    expect((await attemptsOf(m1.messageId))?.attempts).toBe(2);
    // The batch's own wake failed after its two tries; a later batch gets a fresh wake.
    expect(await keyWakes('failed')).toHaveLength(1);
    const fresh = await keyWakes('pending');
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.attempts).toBe(0);

    const s3 = await startCeoShift(w, r, r.received.length);
    expect(await snapshot()).toEqual([m1.messageId]);
    await fail(s3.shiftId, 'no_report');
    expect((await attemptsOf(m1.messageId))?.attempts).toBe(3);
    expect((await attemptsOf(m1.messageId))?.failed_at).toBeNull();
    const s4 = await startCeoShift(w, r, r.received.length);
    await fail(s4.shiftId, 'crashed');
    const row = await attemptsOf(m1.messageId);
    expect(row).toMatchObject({ attempts: 4, org_id: w.owner.id, key_id: key.id, thread_id: m1.threadId });
    expect(row?.failed_at).not.toBeNull();
    expect(await keyWakes('pending')).toHaveLength(0);

    // Visible to the key ...
    const page = (await read(secret)).json();
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({ id: m1.messageId, status: 'failed' });
    // ... and recorded in the key's chat (the give-up record), naming the key, the organization and the messages.
    const marker = await q(`SELECT * FROM thread_messages WHERE thread_id=$1 AND author_kind='system'`, [
      m1.threadId,
    ]);
    expect(marker).toHaveLength(1);
    expect(marker[0]!.body).toContain('after 4 attempts');
    expect(marker[0]!.data.keyMessagesFailed).toMatchObject({
      keyId: key.id,
      orgId: w.owner.id,
      messageIds: [m1.messageId],
      attempts: 4,
    });
    const ev = await q(
      `SELECT * FROM events WHERE type='ThreadMessagePosted' AND payload->>'threadId'=$1 AND payload->>'authorKind'='system'`,
      [m1.threadId],
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]!.org_id).toBe(w.owner.id);

    // No further retry.
    const before = r.received.length;
    await w.t.app.ctx.services.dispatcher.run();
    await r.barrier();
    expect(r.received.slice(before).filter((f: any) => f.type === 'shift.start')).toHaveLength(0);
    expect((await attemptsOf(m1.messageId))?.attempts).toBe(4);

    // A new message is answered on its own; the failed one is never taken again.
    const m2 = await send(secret, 'a fresh question');
    const s5 = await startCeoShift(w, r, r.received.length);
    expect(await snapshot()).toEqual([m2.messageId]);
    await finish(s5.shiftId, 'answered the fresh one');
    const after = (await read(secret)).json().data.filter((m: any) => m.author.kind === 'key');
    expect(after.map((m: any) => [m.id, m.status])).toEqual([
      [m1.messageId, 'failed'],
      [m2.messageId, 'answered'],
    ]);
  });

  it('gives up only on the messages at the last attempt; the rest waits for the next batch', async () => {
    const { key, secret } = await mintOrgKey(w, ['ada:chat']);
    const m1 = await send(secret, 'old and failing');
    const m2 = await send(secret, 'new');
    await q(
      `INSERT INTO ada_key_message_attempts (message_id, org_id, key_id, thread_id, attempts, updated_at)
       VALUES ($1,$2,$3,$4,3,now())`,
      [m1.messageId, w.owner.id, key.id, m1.threadId],
    );
    const s1 = await startCeoShift(w, r, r.received.length);
    expect(await snapshot()).toEqual([m1.messageId, m2.messageId]);
    await fail(s1.shiftId, 'crashed');
    expect((await attemptsOf(m1.messageId))?.failed_at).not.toBeNull();
    expect((await attemptsOf(m2.messageId))?.attempts).toBe(1);
    expect((await attemptsOf(m2.messageId))?.failed_at).toBeNull();
    expect(await keyWakes('pending')).toHaveLength(1);
    const s2 = await startCeoShift(w, r, r.received.length);
    expect(await snapshot()).toEqual([m2.messageId]);
    await finish(s2.shiftId, 'answered the new one');
    const page = (await read(secret)).json().data.filter((m: any) => m.author.kind === 'key');
    expect(page.map((m: any) => m.status)).toEqual(['failed', 'answered']);
  });

  it('closes the key wakes when nothing is left to answer after a give-up (no empty batch)', async () => {
    const { key, secret } = await mintOrgKey(w, ['ada:chat']);
    const m1 = await send(secret, 'last try');
    await q(
      `INSERT INTO ada_key_message_attempts (message_id, org_id, key_id, thread_id, attempts, updated_at)
       VALUES ($1,$2,$3,$4,3,now())`,
      [m1.messageId, w.owner.id, key.id, m1.threadId],
    );
    const s1 = await startCeoShift(w, r, r.received.length);
    await fail(s1.shiftId, 'crashed');
    expect(await keyWakes('pending')).toHaveLength(0);
    expect((await read(secret)).json().data[0]).toMatchObject({ id: m1.messageId, status: 'failed' });
  });

  it('an end that is not counted (stopped, rejected) adds no attempt and keeps the wake', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    const m1 = await send(secret, 'runner trouble');
    const stopped = await startCeoShift(w, r, r.received.length);
    await fail(stopped.shiftId, 'stopped');
    expect(await attemptsOf(m1.messageId)).toBeUndefined();
    expect(await keyWakes('pending')).toHaveLength(1);
    const rejected = await startCeoShift(w, r, r.received.length);
    const batch = (await q(`SELECT id FROM ceo_batches WHERE shift_id=$1`, [rejected.shiftId]))[0]!;
    await releaseBatch(w.t.app.ctx, batch.id, 'the runner did not take the shift');
    expect(await attemptsOf(m1.messageId)).toBeUndefined();
    expect(await keyWakes('pending')).toHaveLength(1);
    r.ended(rejected.shiftId, 'stopped');
    await r.barrier();
    const s = await startCeoShift(w, r, r.received.length);
    await finish(s.shiftId, 'answered at last');
    expect((await read(secret)).json().data[0]).toMatchObject({ id: m1.messageId, status: 'answered' });
  });
});

describe('the web side of a key chat', () => {
  it('the Owner cannot write into a key chat: the relay refuses it and stores nothing', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    const m1 = await send(secret, 'hello from the key');
    const before = await count(`thread_messages WHERE thread_id=$1`, [m1.threadId]);
    const b = await Browser.open(w.baseUrl, w.owner.cookie);
    try {
      await b.hello();
      b.send({ type: 'chat.send', threadId: m1.threadId, body: 'reply from the web', clientMsgId: 'k1' });
      await b.until(() => b.of('chat.error').length === 1);
      expect(b.of('chat.error')[0]).toMatchObject({ threadId: m1.threadId, reason: 'unknown_thread' });
    } finally {
      b.close();
    }
    expect(await count(`thread_messages WHERE thread_id=$1`, [m1.threadId])).toBe(before);
  });

  it('the chat list names the key and its status, also once it is revoked; never its secret', async () => {
    const { key, secret } = await mintOrgKey(w, ['ada:chat'], { name: 'billing-bot' });
    const m1 = await send(secret, 'hi');
    const chatOf = async () =>
      ((await w.t.req('GET', '/api/chats', { cookie: w.owner.cookie })).body as any).chats.find(
        (c: any) => c.threadId === m1.threadId,
      );
    const before = await chatOf();
    expect(before.apiKey).toEqual({ id: key.id, name: 'billing-bot', status: 'active' });
    expect(JSON.stringify(before)).not.toContain(secret);
    await ok(w.t.req('POST', `/api/org/api-keys/${key.id}/revoke`, { cookie: w.owner.cookie }));
    expect((await chatOf()).apiKey).toEqual({ id: key.id, name: 'billing-bot', status: 'revoked' });
    // A normal chat carries no key.
    const owners = (
      (await w.t.req('GET', '/api/chats', { cookie: w.owner.cookie })).body as any
    ).chats.filter((c: any) => c.mine);
    expect(owners.every((c: any) => c.apiKey === undefined)).toBe(true);
  });
});
