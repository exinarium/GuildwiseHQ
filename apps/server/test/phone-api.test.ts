import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { PHONE_STREAM_HEARTBEAT_MS, PhoneChangesResponseSchema, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownerTurnOf } from '../src/ceo/owner-word.ts';
import { resetPhoneAdaLimit } from '../src/phone/ada.ts';
import { phoneChanges } from '../src/phone/changes.ts';
import { resetPhoneLimits } from '../src/phone/keys.ts';
import { openPhoneStreams } from '../src/phone/streams.ts';
import { ORIGIN, uniqueEmail } from './helpers/app.ts';
import { Browser } from './helpers/browser.ts';
import { appoint, blockingQuestion, ceo, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { mintOrgKey } from './helpers/org-keys.ts';
import { seed } from './helpers/seed.ts';
import { SoftAuthenticator } from './helpers/webauthn.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * The phone API against a whole organization: Ada messages sent from the phone (marked, chat-only turns), the change
 * feed and its stream (cursor, resume, heartbeat, closed on removal), and isolation from other people, organizations
 * and the organization key's chat.
 */
let w: World;
let r: FakeRunner;
let b: Browser;
let threadId: string;
let ceoAgentId: string;

const RP_ID = new URL(ORIGIN).hostname;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  ceoAgentId = await appoint(w);
  threadId = (await ok<any>(w.t.req('POST', '/api/ceo/chat', { cookie: w.owner.cookie }))).threadId;
  r = await w.connectRunner({ capabilities: ['ceo:1', 'chat-activity-tools:1'] });
  await keepOnline(w);
  b = await Browser.open(w.baseUrl, w.owner.cookie);
  await b.hello();
});
afterAll(async () => {
  b.close();
  r.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  resetPhoneLimits();
  resetPhoneAdaLimit();
  await q('DELETE FROM phone_key_challenges');
  await q('DELETE FROM phone_pairings');
  await q('DELETE FROM phone_keys');
});

async function pairPhone(s: { id: string; cookie: string } = w.owner, orgId?: string) {
  const headers = orgId ? { 'x-aom-org': orgId } : undefined;
  const auth = new SoftAuthenticator();
  await q(
    `INSERT INTO user_passkeys (id, user_id, credential_id, public_key, alg, name, created_at)
     VALUES ($1,$2,$3,$4,-7,'Phone',now())`,
    [randomUUID(), s.id, auth.id, auth.spki()],
  );
  const o = await w.t.req('POST', '/api/devices/phone-keys/options', { cookie: s.cookie, headers, body: {} });
  expect(o.status).toBe(200);
  const a = auth.assert({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: RP_ID });
  const c = await w.t.req('POST', '/api/devices/phone-keys/pairings', {
    cookie: s.cookie,
    headers,
    body: {
      challengeId: o.body.challengeId,
      credential: {
        id: a.credentialId,
        response: {
          authenticatorData: a.authenticatorData,
          clientDataJSON: a.clientDataJSON,
          signature: a.signature,
        },
      },
    },
  });
  expect(c.status).toBe(201);
  const p = await w.t.req('POST', '/api/phone/v1/pair', {
    body: { code: c.body.code, deviceName: 'Test phone', platform: 'ios' },
    headers: { origin: '' },
  });
  expect(p.status).toBe(201);
  return p.body as { key: string; keyId: string };
}

const phone = (key: string, method: string, path: string, body?: unknown) =>
  w.t.req(method, `/api/phone/v1${path}`, { headers: { authorization: `Bearer ${key}`, origin: '' }, body });
const turn = async (id: string) => (await q('SELECT * FROM ceo_turns WHERE id=$1', [id]))[0]!;
const finish = async (start: any, text = 'done') => {
  r.send('chat.done', {
    chatId: start.chatId,
    threadId: start.threadId,
    messageText: text,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  await until(async () => (await turn(start.chatId)).status === 'done', 5000, 'turn done');
};
const head = async (key: string) => (await phone(key, 'GET', '/me')).body.changesCursor as string;
const changes = async (key: string, after: string, limit?: number) => {
  const res = await phone(key, 'GET', `/changes?after=${after}${limit ? `&limit=${limit}` : ''}`);
  expect(res.status).toBe(200);
  return PhoneChangesResponseSchema.parse(res.body);
};

/** A Desk item in an organization, routed to its manager, with no project (the owners and admins see it). */
async function orgItem(orgId: string, title: string) {
  const id = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(id),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId: id,
          kind: 'alert',
          subkind: 'test_alert',
          title,
          body: title,
          options: [],
          blocking: false,
          routedTo: 'manager',
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId, projectId: null, audience: 'org' },
    },
  ]);
  return id;
}

