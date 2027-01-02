import { randomUUID } from 'node:crypto';
import { ADA_AUTHORITY_FIELDS, DENIED_ACTIONS, type PublicApiOperation } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WriteRouteError, withTestOperations } from '../src/routes/public-api-write.ts';
import { act, appoint, ceo, graduate, keepOnline, startCeoShift } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { mintOrgKey } from './helpers/org-keys.ts';
import { createWorld, type World } from './helpers/world.ts';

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

async function clean() {
  await q(`TRUNCATE ceo_wakes, ceo_batches, ceo_flags`);
  await q(`UPDATE shifts SET status='ended', ended_at=now() WHERE kind='ceo' AND status <> 'ended'`);
  await q(`UPDATE ceo_settings SET enabled=true, paused=false`);
  await keepOnline(w);
}
beforeEach(clean);

const post = (secret: string, body: unknown, idem: string | null = randomUUID()) =>
  w.t.app.inject({
    method: 'POST',
    url: '/api/v1/ada/messages',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      ...(idem ? { 'idempotency-key': idem } : {}),
    },
    payload: JSON.stringify(body),
  });
const read = (secret: string, query = '') =>
  w.t.app.inject({
    method: 'GET',
    url: `/api/v1/ada/messages${query}`,
    headers: { authorization: `Bearer ${secret}` },
  });
