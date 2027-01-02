import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { operatorNamesOf } from '../src/commands/org-key-actions.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * The operator of a key has one public name, `api-key:<key name>`, in every Public API field that names it: `/me`, the
 * key list, the key audit, event actors, the backlog source, thread authors. The web keeps its display name.
 */

let w: World;
let key: { id: string; name: string };
let secret: string;
const send = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, {
    headers: {
      authorization: `Bearer ${secret}`,
      ...(method === 'GET' ? {} : { 'idempotency-key': randomUUID() }),
    },
    ...(body !== undefined ? { body } : {}),
  });

beforeAll(async () => {
  w = await createWorld();
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: {
      name: `op-${Math.random().toString(36).slice(2, 8)}`,
      scopes: [
        'board:read',
        'cards:write',
        'cards:comment',
        'backlog:read',
        'backlog:write',
        'events:subscribe',
      ],
      projectIds: [w.projectId],
    },
  });
  expect(r.status).toBe(201);
  key = r.body.key;
  secret = r.body.secret;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

describe('one operator name', () => {
  it('names the operator api-key:<name> in every public field, and the web keeps its display name', async () => {
    const name = `api-key:${key.name}`;
    expect((await ok(send('GET', '/api/v1/me'))).operator.name).toBe(name);
    const keys = await ok(w.t.req('GET', '/api/org/api-keys', { cookie: w.owner.cookie }));
    expect(keys.keys.find((k: any) => k.id === key.id).operator).toBe(name);

    // A card and a comment by the key: the thread names the author by the public name.
    const card = await send('POST', '/api/v1/cards', { projectId: w.projectId, title: 'By the key' });
    expect(card.status).toBe(201);
    const comment = await send('POST', `/api/v1/cards/${card.body.card.id}/comments`, { body: 'hello' });
    expect(comment.status).toBe(201);
    expect(comment.body.authorName).toBe(name);
    const thread = await ok(send('GET', `/api/v1/cards/${card.body.card.id}/thread`));
    expect(thread.data.find((m: any) => m.id === comment.body.id).authorName).toBe(name);

    // The backlog source.
    const item = await send('POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'From the key' });
    expect(item.status).toBe(201);
    const list = await ok(send('GET', `/api/v1/projects/${w.projectId}/backlog?limit=200`));
    expect(list.data.find((i: any) => i.id === item.body.id).source.operatorName).toBe(name);

    // The event feed: every actor of kind key carries the public name.
    const ev = await ok(send('GET', '/api/v1/events?limit=500'));
    const byKey = ev.data.filter((e: any) => e.actor?.kind === 'key');
    expect(byKey.length).toBeGreaterThan(0);
    for (const e of byKey) expect(e.actor.name).toBe(name);

    // The key audit.
    const audit = await ok(w.t.req('GET', `/api/org/api-keys/${key.id}/audit`, { cookie: w.owner.cookie }));
    expect(JSON.stringify(audit)).not.toContain('(API key)');

    // The web's display name is unchanged.
    const u = (
      await q(
        'SELECT u.id, u.display_name FROM org_api_keys k JOIN users u ON u.id = k.operator_user_id WHERE k.id=$1',
        [key.id],
      )
    )[0];
    expect(u?.display_name).toBe(`${key.name} (API key)`);
    expect((await operatorNamesOf(w.t.app.ctx.pool, [u?.id as string])).get(u?.id as string)).toBe(name);
  });
});