async function answer(deskItemId: string) {
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'QuestionAnswered',
        payload: {
          deskItemId,
          answer: 'Postgres',
          answeredBy: { kind: 'agent', agentId: ceoAgentId, role: 'ceo' },
          unblockedCardIds: [],
        },
      },
      actor: { kind: 'agent', id: ceoAgentId },
      scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' },
    },
  ]);
}

describe('Ada from the phone', () => {
  it('stores the message as from the phone, runs a chat-only turn, and the browser path is unchanged', async () => {
    const { key } = await pairPhone();
    const text = `From the phone ${randomUUID()}`;
    const sent = await phone(key, 'POST', '/ada/messages', { text, clientMsgId: randomUUID() });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    expect(sent.body.message).toMatchObject({ author: 'you', text, fromPhone: true });
    const start = (await r.waitFor('chat.start', (f: any) => f.message === text)) as any;
    const t = await turn(start.chatId);
    expect(t.source).toBe('phone');
    const stored = (await q('SELECT data FROM thread_messages WHERE id=$1', [t.message_id]))[0]!;
    expect(stored.data.via).toBe('phone');

    // The web chat DTO carries the marker.
    const web = await ok<any>(
      w.t.req('GET', `/api/threads/${threadId}/messages`, { cookie: w.owner.cookie }),
    );
    expect(web.messages.find((m: any) => m.id === t.message_id)?.data.via).toBe('phone');

    // The gateway refuses every write for this turn; a read still works.
    const write = await ceo(r, start.chatId, { op: 'task', sub: 'create', title: 'from the phone' });
    expect(write.ok).toBe(false);
    expect(String(write.error)).toContain("owner's phone");
    expect(ownerTurnOf({ kind: 'owner', turn: t, origin: { phoneChatOnly: true } } as any)).toBeNull();
    expect(ownerTurnOf({ kind: 'owner', turn: t, origin: {} } as any)).toBe(t);
    await finish(start, 'Answered in words');

    // Read back on the phone: both messages, the phone's one marked.
    const read = await phone(key, 'GET', '/ada/messages');
    expect(read.status).toBe(200);
    const mine = read.body.data.find((m: any) => m.text === text);
    expect(mine.fromPhone).toBe(true);
    expect(read.body.data.some((m: any) => m.author === 'ada' && m.text === 'Answered in words')).toBe(true);

    // The browser sends as always: a web_session turn, no phone marker.
    const browserText = `From the browser ${randomUUID()}`;
    b.send({ type: 'chat.send', threadId, body: browserText, clientMsgId: `m-${randomUUID()}` });
    const bs = (await r.waitFor('chat.start', (f: any) => f.message === browserText)) as any;
    const bt = await turn(bs.chatId);
    expect(bt.source).toBe('web_session');
    const bm = (await q('SELECT data FROM thread_messages WHERE id=$1', [bt.message_id]))[0]!;
    expect(bm.data.via).toBeUndefined();
    await finish(bs);
  });

  it("names the organization's CEO in its errors, not Ada, and keeps the codes", async () => {
    const [before] = await q('SELECT name FROM agents WHERE id=$1', [ceoAgentId]);
    await q(`UPDATE agents SET name='Iris' WHERE id=$1`, [ceoAgentId]);
    try {
      const member = await w.t.userSession(uniqueEmail('phone-ceo-name'));
      await w.t.addOrgMember(w.owner.id, member.id, 'member');
      const memberKey = (await pairPhone(member, w.owner.id)).key;
      expect((await phone(memberKey, 'GET', '/me')).body.organization.id).toBe(w.owner.id);
      for (const res of [
        await phone(memberKey, 'GET', '/ada/messages'),
        await phone(memberKey, 'POST', '/ada/messages', { text: 'hi', clientMsgId: randomUUID() }),
      ]) {
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('ada_owner_only');
        expect(res.body.error.message).toBe("Only the organization's Owner chats with Iris.");
      }

      const { key } = await pairPhone();
      await q(`UPDATE ceo_settings SET enabled=false WHERE org_id=$1`, [w.owner.id]);
      const off = await phone(key, 'POST', '/ada/messages', { text: 'hi', clientMsgId: randomUUID() });
      expect(off.status).toBe(409);
      expect(off.body.error.code).toBe('ada_off');
      expect(off.body.error.message).toBe('Iris is not switched on in this organization.');
    } finally {
      await q(`UPDATE ceo_settings SET enabled=true WHERE org_id=$1`, [w.owner.id]);
      await q('UPDATE agents SET name=$2 WHERE id=$1', [ceoAgentId, before!.name]);
    }
  });

  it("never returns the organization key's chat", async () => {
    const { key } = await pairPhone();
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    const outside = `Key says ${randomUUID()}`;
    const res = await w.t.app.inject({
      method: 'POST',
      url: '/api/v1/ada/messages',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      payload: JSON.stringify({ text: outside, intent: 'chat' }),
    });
    expect(res.statusCode).toBe(202);
    const keyThread = res.json().threadId as string;
    const read = await phone(key, 'GET', '/ada/messages?limit=100');
    expect(JSON.stringify(read.body)).not.toContain(outside);
    const feed = await changes(key, '0', 200);
    expect(feed.data.some((c) => c.threadId === keyThread)).toBe(false);
  });
});