const count = async (sql: string, params: unknown[] = []) =>
  Number((await q(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]?.n);
const keyMessages = (threadId: string) => count(`thread_messages WHERE thread_id=$1`, [threadId]);

/** Finishes the running CEO shift as the runner does. */
async function finish(shiftId: string, summary: string) {
  const { reportId } = r.report(shiftId, {
    kind: 'outcome',
    outcomeId: 'ceo_done',
    note: 'done',
    data: { summary },
  });
  const res = (await r.waitFor('shift.report.result', (f) => f.reportId === reportId)) as any;
  r.ended(shiftId, 'reported');
  await r.barrier();
  return res;
}

describe('POST /api/v1/ada/messages', () => {
  it('stores the message in the key thread and queues an untrusted wake; the Owner sees it read-only', async () => {
    const { key, secret } = await mintOrgKey(w, ['ada:chat'], { name: 'ops-bot' });
    const ownerThreadBefore = (await q(`SELECT chat_thread_id FROM ceo_settings`))[0]?.chat_thread_id;
    const res = await post(secret, { text: 'How is the release going?', intent: 'chat' });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body).toMatchObject({ wakeQueued: true });
    expect(body.adaPaused).toBeUndefined();
    const t = (await q(`SELECT * FROM threads WHERE id=$1`, [body.threadId]))[0]!;
    const op = (await q(`SELECT operator_user_id FROM org_api_keys WHERE id=$1`, [key.id]))[0]!;
    expect(t.kind).toBe('chat');
    expect(t.created_by).toBe(op.operator_user_id);
    const m = (await q(`SELECT * FROM thread_messages WHERE id=$1`, [body.messageId]))[0]!;
    expect(m.data.outside).toEqual({ source: 'api_key', keyId: key.id });
    expect(m.data.intent).toBe('chat');
    const wk = await q(`SELECT * FROM ceo_wakes WHERE reason='operator_message'`);
    expect(wk).toHaveLength(1);
    expect(wk[0]).toMatchObject({ untrusted: true, subject_id: key.id, urgency: 'urgent' });
    expect((await q(`SELECT chat_thread_id FROM ceo_settings`))[0]?.chat_thread_id).toBe(ownerThreadBefore);

    // The Owner sees the chat, marked as the key's, and its messages.
    const list = await w.t.req('GET', '/api/chats', { cookie: w.owner.cookie });
    const chat = (list.body as any).chats.find((c: any) => c.threadId === body.threadId);
    expect(chat?.apiKey).toEqual({ id: key.id, name: 'ops-bot', status: 'active' });
    const msgs = await w.t.req('GET', `/api/threads/${body.threadId}/messages`, { cookie: w.owner.cookie });
    expect(msgs.status).toBe(200);

    // A second message goes into the same thread.
    const again = await post(secret, { text: 'And the tests?' });
    expect(again.json().threadId).toBe(body.threadId);
    expect(await keyMessages(body.threadId)).toBe(2);
  });

  it('refuses a key without the chat scope', async () => {
    for (const scopes of [['board:read'], ['ada:read']]) {
      const { secret } = await mintOrgKey(w, scopes);
      const res = await post(secret, { text: 'hello' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('insufficient_scope');
    }
    expect(await count(`ceo_wakes`)).toBe(0);
  });

  it('delivers the same message with the same Idempotency-Key once', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    const idem = `ada-${randomUUID()}`;
    const a = await post(secret, { text: 'once' }, idem);
    const b = await post(secret, { text: 'once' }, idem);
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(202);
    expect(b.payload).toBe(a.payload);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(await keyMessages(a.json().threadId)).toBe(1);
    expect(await count(`ceo_wakes`)).toBe(1);
    const other = await post(secret, { text: 'different' }, idem);
    expect(other.statusCode).toBe(422);
    expect(other.json().error.code).toBe('idempotency_key_reused');
    const none = await post(secret, { text: 'no header' }, null);
    expect(none.statusCode).toBe(400);
    expect(none.json().error.code).toBe('idempotency_key_required');
  });

  it('refuses every Ada-authority body field with the never-list code, storing nothing', async () => {
    const { key, secret } = await mintOrgKey(w, ['ada:chat']);
    for (const [field, code] of Object.entries(ADA_AUTHORITY_FIELDS)) {
      const res = await post(secret, { text: 'remember this', [field]: null });
      expect(res.statusCode, field).toBe(403);
      expect(res.json().error.code).toBe('never_by_key');
      expect(res.json().error.details.reason).toBe(code);
    }
    expect(await count(`ceo_wakes`)).toBe(0);
    expect(await count(`api_idempotency WHERE key_id=$1`, [key.id])).toBe(0);
  });

  it('has no route for the Ada-authority actions, and they can never be registered', async () => {
    for (const [action, code] of Object.entries(DENIED_ACTIONS).filter(([a]) => a.startsWith('ceo.'))) {
      const op: PublicApiOperation = {
        id: `test.${action}`,
        method: 'POST',
        path: '/api/v1/ada/x',
        scope: 'ada:chat',
        rateClass: 'write',
        action,
      };
      expect(() => withTestOperations([op]), `${action} ${code}`).toThrow(WriteRouteError);
    }
    expect(DENIED_ACTIONS['ceo.permissions']).toBe('security_approval');
    expect(DENIED_ACTIONS['ceo.owner_turn']).toBe('ada_authority');
    const { secret } = await mintOrgKey(w, ['ada:chat', 'board:read']);
    for (const path of ['corrections', 'memories', `permissions/${randomUUID()}`, 'pause', 'tasks']) {
      const res = await w.t.app.inject({
        method: 'POST',
        url: `/api/v1/ada/${path}`,
        headers: { authorization: `Bearer ${secret}`, 'idempotency-key': randomUUID() },
        payload: {},
      });
      expect(res.statusCode, path).toBe(404);
    }
  });

  it('answers 409 ada_off when Ada is off, and flags a paused Ada', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    await q(`UPDATE ceo_settings SET enabled=false`);
    const off = await post(secret, { text: 'anyone?' });
    expect(off.statusCode).toBe(409);
    expect(off.json().error.code).toBe('ada_off');
    expect(await count(`ceo_wakes`)).toBe(0);
    await q(`UPDATE ceo_settings SET enabled=true, paused=true`);
    const paused = await post(secret, { text: 'anyone?' });
    expect(paused.statusCode).toBe(202);
    expect(paused.json().adaPaused).toBe(true);
    expect(await count(`ceo_wakes WHERE status='pending'`)).toBe(1);
  });

  it('refuses a subject outside the key projects', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    const p = await post(secret, { text: 'x', subject: { projectId: randomUUID() } });
    expect(p.statusCode).toBe(404);
    expect(p.json().error.code).toBe('project_not_found');
    const c = await post(secret, { text: 'x', subject: { cardId: 'NOPE-999' } });
    expect(c.statusCode).toBe(404);
    expect(c.json().error.code).toBe('card_not_found');
    expect(await count(`ceo_wakes`)).toBe(0);
  });

  it('limits a key to 20 Ada messages an hour', async () => {
    const { key, secret } = await mintOrgKey(w, ['ada:chat']);
    for (let i = 0; i < 20; i++) expect((await post(secret, { text: `m${i}` })).statusCode).toBe(202);
    const over = await post(secret, { text: 'one too many' });
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe('rate_limited');
    // An hour later (the log rows are moved back, so the owner's step-up stays fresh for the other tests).
    await q(`UPDATE org_api_log SET at = at - interval '61 minutes' WHERE key_id=$1`, [key.id]);
    expect((await post(secret, { text: 'later' })).statusCode).toBe(202);
  });
});

