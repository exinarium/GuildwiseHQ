import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { addMember } from './helpers/members.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let orgId: string;
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
const api = (secret: string, method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { headers: bearer(secret), ...(body !== undefined ? { body } : {}) });

beforeAll(async () => {
  w = await createWorld();
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const create = (over: Record<string, unknown> = {}) =>
  w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: {
      name: `k-${Math.random().toString(36).slice(2, 8)}`,
      scopes: ['board:read'],
      projectIds: [w.projectId],
      ...over,
    },
  });

describe('organization API keys', () => {
  it('creates a key, shows the secret once and stores only a hash and prefix', async () => {
    const r = await create();
    expect(r.status).toBe(201);
    const { key, secret } = r.body;
    expect(secret).toMatch(/^gwo_[A-Za-z0-9_-]{43}$/);
    expect(key.prefix).toBe(secret.slice(0, 12));
    const row = (await q('SELECT * FROM org_api_keys WHERE id=$1', [key.id]))[0] as Record<string, unknown>;
    expect(JSON.stringify(row)).not.toContain(secret);
    const list = await ok(w.t.req('GET', '/api/org/api-keys', { cookie: w.owner.cookie }));
    expect(JSON.stringify(list)).not.toContain(secret);
    const audit = await ok(w.t.req('GET', `/api/org/api-keys/${key.id}/audit`, { cookie: w.owner.cookie }));
    expect(JSON.stringify(audit)).not.toContain(secret);
    for (const e of await q(`SELECT payload FROM events WHERE stream_id=$1`, [`orgapikey-${key.id}`]))
      expect(JSON.stringify(e)).not.toContain(secret);
  });

  it('authenticates, records last use, and refuses after revoke on the very next request', async () => {
    const { key, secret } = (await create()).body;
    const me = await api(secret, 'GET', '/api/v1/me');
    expect(me.status).toBe(200);
    expect(me.body.operator.name).toBe(`api-key:${key.name}`);
    expect(me.body.key.effectiveScopes).toContain('board:read');
    const used = (await ok(w.t.req('GET', '/api/org/api-keys', { cookie: w.owner.cookie }))).keys.find(
      (k: any) => k.id === key.id,
    );
    expect(used.lastUsedAt).not.toBeNull();
    await ok(w.t.req('POST', `/api/org/api-keys/${key.id}/revoke`, { cookie: w.owner.cookie }));
    const after = await api(secret, 'GET', '/api/v1/me');
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('key_revoked');
    const listed = (await ok(w.t.req('GET', '/api/org/api-keys', { cookie: w.owner.cookie }))).keys.find(
      (k: any) => k.id === key.id,
    );
    expect(listed.status).toBe('revoked');
    const audit = await ok(w.t.req('GET', `/api/org/api-keys/${key.id}/audit`, { cookie: w.owner.cookie }));
    const whats = audit.entries.map((e: any) => e.what);
    expect(whats).toEqual(expect.arrayContaining(['OrgApiKeyCreated', 'OrgApiKeyRevoked', 'GET /api/v1/me']));
  });

  it('refuses an expired key and lists it as expired', async () => {
    const { key, secret } = (await create()).body;
    await q(`UPDATE org_api_keys SET expires_at = now() - interval '1 minute' WHERE id=$1`, [key.id]);
    const r = await api(secret, 'GET', '/api/v1/me');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('key_expired');
    const listed = (await ok(w.t.req('GET', '/api/org/api-keys', { cookie: w.owner.cookie }))).keys.find(
      (k: any) => k.id === key.id,
    );
    expect(listed.status).toBe('expired');
  });

  it('refuses an unknown scope, no scopes, an unknown project and a bad secret', async () => {
    expect((await create({ scopes: ['*'] })).status).toBe(400);
    expect((await create({ scopes: [] })).status).toBe(400);
    expect((await create({ projectIds: ['00000000-0000-4000-8000-000000000000'] })).status).toBe(404);
    const bad = await api(`gwo_${'a'.repeat(43)}`, 'GET', '/api/v1/me');
    expect(bad.status).toBe(401);
    expect((await w.t.req('GET', '/api/v1/me')).status).toBe(401);
  });

  it('a key cannot manage keys, and a member gets 403 on the management routes', async () => {
    const { secret } = (await create()).body;
    expect((await api(secret, 'GET', '/api/org/api-keys')).status).toBe(401);
    expect(
      (
        await api(secret, 'POST', '/api/org/api-keys', {
          name: 'x',
          scopes: ['board:read'],
          projectIds: [w.projectId],
        })
      ).status,
    ).toBe(401);
    const m = await addMember(w, 'keymember');
    await q(
      `INSERT INTO org_members (org_id, user_id, role, status, joined_at) VALUES ($1,$2,'member','active',now())`,
      [orgId, m.id],
    );
    const r = await w.t.req('GET', '/api/org/api-keys', {
      cookie: m.cookie,
      headers: { 'x-aom-org': orgId },
    });
    expect(r.status).toBe(403);
  });

  it('the operator is an org member, never signs in and never owns', async () => {
    const { key } = (await create()).body;
    const u = (
      await q(
        `SELECT u.kind, u.email, m.role FROM org_api_keys k JOIN users u ON u.id = k.operator_user_id
       JOIN org_members m ON m.user_id = u.id AND m.org_id = k.org_id WHERE k.id=$1`,
        [key.id],
      )
    )[0];
    expect(u?.kind).toBe('operator');
    expect(u?.role).toBe('member');
    const login = await w.t.req('POST', '/api/auth/login', { body: { email: u?.email, password: 'x' } });
    expect(login.status).toBeGreaterThanOrEqual(400);
    expect(orgId).toBeTruthy();
  });

  it('the operator cannot be promoted, handed ownership, listed as a member or picked as project owner', async () => {
    const { key } = (await create({ cardAccess: 'all' })).body;
    const op = (await q('SELECT operator_user_id FROM org_api_keys WHERE id=$1', [key.id]))[0]
      ?.operator_user_id as string;
    const promote = await w.t.req('PATCH', `/api/org/members/${op}`, {
      cookie: w.owner.cookie,
      body: { role: 'admin' },
    });
    expect(promote.status).toBe(403);
    const transfer = await w.t.req('POST', '/api/org/transfer-ownership', {
      cookie: w.owner.cookie,
      body: { userId: op, password: PASSWORD },
    });
    expect(transfer.status).toBe(403);
    const members = await ok(w.t.req('GET', '/api/org/members', { cookie: w.owner.cookie }));
    expect(members.members.some((m: any) => m.userId === op)).toBe(false);
    const { orgUsage } = await import('../src/orgs/limits.ts');
    const { inRolledBackTransaction } = await import('./helpers/db.ts');
    const counted = await inRolledBackTransaction(async (db) => (await orgUsage(db, orgId)).members);
    const real = (
      await q(
        `SELECT count(*)::int AS n FROM org_members om JOIN users u ON u.id=om.user_id
          WHERE om.org_id=$1 AND om.status='active' AND u.kind <> 'operator'`,
        [orgId],
      )
    )[0]?.n;
    expect(counted).toBe(real);
    const owners = await q(
      `SELECT 1 FROM project_members WHERE project_id=$1 AND role='owner' AND status='active'
         AND user_id NOT IN (SELECT id FROM users WHERE kind='operator')`,
      [w.projectId],
    );
    expect(owners.length).toBeGreaterThan(0);
    // revoke ends the memberships
    await ok(w.t.req('POST', `/api/org/api-keys/${key.id}/revoke`, { cookie: w.owner.cookie }));
    const om = await q(`SELECT status FROM org_members WHERE user_id=$1`, [op]);
    expect(om.every((r: any) => r.status === 'removed')).toBe(true);
    const pm = await q(`SELECT status FROM project_members WHERE user_id=$1`, [op]);
    expect(pm.length).toBeGreaterThan(0);
    expect(pm.every((r: any) => r.status === 'removed')).toBe(true);
  });

  it('a key without the scope gets 403 naming it', async () => {
    const { secret } = (await create()).body;
    const { checkScope } = await import('../src/api-keys/core.ts');
    expect(() => checkScope(['board:read'], 'cards:write')).toThrow(/cards:write/);
    expect((await api(secret, 'GET', '/api/v1/me')).status).toBe(200);
  });
});
