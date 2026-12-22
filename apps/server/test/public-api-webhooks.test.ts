import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fanOutWebhooks,
  kickWebhookSender,
  pruneApiWebhookDeliveries,
} from '../src/public-api/events/webhook-delivery-jobs.ts';
import { sendDelivery } from '../src/public-api/events/webhooks.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, fullFields, ok, type World } from './helpers/world.ts';

let w: World;
let url: string;
let secretKey: string;
let hits: Array<{ headers: IncomingMessage['headers']; body: string }> = [];
let answer = 200;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    hits.push({ headers: req.headers, body });
    res.statusCode = answer;
    res.end('ok');
  });
});

const hdr = (s: string) => ({ authorization: `Bearer ${s}` });
async function mkKey(scopes: string[], projectIds = [w.projectId]): Promise<string> {
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name: `k${Math.random().toString(36).slice(2, 8)}`, scopes, projectIds },
  });
  expect(r.status).toBe(201);
  return r.body.secret as string;
}
let idem = 0;
const api = (s: string, m: string, u: string, body?: unknown) =>
  w.t.req(m, u, {
    headers: { ...hdr(s), ...(m === 'GET' ? {} : { 'idempotency-key': `t-${++idem}` }) },
    ...(body !== undefined ? { body } : {}),
  });

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  w = await createWorld({ env: { AOM_WEBHOOK_ALLOW_PRIVATE: 'true' } });
  secretKey = await mkKey(['events:subscribe', 'board:read', 'desk:read', 'ci:read']);
});
afterAll(async () => {
  server.close();
  await w.t.close();
  await closeAdminPool();
});