describe('the change feed', () => {
  it('lists a new item, a closed item and an Ada answer since a cursor, and resumes with no gap or repeat', async () => {
    const { key } = await pairPhone();
    const from = await head(key);
    const { id: opened } = await blockingQuestion(w, { title: 'Opened from the feed?' });
    const { id: closed } = await blockingQuestion(w, { title: 'Closed from the feed?' });
    await answer(closed);
    const text = `Feed me ${randomUUID()}`;
    await phone(key, 'POST', '/ada/messages', { text, clientMsgId: randomUUID() });
    const start = (await r.waitFor('chat.start', (f: any) => f.message === text)) as any;
    await finish(start, 'Feed answer');

    const all = await changes(key, from, 200);
    const types = (id: string) => all.data.filter((c) => c.deskItemId === id).map((c) => c.type);
    expect(types(opened)).toContain('desk.item_opened');
    // An item closed by the time of the read shows only its close (an "opened" for it would be stale).
    expect(types(closed)).toEqual(['desk.item_closed']);
    expect(all.data.some((c) => c.type === 'ada.message_sent')).toBe(true);
    expect(all.data.some((c) => c.type === 'ada.answer')).toBe(true);
    const seqs = all.data.map((c) => c.seq);
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);

    // Page by one: the pages joined are the whole list, nothing twice (a lost connection resumes from nextCursor).
    const paged: string[] = [];
    let cursor = from;
    for (let i = 0; i < 500; i++) {
      const page = await changes(key, cursor, 1);
      paged.push(...page.data.map((c) => c.id));
      if (page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    }
    expect(paged).toEqual(all.data.map((c) => c.id));
    expect(new Set(paged).size).toBe(paged.length);
    // Resuming from the end gives nothing new.
    expect((await changes(key, all.nextCursor)).data).toEqual([]);
  });

  it("includes a side-effect close recorded in the item's attention trail", async () => {
    const { key } = await pairPhone();
    const { id } = await blockingQuestion(w, { title: 'Closed on the side?' });
    const from = await head(key);
    // A later event closes the item as a side effect: the trail names that event's seq.
    const other = await orgItem(w.owner.id, 'Unrelated');
    const seq = Number((await q(`SELECT max(seq)::text AS s FROM events`))[0]!.s);
    await q(
      `UPDATE desk_items SET attention_trail = coalesce(attention_trail,'[]'::jsonb) || $2::jsonb WHERE id=$1`,
      [id, JSON.stringify([{ kind: 'closed', eventSeq: seq, at: new Date().toISOString() }])],
    );
    const feed = await changes(key, from, 200);
    expect(feed.data.find((c) => c.deskItemId === id)).toMatchObject({ type: 'desk.item_closed', seq });
    expect(feed.data.filter((c) => c.deskItemId === id)).toHaveLength(1);
    expect(other).toBeTruthy();
  });
});