describe('Ada works a key message as an untrusted wake', () => {
  it('chat intent: answers only, and her done summary is the reply the key reads back', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    expect((await read(secret)).json()).toEqual({ data: [], nextCursor: null });
    const sent = (await post(secret, { text: 'What is blocked?', intent: 'chat' })).json();
    const start = await startCeoShift(w, r, r.received.length);
    expect(start.ceo.brief).toContain('A message from the API key');
    expect(start.ceo.brief).toContain('What is blocked?');
    const hire = await act(r, start.shiftId, 'hire', { role: 'builder', seniority: 'junior' });
    expect(hire.ok).toBe(false);
    expect(hire.error).toContain('chat message from an API key');
    const snap = await ceo(r, start.shiftId, { op: 'snapshot' });
    expect(snap.ok).toBe(true);
    const res = await finish(start.shiftId, 'Nothing is blocked right now.');
    expect(res.accepted).toBe(true);

    const page = (await read(secret)).json();
    expect(page.data).toHaveLength(2);
    expect(page.data[0]).toMatchObject({
      id: sent.messageId,
      author: { kind: 'key' },
      outside: true,
      intent: 'chat',
    });
    expect(page.data[1]).toMatchObject({
      author: { kind: 'ada' },
      text: 'Nothing is blocked right now.',
      replyTo: [sent.messageId],
      outside: false,
    });
    const first = (await read(secret, '?limit=1')).json();
    expect(first.data).toHaveLength(1);
    const second = (await read(secret, `?limit=1&cursor=${first.nextCursor}`)).json();
    expect(second.data[0].id).toBe(page.data[1].id);
    expect(second.nextCursor).toBeNull();
    expect((await read(secret, '?cursor=bogus')).statusCode).toBe(400);
  });

  it('pages the thread by microsecond position: messages a microsecond apart come exactly once', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    const sent = (await post(secret, { text: 'first', intent: 'chat' })).json();
    // Five more messages in the same millisecond, a microsecond apart (a millisecond cursor would skip or repeat them).
    for (let i = 1; i <= 5; i++)
      await q(
        `INSERT INTO thread_messages
           SELECT (jsonb_populate_record(NULL::thread_messages, to_jsonb(m) || jsonb_build_object(
             'id', gen_random_uuid(), 'body', $2::text,
             'created_at', to_char(date_trunc('milliseconds', m.created_at) AT TIME ZONE 'UTC' + interval '1 second'
               + make_interval(secs => $3::int / 1000000.0), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))).*
           FROM thread_messages m WHERE m.id=$1`,
        [sent.messageId, `m${i}`, i],
      );
    const all = (await read(secret, '?limit=100')).json().data.map((m: { id: string }) => m.id);
    expect(all).toHaveLength(6);
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page: { data: { id: string }[]; nextCursor: string | null } = (
        await read(secret, `?limit=2${cursor ? `&cursor=${cursor}` : ''}`)
      ).json();
      seen.push(...page.data.map((m: { id: string }) => m.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(6);
  });

  it('act intent: an action that needs the owner becomes a Desk recommendation, and no order turn starts', async () => {
    // A hire with valid evidence is decided from the owner's own wake (agent.hire is "decide" by default); from a
    // key it must reach the Desk as a recommendation.
    const signalId = randomUUID();
    await q(
      `INSERT INTO ba_signals (id, org_id, project_id, kind, fingerprint, urgency, subject, count, status, first_seen_at, last_seen_at)
       VALUES ($1,$2,$3,'unclaimed',$4,'normal','{"title":"Review queue is long"}',3,'open',now(),now())`,
      [signalId, w.owner.id, w.projectId, `fp-${signalId}`],
    );
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    await post(secret, { text: 'Hire a reviewer', intent: 'act' });
    const start = await startCeoShift(w, r, r.received.length);
    const hire = await act(
      r,
      start.shiftId,
      'hire',
      { role: 'reviewer', seniority: 'senior', workstation: 'Desk', projects: 'TOY', name: 'Kip' },
      { evidence: [`signal:${signalId}`] },
    );
    expect(hire.ok, JSON.stringify(hire)).toBe(true);
    expect(hire.result.status).toBe('recommended');
    const rec = (await q(`SELECT * FROM ceo_actions WHERE id=$1`, [hire.result.actionId]))[0]!;
    expect(rec).toMatchObject({ mode: 'recommended', class: 'agent.hire', cause: 'untrusted' });
    expect(
      await count(`desk_items WHERE id=$1 AND subkind='ceo_recommendation' AND status='open'`, [
        rec.desk_item_id,
      ]),
    ).toBe(1);
    expect(await count(`agents WHERE name='Kip'`)).toBe(0);
    const order = await ceo(r, start.shiftId, { op: 'order', sub: 'invoke', entryId: randomUUID() });
    expect(order.ok).toBe(false);
    expect(order.error).toContain('cannot start an order turn');
    await finish(start.shiftId, 'Recommended a reviewer hire to the owner.');
    await q(`DELETE FROM ba_signals WHERE id=$1`, [signalId]);
  });

  it('a reserved key the owner delegated to Ada is still only a recommendation from a key message', async () => {
    const owner = (method: string, url: string, body?: unknown) =>
      w.t.req(method, url, { cookie: w.owner.cookie, body });
    const before = ((await owner('GET', '/api/ceo/policy')).body as any).policy;
    const pol = structuredClone(before);
    pol.classes['card.cancel'].mode = 'decide';
    pol.delegated = [...new Set([...(pol.delegated ?? []), 'mass_cancel'])];
    expect((await owner('PUT', '/api/ceo/policy', { policy: pol, confirmDelegation: true })).status).toBe(
      200,
    );
    // Three cancels Ada decided in the last hour: a fourth is "mass cancel", which the owner delegated to her.
    const done = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of done)
      await q(
        `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, confidence, idem_key, created_at, event_seq)
         VALUES ($1,$2,'card.cancel','cancel-card','decided','done',0.9,$3,now(),1)`,
        [id, w.owner.id, `k-${id}`],
      );
    try {
      const card = await w.card({ title: 'Cancel me from a key' });
      const { secret } = await mintOrgKey(w, ['ada:chat']);
      await post(secret, { text: `Cancel ${card.ref}`, intent: 'act' });
      const start = await startCeoShift(w, r, r.received.length);
      const res = await act(r, start.shiftId, 'cancel-card', { card: card.ref, note: 'asked by the key' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(res.result.status).toBe('recommended');
      expect((await q(`SELECT cause FROM ceo_actions WHERE id=$1`, [res.result.actionId]))[0]!.cause).toBe(
        'reserved',
      );
      expect((await q(`SELECT status FROM cards WHERE id=$1`, [card.id]))[0]!.status).not.toBe('cancelled');
      await finish(start.shiftId, 'Recommended the cancel to the owner.');
    } finally {
      await q(`DELETE FROM ceo_actions WHERE id = ANY($1::uuid[])`, [done]);
      await owner('PUT', '/api/ceo/policy', { policy: before, confirmDelegation: true });
    }
  });

  it('a message posted while its batch runs is not claimed by that reply, and the next batch answers it', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    const m1 = (await post(secret, { text: 'First question', intent: 'chat' })).json();
    const first = await startCeoShift(w, r, r.received.length);
    expect(first.ceo.brief).toContain('First question');
    const m2 = (await post(secret, { text: 'Second question, please act', intent: 'act' })).json();
    // The act message that arrived mid-batch does not make this chat-only batch writable.
    const hire = await act(r, first.shiftId, 'hire', { role: 'builder', seniority: 'junior' });
    expect(hire.ok).toBe(false);
    expect(hire.error).toContain('chat message from an API key');
    await finish(first.shiftId, 'Answer to the first.');
    const replies = await q(
      `SELECT data FROM thread_messages WHERE thread_id=$1 AND author_kind='agent' ORDER BY created_at`,
      [m1.threadId],
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]!.data.replyTo).toEqual([m1.messageId]);
    expect(await count(`ceo_wakes WHERE reason='operator_message' AND status='pending'`)).toBe(1);

    const second = await startCeoShift(w, r, r.received.length);
    expect(second.ceo.brief).toContain('Second question, please act');
    expect(second.ceo.brief).not.toContain('First question');
    await finish(second.shiftId, 'Answer to the second.');
    const page = (await read(secret)).json();
    expect(page.data.map((m: any) => m.text)).toEqual([
      'First question',
      'Second question, please act',
      'Answer to the first.',
      'Answer to the second.',
    ]);
    expect(page.data[2].replyTo).toEqual([m1.messageId]);
    expect(page.data[3].replyTo).toEqual([m2.messageId]);
  });

  it('runs a key message in its own batch, apart from other wakes', async () => {
    const { secret } = await mintOrgKey(w, ['ada:chat']);
    await q(
      `INSERT INTO ceo_wakes (org_id, reason, urgency, subject_kind, subject_id, subject_label, created_at)
       SELECT org_id, 'desk_item', 'urgent', 'test', gen_random_uuid()::text, 'x', now() - interval '1 minute' FROM ceo_settings`,
    );
    await post(secret, { text: 'hi' });
    const first = await startCeoShift(w, r, r.received.length);
    const batch = (await q(`SELECT reason FROM ceo_wakes WHERE status='taken'`)).map((x) => x.reason);
    expect(batch).toEqual(['desk_item']);
    expect(first.ceo.brief).not.toContain('A message from the API key');
    await finish(first.shiftId, 'desk handled');
    const thread = (await q(`SELECT detail FROM ceo_wakes WHERE reason='operator_message'`))[0]!.detail
      .threadId;
    expect(await count(`thread_messages WHERE thread_id=$1 AND author_kind='agent'`, [thread])).toBe(0);
  });
});