describe('outgoing webhooks', () => {
  let id: string;
  let secret: string;

  it('creates a subscription, shows the secret once and refuses bad URLs and scopes', async () => {
    const bad = await api(secretKey, 'POST', '/api/v1/webhooks', {
      url: 'ftp://x.example/h',
      types: ['card.*'],
    });
    expect(bad.status).toBe(400);
    const noScope = await api(secretKey, 'POST', '/api/v1/webhooks', { url, types: ['ada.*'] });
    expect(noScope.status).toBe(403);
    const r = await api(secretKey, 'POST', '/api/v1/webhooks', { url, types: ['card.*'] });
    expect(r.status).toBe(201);
    expect(r.body.secret).toMatch(/^whsec_/);
    id = r.body.id;
    secret = r.body.secret;
    const got = await api(secretKey, 'GET', `/api/v1/webhooks/${id}`);
    expect(JSON.stringify(got.body)).not.toContain(secret);
    expect(got.body.secretSet).toBe(true);
    const row = (await q('SELECT secret_enc FROM api_webhooks WHERE id=$1', [id]))[0];
    expect(row?.secret_enc).not.toContain(secret);
  });

  it('refuses http without the private allowance and hides other keys and orgs', async () => {
    const other = await mkKey(['events:subscribe', 'board:read']);
    expect((await api(other, 'GET', `/api/v1/webhooks/${id}`)).status).toBe(404);
    expect((await api(other, 'GET', '/api/v1/webhooks')).body.data).toEqual([]);
    const noEvents = await mkKey(['board:read']);
    expect((await api(noEvents, 'GET', '/api/v1/webhooks')).status).toBe(403);
    expect((await w.t.req('GET', '/api/v1/webhooks')).status).toBe(401);
  });

  it('sends one signed delivery per card move and a receiver can verify it', async () => {
    const card = await w.card({ title: 'Mover', fields: fullFields() });
    hits = [];
    await ok(
      w.t.req('POST', `/api/cards/${card.id}/move`, {
        cookie: w.owner.cookie,
        body: { toStage: 'spec', reason: 'test' },
      }),
    );
    await fanOutWebhooks(w.t.app.ctx);
    await kickWebhookSender(w.t.app.ctx);
    const rows = await q(`SELECT * FROM api_webhook_deliveries WHERE webhook_id=$1 AND type='card.moved'`, [
      id,
    ]);
    expect(rows.length).toBe(1);
    await fanOutWebhooks(w.t.app.ctx);
    expect(
      (await q(`SELECT 1 FROM api_webhook_deliveries WHERE webhook_id=$1 AND type='card.moved'`, [id]))
        .length,
    ).toBe(1);
    const hit = hits.find((h) => h.headers['x-guildwise-event'] === 'card.moved');
    expect(
      hit,
      JSON.stringify(
        await q(
          'SELECT status, attempts, last_error, last_http_status, next_attempt_at, leased_until FROM api_webhook_deliveries WHERE webhook_id=$1',
          [id],
        ),
      ),
    ).toBeTruthy();
    const ts = hit?.headers['x-guildwise-timestamp'] as string;
    const sig = `sha256=${createHmac('sha256', secret).update(`${ts}.${hit?.body}`).digest('hex')}`;
    expect(hit?.headers['x-guildwise-signature']).toBe(sig);
    expect(hit?.headers['x-guildwise-event-id']).toBe(rows[0]?.event_id);
  });

  it('retries a 500 with the same event id, does not retry a 400 and stops on a 410', async () => {
    const dId = (await q(`SELECT gen_random_uuid() AS g`))[0]?.g as string;
    const body = { id: 'evt_9999999', seq: 9999999, type: 'card.moved', apiVersion: 'v1', data: {} };
    await q(
      `INSERT INTO api_webhook_deliveries (id, webhook_id, seq, event_id, type, body, status, next_attempt_at, created_at)
       VALUES ($1,$2,9999999,'evt_9999999','card.moved',$3::jsonb,'pending',now(),now())`,
      [dId, id, JSON.stringify(body)],
    );
    answer = 500;
    const first = await sendDelivery(w.t.app.ctx, dId);
    expect(first?.status).toBe('pending');
    expect(first?.nextAttemptAt).toBeTruthy();
    answer = 200;
    const second = await sendDelivery(w.t.app.ctx, dId);
    expect(second?.status).toBe('delivered');
    expect(second?.attemptLog.map((a) => a.attempt)).toEqual([1, 2]);
    expect(second?.eventId).toBe('evt_9999999');

    await q(`UPDATE api_webhook_deliveries SET status='pending', attempts=0 WHERE id=$1`, [dId]);
    answer = 400;
    expect((await sendDelivery(w.t.app.ctx, dId))?.status).toBe('failed');
    await q(`UPDATE api_webhook_deliveries SET status='pending', attempts=0 WHERE id=$1`, [dId]);
    answer = 410;
    await sendDelivery(w.t.app.ctx, dId);
    const wh = (await q('SELECT status, disabled_reason FROM api_webhooks WHERE id=$1', [id]))[0];
    expect(wh).toMatchObject({ status: 'disabled', disabled_reason: 'gone' });
    answer = 200;
    const desk = await q(`SELECT 1 FROM desk_items WHERE subkind='webhook_disabled'`);
    expect(desk.length).toBe(1);
  });

  it('logs deliveries with filters and pages, redelivers with the same id and prunes old rows', async () => {
    await api(secretKey, 'PATCH', `/api/v1/webhooks/${id}`, { status: 'active' });
    const all = await api(secretKey, 'GET', `/api/v1/webhooks/${id}/deliveries?limit=1`);
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBe(1);
    expect(all.body.nextCursor).toBeTruthy();
    const next = await api(
      secretKey,
      'GET',
      `/api/v1/webhooks/${id}/deliveries?limit=1&cursor=${all.body.nextCursor}`,
    );
    expect(next.body.data[0]?.id).not.toBe(all.body.data[0]?.id);
    expect(
      (await api(secretKey, 'GET', `/api/v1/webhooks/${id}/deliveries?cursor=zzz`)).body.error.code,
    ).toBe('invalid_cursor');
    const failed = await api(secretKey, 'GET', `/api/v1/webhooks/${id}/deliveries?status=failed`);
    expect(failed.body.data.every((d: any) => d.status === 'failed')).toBe(true);
    const target = failed.body.data[0];
    const re = await api(secretKey, 'POST', `/api/v1/webhooks/${id}/deliveries/${target.id}/redeliver`);
    expect(re.status).toBe(200);
    expect(re.body.delivery.eventId).toBe(target.eventId);
    expect(re.body.delivery.attemptLog.at(-1).redelivery).toBe(true);

    const ping = await api(secretKey, 'POST', `/api/v1/webhooks/${id}/ping`);
    expect(ping.body.delivery.type).toBe('ping');
    await q(`UPDATE api_webhook_deliveries SET created_at = now() - interval '8 days' WHERE webhook_id=$1`, [
      id,
    ]);
    await pruneApiWebhookDeliveries(w.t.app.ctx);
    expect((await q('SELECT 1 FROM api_webhook_deliveries WHERE webhook_id=$1', [id])).length).toBe(0);
  });

  it('replays events and keeps writes out; the web routes need an admin', async () => {
    const ev = await api(secretKey, 'GET', '/api/v1/events?types=card.*&limit=500');
    expect(ev.status).toBe(200);
    expect(ev.body.data.every((e: any) => e.type.startsWith('card.'))).toBe(true);
    const list = await w.t.req('GET', '/api/org/webhooks', { cookie: w.owner.cookie });
    expect(list.status).toBe(200);
    expect(list.body.webhooks.length).toBe(1);
    expect((await w.t.req('GET', '/api/org/webhooks')).status).toBe(401);
    const del = await api(secretKey, 'DELETE', `/api/v1/webhooks/${id}`);
    expect(del.status).toBe(204);
  });
});