describe('isolation', () => {
  it("never returns another person's or another organization's items, also for a person in both", async () => {
    const { key } = await pairPhone();
    // Another person, with their own organization and item.
    const other = await w.t.userSession(uniqueEmail('phone-b'));
    const from = await head(key);
    const theirs = await orgItem(other.id, 'Their item');
    // An organization the owner also belongs to: the key of the owner's own organization never reads it.
    const y = await w.t.createOrg(other.id, 'Org Y');
    await w.t.addOrgMember(y, w.owner.id, 'admin');
    const inY = await orgItem(y, 'Item in Y');
    const { id: mine } = await blockingQuestion(w, { title: 'My item' });
    // The hidden items exist: the 404 is the key's scope, not a missing row.
    expect(await q('SELECT id FROM desk_items WHERE id = ANY($1::uuid[])', [[theirs, inY]])).toHaveLength(2);

    for (const id of [theirs, inY]) {
      const res = await phone(key, 'GET', `/desk/${id}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('desk_item_not_found');
    }
    expect((await phone(key, 'GET', `/desk/${mine}`)).status).toBe(200);
    const list = await phone(key, 'GET', '/desk?limit=100');
    const ids = list.body.data.map((d: any) => d.id);
    expect(ids).not.toContain(theirs);
    expect(ids).not.toContain(inY);
    const feed = await changes(key, from, 200);
    const fed = feed.data.map((c) => c.deskItemId);
    expect(fed).toContain(mine);
    expect(fed).not.toContain(theirs);
    expect(fed).not.toContain(inY);

    // The other person's own key sees their item and none of the owner's.
    const theirKey = await pairPhone(other);
    expect((await phone(theirKey.key, 'GET', `/desk/${theirs}`)).status).toBe(200);
    expect((await phone(theirKey.key, 'GET', `/desk/${mine}`)).status).toBe(404);
    const theirChat = await phone(theirKey.key, 'GET', '/ada/messages');
    expect(JSON.stringify(theirChat.body)).not.toContain('From the phone');
  });
});

describe('the change stream', () => {
  /** Opens the stream over HTTP and collects what it sends. */
  async function openStream(key: string, after?: string) {
    // node:http straight to the test server (fetch would go through a configured proxy).
    const s = { text: '', ended: false, close: () => undefined as void };
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `${w.baseUrl}/api/phone/v1/changes/stream${after ? `?after=${after}` : ''}`,
        { headers: { authorization: `Bearer ${key}` } },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(String(res.headers['content-type'])).toContain('text/event-stream');
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            s.text += chunk;
          });
          const end = () => {
            s.ended = true;
          };
          res.on('end', end);
          res.on('close', end);
          res.on('error', end);
          resolve();
        },
      );
      req.on('error', (err) => (s.ended ? undefined : reject(err)));
      s.close = () => {
        req.destroy();
      };
    });
    return s;
  }
  const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

  it('sends a heartbeat within a minute', async () => {
    const { key } = await pairPhone();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const s = await openStream(key);
      expect(s.text).not.toContain(': hb');
      expect(PHONE_STREAM_HEARTBEAT_MS).toBeLessThanOrEqual(60_000);
      vi.advanceTimersByTime(PHONE_STREAM_HEARTBEAT_MS);
      await until(async () => s.text.includes(': hb'), 5000, 'heartbeat');
      s.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends new changes, resumes from the last id with no gap or repeat, and ends when the key is removed', async () => {
    const { key, keyId } = await pairPhone();
    const from = await head(key);
    const first = await openStream(key, from);
    const { id: a } = await blockingQuestion(w, { title: 'Streamed A' });
    await until(async () => first.text.includes(a), 5000, 'first change streamed');
    first.close();
    await until(async () => openPhoneStreams(keyId) === 0, 5000, 'stream forgotten');
    const lastId = ids(first.text).at(-1) as number;

    // While away: one more item. Resuming from the last id gives it once, and nothing seen before.
    const { id: bItem } = await blockingQuestion(w, { title: 'Streamed B' });
    const second = await openStream(key, String(lastId));
    await until(async () => second.text.includes(bItem), 5000, 'resumed change streamed');
    expect(second.text).not.toContain(a);
    const seen = [...ids(first.text), ...ids(second.text)];
    const listed = (await changes(key, from, 200)).data.map((c) => c.seq);
    expect([...new Set(seen)]).toEqual([...new Set(listed)]);

    // Removing the phone ends the open stream within a few seconds.
    expect(
      (await w.t.req('DELETE', `/api/devices/phone-keys/${keyId}`, { cookie: w.owner.cookie })).status,
    ).toBe(204);
    await until(async () => second.ended, 5000, 'stream closed on removal');
    expect((await phone(key, 'GET', '/me')).status).toBe(401);
  });
});

describe('the change feed with nothing new', () => {
  it('reads only the events when no new event is there; a new event reads the rest', async () => {
    const { keyId } = await pairPhone();
    const keyRow = (await q('SELECT * FROM phone_keys WHERE id=$1', [keyId]))[0]! as any;
    const ctx = w.t.app.ctx;
    const seen: string[] = [];
    const counting = {
      ...ctx,
      pool: {
        query: (text: string, params?: unknown[]) => {
          seen.push(text);
          return ctx.pool.query(text, params);
        },
      },
    } as any;
    const top = Number((await q(`SELECT max(seq)::text AS s FROM events`))[0]!.s);
    // Past every event there is: an empty window, the cursor stays.
    const empty = await phoneChanges(counting, keyRow, top + 1_000_000_000);
    expect(empty).toEqual({ changes: [], scannedTo: top + 1_000_000_000, more: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/FROM events/);
    expect(seen.some((s) => s.includes('attention_trail'))).toBe(false);

    // With a new event the Desk trail is read as before.
    seen.length = 0;
    const { id } = await blockingQuestion(w, { title: 'After an empty window' });
    const one = await phoneChanges(counting, keyRow, top);
    expect(one.changes.some((c) => c.deskItemId === id)).toBe(true);
    expect(seen.some((s) => s.includes('attention_trail'))).toBe(true);
  });
});

describe('a phone message on a full-power computer', () => {
  const FULL_POWER = ['ceo:1', 'ceo-full-power:1', 'chat-activity-tools:1'];

  it('runs restricted with no ceoMode (also its retry), and the next browser message still gets full power', async () => {
    r.close();
    r = await w.connectRunner({ capabilities: FULL_POWER });
    await keepOnline(w);
    await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
      w.workstationId,
      FULL_POWER,
    ]);
    const { key } = await pairPhone();
    const text = `Phone on full power ${randomUUID()}`;
    expect((await phone(key, 'POST', '/ada/messages', { text, clientMsgId: randomUUID() })).status).toBe(202);
    const first = (await r.waitFor('chat.start', (f: any) => f.message === text)) as any;
    // No ceoMode: the runner runs it restricted and never takes the turn the owner opened on the computer.
    expect(first.ceoMode).toBeUndefined();
    const t = await turn(first.chatId);
    expect(t).toMatchObject({ source: 'phone', local_tools: false });

    // Cut off before it did anything: the one automatic retry keeps the source and stays restricted.
    r.send('chat.error', {
      chatId: first.chatId,
      threadId: first.threadId,
      error: 'claude exited with code 1',
    });
    const retry = (await r.waitFor(
      'chat.start',
      (f: any) => f.message === text && f.chatId !== first.chatId,
    )) as any;
    expect(retry.ceoMode).toBeUndefined();
    expect(await turn(retry.chatId)).toMatchObject({
      source: 'phone',
      retry_of: first.chatId,
      local_tools: false,
    });
    await finish(retry, 'Answered from the phone');
    // Not shown as a degraded turn.
    const reply = (
      await q(`SELECT data FROM thread_messages WHERE thread_id=$1 AND body='Answered from the phone'`, [
        threadId,
      ])
    )[0]!;
    expect(reply.data.degraded).toBeUndefined();
    expect(reply.data.notice).toBeUndefined();
    expect(
      (await q(`SELECT degraded FROM ceo_turns WHERE id=$1`, [retry.chatId]))[0]!.degraded ?? null,
    ).toBeNull();

    // The next browser message is an owner turn as before: ceoMode owner, so the opened turn is used there.
    const browserText = `Browser on full power ${randomUUID()}`;
    b.send({ type: 'chat.send', threadId, body: browserText, clientMsgId: `m-${randomUUID()}` });
    const bs = (await r.waitFor('chat.start', (f: any) => f.message === browserText)) as any;
    expect(bs.ceoMode).toBe('owner');
    expect(await turn(bs.chatId)).toMatchObject({ source: 'web_session', local_tools: true });
    await finish(bs);
  });
});
