import { randomUUID } from 'node:crypto';
import { BacklogFilter } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionOfUser } from '../src/auth/sessions.ts';
import { assertWriter, listBacklog } from '../src/commands/backlog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { addMember } from './helpers/members.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
let orgId: string;
let seq = 0;
const call = (secret: string, method: string, url: string, body: unknown, idem?: string) =>
  w.t.req(method, url, {
    headers: { authorization: `Bearer ${secret}`, 'idempotency-key': idem ?? `bl-${Date.now()}-${++seq}` },
    body,
  });

beforeAll(async () => {
  w = await createWorld();
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const mint = async (scopes: string[]) => {
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name: `b-${Math.random().toString(36).slice(2, 8)}`, scopes, projectIds: [w.projectId] },
  });
  expect(r.status).toBe(201);
  return r.body as { key: { id: string; name: string }; secret: string };
};
const operatorOfKey = async (keyId: string) =>
  (await q('SELECT operator_user_id FROM org_api_keys WHERE id=$1', [keyId]))[0]?.operator_user_id as string;
const ownerUser = async () => (await sessionOfUser(w.t.app.ctx, w.owner.id)).user;
const webList = async () =>
  (await listBacklog(w.t.app.ctx, await ownerUser(), { projectId: w.projectId }, BacklogFilter.parse({})))
    .items;

describe('backlog writes through the public API', () => {
  it('adds an item (201, Location) that the web Backlog lists, added by the key', async () => {
    const { key, secret } = await mint(['backlog:write']);
    const r = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, {
      title: 'From the API',
      description: 'outside text',
      priority: 'high',
      tags: ['api'],
    });
    expect(r.status).toBe(201);
    expect(r.headers.location).toBe(`/api/v1/backlog/${r.body.id}`);
    expect(r.body).toMatchObject({ title: 'From the API', priority: 'high' });
    const listed = (await webList()).find((i) => i.id === r.body.id);
    expect(listed?.source).toMatchObject({ kind: 'owner', operatorName: `${key.name} (API key)` });
  });

  it('edits, reorders by priority and drops with a reason; a second drop is 409 not_open', async () => {
    const { key, secret } = await mint(['backlog:write']);
    const added = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'Edit me' });
    const id = added.body.id as string;
    const e = await call(secret, 'PATCH', `/api/v1/backlog/${id}`, {
      title: 'Edited',
      tags: ['x'],
      flagged: true,
    });
    expect(e.status).toBe(200);
    expect(e.body).toMatchObject({ title: 'Edited', tags: ['x'], flagged: true });
    const actor = (
      await q(`SELECT actor_id FROM events WHERE type='BacklogItemEdited' AND payload->>'itemId'=$1`, [id])
    )[0]?.actor_id;
    expect(actor).toBe(await operatorOfKey(key.id));

    const p = await call(secret, 'PATCH', `/api/v1/backlog/${id}`, { priority: 'critical' });
    expect(p.status).toBe(200);
    const open = (await webList()).filter((i) => i.status === 'open');
    expect(open[0]?.id).toBe(id);

    const d = await call(secret, 'POST', `/api/v1/backlog/${id}/drop`, { reason: 'no longer needed' });
    expect(d.status).toBe(200);
    expect(d.body.status).toBe('dropped');
    const ev = (
      await q(`SELECT payload FROM events WHERE type='BacklogItemDropped' AND payload->>'itemId'=$1`, [id])
    )[0];
    expect(ev?.payload).toMatchObject({
      reason: 'no longer needed',
      outside: { source: 'api_key', keyId: key.id },
    });
    const again = await call(secret, 'POST', `/api/v1/backlog/${id}/drop`, {});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('not_open');
  });

  it('refuses a key without backlog:write, unknown subjects and fields the API does not take', async () => {
    const none = await mint(['backlog:read']);
    const r = await call(none.secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'x' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('insufficient_scope');
    const { secret } = await mint(['backlog:write']);
    const p = await call(secret, 'POST', `/api/v1/projects/${randomUUID()}/backlog`, { title: 'x' });
    expect(p.status).toBe(404);
    expect(p.body.error.code).toBe('project_not_found');
    const i = await call(secret, 'PATCH', `/api/v1/backlog/${randomUUID()}`, { title: 'x' });
    expect(i.status).toBe(404);
    expect(i.body.error.code).toBe('backlog_item_not_found');
    const f = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, {
      title: 'x',
      flagged: true,
    });
    expect(f.status).toBe(400);
  });

  it('the same Idempotency-Key adds once; another body with it is 422', async () => {
    const { secret } = await mint(['backlog:write']);
    const idem = `add-${randomUUID()}`;
    const title = `Once ${randomUUID().slice(0, 8)}`;
    const a = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title }, idem);
    const b = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title }, idem);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body.id).toBe(a.body.id);
    const c = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'other' }, idem);
    expect(c.status).toBe(422);
    expect((await webList()).filter((i) => i.title === title)).toHaveLength(1);
  });
});

describe('assertWriter', () => {
  it('keeps the Owner/Admin rule for people and re-checks a key writer from the stored rows', async () => {
    const db = w.t.app.ctx.pool;
    const m = await addMember(w, 'blmember');
    await q(
      `INSERT INTO org_members (org_id, user_id, role, status, joined_at) VALUES ($1,$2,'member','active',now())
       ON CONFLICT DO NOTHING`,
      [orgId, m.id],
    );
    const member = (await sessionOfUser(w.t.app.ctx, m.id)).user;
    await expect(assertWriter(db, { kind: 'user', user: member }, orgId)).rejects.toMatchObject({
      status: 403,
    });
    await expect(assertWriter(db, { kind: 'user', user: await ownerUser() }, orgId)).resolves.toBeUndefined();

    const good = await mint(['backlog:write']);
    const operator = (await sessionOfUser(w.t.app.ctx, await operatorOfKey(good.key.id))).user;
    await expect(
      assertWriter(db, { kind: 'api_key', operator, keyId: good.key.id }, orgId),
    ).resolves.toBeUndefined();
    await expect(
      assertWriter(db, { kind: 'api_key', operator, keyId: good.key.id }, randomUUID()),
    ).rejects.toMatchObject({ status: 403 });
    // A person cannot pass as a key writer.
    await expect(
      assertWriter(db, { kind: 'api_key', operator: member, keyId: good.key.id }, orgId),
    ).rejects.toMatchObject({ status: 403 });

    const readOnly = await mint(['backlog:read']);
    const roOperator = (await sessionOfUser(w.t.app.ctx, await operatorOfKey(readOnly.key.id))).user;
    await expect(
      assertWriter(db, { kind: 'api_key', operator: roOperator, keyId: readOnly.key.id }, orgId),
    ).rejects.toMatchObject({ status: 403 });

    await q('UPDATE org_api_keys SET revoked_at=now() WHERE id=$1', [good.key.id]);
    await expect(
      assertWriter(db, { kind: 'api_key', operator, keyId: good.key.id }, orgId),
    ).rejects.toMatchObject({ status: 403 });
  });
});