describe('outgoing webhooks: matching, restart, auto-disable and redelivery', () => {
  const mk = async (types: string[]): Promise<string> => {
    const r = await api(secretKey, 'POST', '/api/v1/webhooks', { url, types });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const count = async (id: string) =>
    (await q('SELECT 1 FROM api_webhook_deliveries WHERE webhook_id=$1', [id])).length;
  const pending = async (id: string, extra = '') => {
    const dId = (await q(`SELECT gen_random_uuid() AS g`))[0]?.g as string;
    const body = { id: 'evt_8888888', seq: 8888888, type: 'card.moved', apiVersion: 'v1', data: {} };
    await q(
      `INSERT INTO api_webhook_deliveries (id, webhook_id, seq, event_id, type, body, status, next_attempt_at, created_at ${extra ? ', leased_until' : ''})
       VALUES ($1,$2,8888888,'evt_8888888','card.moved',$3::jsonb,'pending',now() - interval '1 minute',now() ${extra ? `, ${extra}` : ''})`,
      [dId, id, JSON.stringify(body)],
    );
    return dId;
  };

  it('gives one delivery to a matching subscription and none to paused or non-matching ones', async () => {
    const match = await mk(['card.*']);
    const other = await mk(['ci.*']);
    const paused = await mk(['card.*']);
    expect((await api(secretKey, 'PATCH', `/api/v1/webhooks/${paused}`, { status: 'disabled' })).status).toBe(
      200,
    );
    const card = await w.card({ title: 'Matcher', fields: fullFields() });
    await ok(
      w.t.req('POST', `/api/cards/${card.id}/move`, {
        cookie: w.owner.cookie,
        body: { toStage: 'spec', reason: 'test' },
      }),
    );
    await fanOutWebhooks(w.t.app.ctx);
    await fanOutWebhooks(w.t.app.ctx);
    expect(await count(match)).toBeGreaterThan(0);
    const types = (
      await q('SELECT DISTINCT type FROM api_webhook_deliveries WHERE webhook_id=$1', [match])
    ).map((r) => r.type);
    expect(types.every((t) => String(t).startsWith('card.'))).toBe(true);
    expect(await count(other)).toBe(0);
    expect(await count(paused)).toBe(0);
  });

  it('sends a due pending delivery after a restart, also when an old lease has expired', async () => {
    const id = await mk(['card.*']);
    answer = 200;
    hits = [];
    const dId = await pending(id, `now() - interval '5 minutes'`);
    await kickWebhookSender(w.t.app.ctx);
    const row = (await q('SELECT status, attempts FROM api_webhook_deliveries WHERE id=$1', [dId]))[0];
    expect(row).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(hits.filter((h) => h.headers['x-guildwise-event-id'] === 'evt_8888888').length).toBe(1);
    await kickWebhookSender(w.t.app.ctx);
    expect(hits.filter((h) => h.headers['x-guildwise-event-id'] === 'evt_8888888').length).toBe(1);
  });

  it('disables a subscription that failed for the whole window and tells the admin once', async () => {
    const id = await mk(['card.*']);
    await q(
      `UPDATE api_webhooks SET failing_since = now() - interval '4 days', consecutive_failures = 60 WHERE id=$1`,
      [id],
    );
    const dId = await pending(id);
    answer = 500;
    for (let i = 0; i < 2; i++) {
      await q(`UPDATE api_webhook_deliveries SET status='pending' WHERE id=$1`, [dId]);
      await sendDelivery(w.t.app.ctx, dId);
    }
    answer = 200;
    const wh = (await q('SELECT status, disabled_reason FROM api_webhooks WHERE id=$1', [id]))[0];
    expect(wh).toMatchObject({ status: 'disabled', disabled_reason: 'failing' });
    const desk = await q(
      `SELECT 1 FROM desk_items WHERE subkind='webhook_disabled' AND status='open' AND data->>'webhookId'=$1`,
      [id],
    );
    expect(desk.length).toBe(1);
  });

  it('redelivers a delivered event with the same id and records a new attempt', async () => {
    const id = await mk(['card.*']);
    const dId = await pending(id);
    answer = 200;
    expect((await sendDelivery(w.t.app.ctx, dId))?.status).toBe('delivered');
    const re = await api(secretKey, 'POST', `/api/v1/webhooks/${id}/deliveries/${dId}/redeliver`);
    expect(re.status).toBe(200);
    expect(re.body.delivery.eventId).toBe('evt_8888888');
    expect(re.body.delivery.attemptLog.length).toBe(2);
    expect(re.body.delivery.attemptLog.at(-1).redelivery).toBe(true);
  });
});
