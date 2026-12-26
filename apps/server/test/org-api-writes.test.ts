import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import { addMember } from './helpers/members.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let orgId: string;
const logs: string[] = [];
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
let seq = 0;
/** Every write of the pipeline needs an Idempotency-Key: a fresh one per call. */
const api = (secret: string, method: string, url: string, body?: unknown) =>
  w.t.req(method, url, {
    headers: {
      ...bearer(secret),
      ...(method === 'GET' ? {} : { 'idempotency-key': `writes-${Date.now()}-${++seq}` }),
    },
    ...(body !== undefined ? { body } : {}),
  });
/** A card comment: a pipeline write, so it carries an idempotency key. */
const comment = (secret: string, cardId: string, body: string) =>
  w.t.req('POST', `/api/v1/cards/${cardId}/comments`, {
    headers: { ...bearer(secret), 'idempotency-key': randomUUID() },
    body: { body },
  });

beforeAll(async () => {
  w = await createWorld({ logStream: { write: (l: string) => void logs.push(l) } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const mint = async (scopes: string[]) => {
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name: `k-${Math.random().toString(36).slice(2, 8)}`, scopes, projectIds: [w.projectId] },
  });
  expect(r.status).toBe(201);
  return r.body as { key: { id: string; name: string }; secret: string };
};

/** A Desk question on a card the operator may answer (any manager of the project). */
async function deskItem(kind: string, subkind: string | null) {
  const card = await w.card({ title: `Desk ${subkind ?? kind}` });
  await q(`UPDATE cards SET decision_policy='any_manager' WHERE id=$1`, [card.id]);
  const id = randomUUID();
  await q(
    `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, subkind, status, title, created_at, updated_at)
     SELECT $1, org_id, project_id, id, $3, $4, 'open', 'Needs an answer', now(), now() FROM cards WHERE id=$2`,
    [id, card.id, kind, subkind],
  );
  return { id, cardId: card.id as string };
}

describe('key-authenticated writes', () => {
  it('a key without cards:comment gets 403 naming the scope', async () => {
    const { secret } = await mint(['board:read']);
    const card = await w.card({ title: 'Scoped' });
    const r = await comment(secret, card.id, 'hello');
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('insufficient_scope');
    expect(r.body.error.message).toContain('cards:comment');
  });

  it('a comment made with a key is attributed to the key operator, in the event and on the card thread', async () => {
    const { key, secret } = await mint(['cards:comment']);
    const card = await w.card({ title: 'Commented' });
    const r = await comment(secret, card.id, 'from outside');
    expect(r.status).toBe(201);
    const operator = (await q('SELECT operator_user_id FROM org_api_keys WHERE id=$1', [key.id]))[0]
      ?.operator_user_id as string;
    expect(operator).toBeTruthy();
    expect(operator).not.toBe(w.owner.id);
    const ev = (
      await q(
        `SELECT actor_kind, actor_id FROM events WHERE type='ThreadMessagePosted' AND payload->>'messageId'=$1`,
        [r.body.id],
      )
    )[0];
    expect(ev?.actor_id).toBe(operator);
    const msg = (await q('SELECT author_user_id FROM thread_messages WHERE id=$1', [r.body.id]))[0];
    expect(msg?.author_user_id).toBe(operator);
    const audit = await ok(w.t.req('GET', `/api/org/api-keys/${key.id}/audit`, { cookie: w.owner.cookie }));
    expect(audit.entries.map((e: any) => e.what)).toContain('POST /api/v1/cards/:card/comments');
    expect(audit.entries.every((e: any) => e.actor === `api-key:${key.name}` || e.actor !== w.owner.id)).toBe(
      true,
    );
  });

  it('adds a backlog item as the operator and refuses a key without backlog:write', async () => {
    const no = await mint(['board:read']);
    const denied = await api(no.secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'x' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toContain('backlog:write');
    const { secret, key } = await mint(['backlog:write']);
    const r = await api(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'From a key' });
    expect(r.status).toBe(201);
    expect(r.headers.location).toBe(`/api/v1/backlog/${r.body.id}`);
    const operator = (await q('SELECT operator_user_id FROM org_api_keys WHERE id=$1', [key.id]))[0]
      ?.operator_user_id as string;
    const ev = (
      await q(`SELECT actor_id FROM events WHERE type='BacklogItemAdded' AND stream_id LIKE $1`, [
        `%${r.body.id}`,
      ])
    )[0];
    expect(ev?.actor_id).toBe(operator);
    const listed = await ok(
      w.t.req('GET', `/api/projects/${w.projectId}/backlog`, { cookie: w.owner.cookie }),
    );
    const added = (listed.items ?? listed).find((i: any) => i.id === r.body.id);
    expect(added.source.kind).toBe('owner');
    expect(added.source.operatorName).toBe(`${key.name} (API key)`);
    const other = await api(secret, 'POST', `/api/v1/projects/${randomUUID()}/backlog`, { title: 'x' });
    expect(other.status).toBe(404);
  });

  it('desk:answer:environment answers environment items only; desk:answer:all any item that passes the never-list', async () => {
    const env = await mint(['desk:answer:environment']);
    const all = await mint(['desk:answer:all']);
    const environment = await deskItem('question', 'environment_problem');
    const plain = await deskItem('question', null);
    const owner = await deskItem('question', 'ceo_decision');
    const manual = await deskItem('escalation', 'manual_qa');

    const refused = await api(env.secret, 'POST', `/api/v1/desk/${plain.id}/answer`, { answer: 'yes' });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('insufficient_scope');
    expect(refused.body.error.message).toContain('desk:answer:all');

    for (const [secret, item] of [
      [env.secret, owner],
      [all.secret, owner],
      [all.secret, manual],
    ] as const) {
      const r = await api(secret, 'POST', `/api/v1/desk/${item.id}/answer`, { answer: 'yes' });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('never_by_key');
    }

    const okEnv = await api(env.secret, 'POST', `/api/v1/desk/${environment.id}/answer`, {
      answer: 'restarted',
    });
    expect(okEnv.status).toBe(200);
    expect(okEnv.body.item.id).toBe(environment.id);
    expect(okEnv.body.ledgerEntryId).toEqual(expect.any(String));
    const okAll = await api(all.secret, 'POST', `/api/v1/desk/${plain.id}/answer`, { answer: 'go ahead' });
    expect(okAll.status).toBe(200);
    const row = (await q('SELECT status FROM desk_items WHERE id=$1', [owner.id]))[0];
    expect(row?.status).toBe('open');
  });

  it('a desk item outside the key is a 404, and a key cannot send a passkey', async () => {
    const all = await mint(['desk:answer:all']);
    expect(
      (await api(all.secret, 'POST', `/api/v1/desk/${randomUUID()}/answer`, { answer: 'x' })).status,
    ).toBe(404);
    const item = await deskItem('question', null);
    const r = await api(all.secret, 'POST', `/api/v1/desk/${item.id}/resolve`, {
      resolution: 'approved',
      passkey: {},
    });
    expect(r.status).toBe(400);
  });

  it('a member session gets 403 on the management endpoints', async () => {
    const m = await addMember(w, 'writesmember');
    await q(
      `INSERT INTO org_members (org_id, user_id, role, status, joined_at) VALUES ($1,$2,'member','active',now())`,
      [orgId, m.id],
    );
    const h = { 'x-aom-org': orgId };
    for (const [method, url] of [
      ['GET', '/api/org/api-keys'],
      ['POST', '/api/org/api-keys'],
      ['POST', `/api/org/api-keys/${randomUUID()}/revoke`],
      ['GET', `/api/org/api-keys/${randomUUID()}/audit`],
    ] as const) {
      const r = await w.t.req(method, url, {
        cookie: m.cookie,
        headers: h,
        body:
          method === 'POST' ? { name: 'm', scopes: ['board:read'], projectIds: [w.projectId] } : undefined,
      });
      expect(r.status).toBe(403);
    }
  });

  it('the organization audit export carries key lifecycle events, operator actions and request rows', async () => {
    const { key, secret } = await mint(['cards:comment']);
    const card = await w.card({ title: 'Export' });
    await comment(secret, card.id, 'x');
    await api(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'nope' });
    const r = await w.t.req('GET', '/api/org/audit/export?format=json', {
      cookie: w.owner.cookie,
      headers: { 'x-aom-org': orgId },
    });
    expect(r.status).toBe(200);
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    expect(text).not.toContain(secret);
    const rows = (typeof r.body === 'string' ? JSON.parse(r.body) : r.body) as any[];
    const mine = rows.filter((x) => JSON.stringify(x).includes(key.id));
    expect(mine.map((x) => x.type)).toEqual(expect.arrayContaining(['OrgApiKeyCreated', 'ApiKeyRequest']));
    expect(mine.some((x) => x.type === 'OrgApiKeyRefused')).toBe(true);
    expect(rows.some((x) => x.type === 'ThreadMessagePosted')).toBe(false);
    expect(rows.some((x) => x.actor_name === `api-key:${key.name}`)).toBe(true);
  });

  it('the operator user is refused by every sign-in, device, factor and invitation entry point', async () => {
    const { key } = await mint(['board:read']);
    const ctx = w.t.app.ctx;
    const opId = (await q('SELECT operator_user_id FROM org_api_keys WHERE id=$1', [key.id]))[0]
      ?.operator_user_id as string;
    const { sessionOfUser, createSession } = await import('../src/auth/sessions.ts');
    const s = await sessionOfUser(ctx, opId);
    expect(s.user.kind).toBe('operator');
    const { registrationOptions, addPasskey } = await import('../src/commands/passkeys.ts');
    const { beginEnrollment } = await import('../src/auth/two-factor.ts');
    const { createPairing } = await import('../src/commands/device-pairing.ts');
    const { acceptInvitationExisting } = await import('../src/commands/invitations.ts');
    const { addSubscription } = await import('../src/push/sender.ts');
    const { requestPasswordReset } = await import('../src/commands/password-reset.ts');
    const calls: Array<() => Promise<unknown>> = [
      () => registrationOptions(ctx, s.user, randomUUID()),
      () => addPasskey(ctx, s.user, randomUUID(), {} as never),
      () => beginEnrollment(ctx, s.user),
      () => createPairing(ctx, s),
      () => acceptInvitationExisting(ctx, s, 'x', {}),
      () =>
        addSubscription(ctx, opId, {
          endpoint: 'https://push.invalid/x',
          p256dh: 'a',
          auth: 'b',
          label: 'x',
        }),
      () => createSession(ctx, opId, { ip: '127.0.0.1', userAgent: 'test' }, 'password'),
    ];
    for (const c of calls)
      await expect(c()).rejects.toMatchObject({
        status: expect.toSatisfy((n: number) => n === 401 || n === 403),
      });
    const before = (await q('SELECT count(*)::int AS n FROM password_resets WHERE user_id=$1', [opId]))[0]?.n;
    await requestPasswordReset(ctx, s.user.email, '127.0.0.1');
    expect((await q('SELECT count(*)::int AS n FROM password_resets WHERE user_id=$1', [opId]))[0]?.n).toBe(
      before,
    );
  });

  it('never writes the secret to the database, the events, the audit rows or the logs', async () => {
    const { key, secret } = await mint(['cards:comment', 'backlog:write']);
    const card = await w.card({ title: 'Secret hunt' });
    await comment(secret, card.id, 'hi');
    await api(secret, 'GET', '/api/v1/me');
    await api(`${secret}x`, 'GET', '/api/v1/me');
    const dump = async (table: string) => JSON.stringify(await q(`SELECT * FROM ${table}`));
    for (const t of ['org_api_keys', 'org_api_log', 'events', 'thread_messages', 'users'])
      expect(await dump(t), t).not.toContain(secret);
    expect(logs.join('\n')).not.toContain(secret);
    expect(logs.join('\n')).not.toContain(secret.slice(4));
    expect(key.id).toBeTruthy();
  });
});
