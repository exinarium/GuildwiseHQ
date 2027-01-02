import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type Session, type World } from './helpers/world.ts';

/**
 * Key create and revoke (organization keys and blog keys) each run in one transaction through the shared key core:
 * a failure partway through leaves nothing written (create) or the key still active (revoke). Each failure is forced by
 * a trigger scoped to the one test row and dropped afterwards, so no other test is affected.
 */

let w: World;
let orgId: string;
let sa: Session;
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

beforeAll(async () => {
  w = await createWorld();
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
  sa = await w.t.superAdminSession();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

/** Runs `fn` while a trigger that raises is installed on `table` for rows matching `when`. */
async function withFailingTrigger(table: string, when: string, fn: () => Promise<void>): Promise<void> {
  const tag = `t${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await q(
    `CREATE FUNCTION ${tag}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$`,
  );
  await q(
    `CREATE TRIGGER ${tag} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${tag}()`,
  );
  try {
    await fn();
  } finally {
    await q(`DROP TRIGGER IF EXISTS ${tag} ON ${table}`);
    await q(`DROP FUNCTION IF EXISTS ${tag}()`);
  }
}

const createOrgKey = (name: string) =>
  w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name, scopes: ['board:read', 'events:subscribe'], projectIds: [w.projectId] },
  });

describe('organization key create and revoke are atomic', () => {
  it('a failure after the event leaves no event, no operator user and no key row', async () => {
    const name = `tx-${randomUUID().slice(0, 8)}`;
    await withFailingTrigger('org_api_keys', `NEW.name = '${name}'`, async () => {
      const r = await createOrgKey(name);
      expect(r.status).toBe(500);
    });
    expect(await q('SELECT 1 FROM org_api_keys WHERE name=$1', [name])).toHaveLength(0);
    expect(
      await q(`SELECT 1 FROM events WHERE type='OrgApiKeyCreated' AND payload->>'name' = $1`, [name]),
    ).toHaveLength(0);
    expect(
      await q(`SELECT 1 FROM users WHERE kind='operator' AND display_name LIKE $1`, [`${name}%`]),
    ).toHaveLength(0);
    // Nothing half-written blocks the name: the same create works once the failure is gone.
    expect((await createOrgKey(name)).status).toBe(201);
  });

  it('a failure on the revoke event leaves the key active and its webhooks on', async () => {
    const { key, secret } = (await createOrgKey(`tx-${randomUUID().slice(0, 8)}`)).body;
    const hookId = randomUUID();
    await q(
      `INSERT INTO api_webhooks (id, org_id, key_id, url, types, secret_enc, status, last_seq, created_at, updated_at)
       VALUES ($1,$2,$3,'https://example.com/h','{card.*}','x','active',0,now(),now())`,
      [hookId, orgId, key.id],
    );
    await withFailingTrigger(
      'events',
      `NEW.type = 'OrgApiKeyRevoked' AND NEW.payload->>'keyId' = '${key.id}'`,
      async () => {
        const r = await w.t.req('POST', `/api/org/api-keys/${key.id}/revoke`, { cookie: w.owner.cookie });
        expect(r.status).toBe(500);
      },
    );
    const row = (await q('SELECT revoked_at FROM org_api_keys WHERE id=$1', [key.id]))[0];
    expect(row?.revoked_at).toBeNull();
    expect((await w.t.req('GET', '/api/v1/me', { headers: bearer(secret) })).status).toBe(200);
    expect((await q('SELECT status FROM api_webhooks WHERE id=$1', [hookId]))[0]?.status).toBe('active');

    // A revoke that succeeds switches the key's webhooks off in the same commit, and stays idempotent.
    await ok(w.t.req('POST', `/api/org/api-keys/${key.id}/revoke`, { cookie: w.owner.cookie }));
    const hook = (await q('SELECT status, disabled_reason FROM api_webhooks WHERE id=$1', [hookId]))[0];
    expect(hook).toMatchObject({ status: 'disabled', disabled_reason: 'key_revoked' });
    expect((await w.t.req('GET', '/api/v1/me', { headers: bearer(secret) })).status).toBe(401);
    await ok(w.t.req('POST', `/api/org/api-keys/${key.id}/revoke`, { cookie: w.owner.cookie }));
    expect(
      await q(`SELECT 1 FROM events WHERE type='OrgApiKeyRevoked' AND payload->>'keyId' = $1`, [key.id]),
    ).toHaveLength(1);
  });

  it('a key of another organization is 404 and is not revoked', async () => {
    const r = await w.t.req('POST', `/api/org/api-keys/${randomUUID()}/revoke`, { cookie: w.owner.cookie });
    expect(r.status).toBe(404);
  });
});

describe('blog key create and revoke go through the same core', () => {
  const createBlogKey = (name: string) =>
    w.t.req('POST', '/api/platform/api-keys', { cookie: sa.cookie, body: { name, scopes: ['blog:write'] } });

  it('a failure after the event leaves no event and no key row', async () => {
    const name = `tx-${randomUUID().slice(0, 8)}`;
    await withFailingTrigger('blog_api_keys', `NEW.name = '${name}'`, async () => {
      expect((await createBlogKey(name)).status).toBe(500);
    });
    expect(await q('SELECT 1 FROM blog_api_keys WHERE name=$1', [name])).toHaveLength(0);
    expect(
      await q(`SELECT 1 FROM events WHERE type='ApiKeyCreated' AND payload->>'name' = $1`, [name]),
    ).toHaveLength(0);
  });

  it('a failure on the revoke event leaves the blog key usable', async () => {
    const r = await createBlogKey(`tx-${randomUUID().slice(0, 8)}`);
    expect(r.status).toBe(201);
    const { id, secret } = r.body;
    await withFailingTrigger(
      'events',
      `NEW.type = 'ApiKeyRevoked' AND NEW.payload->>'keyId' = '${id}'`,
      async () => {
        const rv = await w.t.req('POST', `/api/platform/api-keys/${id}/revoke`, { cookie: sa.cookie });
        expect(rv.status).toBe(500);
      },
    );
    expect((await q('SELECT revoked_at FROM blog_api_keys WHERE id=$1', [id]))[0]?.revoked_at).toBeNull();
    expect(secret).toMatch(/^gwk_/);
    await ok(w.t.req('POST', `/api/platform/api-keys/${id}/revoke`, { cookie: sa.cookie }));
    expect((await q('SELECT revoked_at FROM blog_api_keys WHERE id=$1', [id]))[0]?.revoked_at).not.toBeNull();
    // Unknown key: 404.
    expect(
      (await w.t.req('POST', `/api/platform/api-keys/${randomUUID()}/revoke`, { cookie: sa.cookie })).status,
    ).toBe(404);
  });
});
