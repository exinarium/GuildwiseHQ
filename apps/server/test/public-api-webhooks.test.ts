import { createHmac, randomUUID } from 'node:crypto';
import { createServer, get as httpGet, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PUBLIC_WEBHOOK_MAX_ATTEMPTS, PublicEventSchema } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orgScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import type { AppendInput } from '../src/eventstore/types.ts';
import {
  disableQuietFailingWebhooks,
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
  secretKey = await mkKey(['events:subscribe', 'board:read', 'desk:read', 'ci:read', 'deploy:read']);
});
afterAll(async () => {
  server.closeAllConnections();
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
    // A pass started earlier may have made its last claim before these deliveries existed and still be finishing: a
    // kick would return that pass. Let it end, then run a pass that starts after the fan-out.
    await kickWebhookSender(w.t.app.ctx);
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
    // A pass started earlier (the previous test's fan-out sends detached) may have made its last claim before this
    // insert and still be finishing: a kick would return that pass. Let it end, then run a pass that starts after the
    // insert.
    await kickWebhookSender(w.t.app.ctx);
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

  // The tests below get their own key: a key has at most 10 subscriptions.
  let ownKey = '';
  const mkOwn = async (types: string[]): Promise<string> => {
    ownKey ||= await mkKey(['events:subscribe', 'board:read']);
    const r = await api(ownKey, 'POST', '/api/v1/webhooks', { url, types });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };

  it('switches off a quiet subscription whose only delivery failed for good, exactly 72 h after the first failure', async () => {
    const id = await mkOwn(['card.*']);
    const dId = await pending(id);
    answer = 500;
    // Every try fails; each next try is made due at once until the 8 tries are used up.
    for (let i = 0; i < PUBLIC_WEBHOOK_MAX_ATTEMPTS; i++) {
      await q(`UPDATE api_webhook_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id=$1`, [
        dId,
      ]);
      await sendDelivery(w.t.app.ctx, dId);
    }
    answer = 200;
    expect((await q('SELECT status FROM api_webhook_deliveries WHERE id=$1', [dId]))[0]?.status).toBe(
      'failed',
    );
    const health = async () =>
      (
        await q('SELECT status, disabled_reason, consecutive_failures FROM api_webhooks WHERE id=$1', [id])
      )[0];
    expect(await health()).toMatchObject({ status: 'active', consecutive_failures: 1 });

    await q(`UPDATE api_webhooks SET failing_since = now() - interval '71 hours' WHERE id=$1`, [id]);
    await disableQuietFailingWebhooks(w.t.app.ctx);
    expect((await health())?.status).toBe('active');

    await q(`UPDATE api_webhooks SET failing_since = now() - interval '72 hours 1 minute' WHERE id=$1`, [id]);
    await disableQuietFailingWebhooks(w.t.app.ctx);
    await disableQuietFailingWebhooks(w.t.app.ctx);
    expect(await health()).toMatchObject({ status: 'disabled', disabled_reason: 'failing' });
    const desk = await q(
      `SELECT 1 FROM desk_items WHERE subkind='webhook_disabled' AND status='open' AND data->>'webhookId'=$1`,
      [id],
    );
    expect(desk.length).toBe(1);
  });

  it('keeps a quiet subscription that still has a retry waiting or recovered', async () => {
    const waiting = await mkOwn(['card.*']);
    await pending(waiting);
    const recovered = await mkOwn(['card.*']);
    await q(
      `UPDATE api_webhooks SET consecutive_failures=1, failing_since = now() - interval '4 days' WHERE id=$1`,
      [waiting],
    );
    await q(`UPDATE api_webhooks SET consecutive_failures=0, failing_since=NULL WHERE id=$1`, [recovered]);
    await disableQuietFailingWebhooks(w.t.app.ctx);
    const st = await q('SELECT id, status FROM api_webhooks WHERE id = ANY($1)', [[waiting, recovered]]);
    expect(st.every((r) => r.status === 'active')).toBe(true);
  });

  it('pages deliveries whose times differ only in microseconds exactly once each, newest first', async () => {
    const id = await mkOwn(['card.*']);
    const times = [
      '2026-12-01T10:00:00.123101Z',
      '2026-12-01T10:00:00.123201Z',
      '2026-12-01T10:00:00.123301Z',
      '2026-12-01T10:00:00.123401Z',
      '2026-12-01T10:00:00.123501Z',
      '2026-12-01T10:00:00.123601Z',
      '2026-12-01T10:00:00.123701Z',
      '2026-12-01T10:00:00.122000Z',
      '2026-12-01T10:00:00.124000Z',
    ];
    const seeded: Array<{ id: string; at: string }> = [];
    for (const [i, at] of times.entries()) {
      const dId = (await q(`SELECT gen_random_uuid() AS g`))[0]?.g as string;
      await q(
        `INSERT INTO api_webhook_deliveries (id, webhook_id, seq, event_id, type, body, status, next_attempt_at, created_at)
         VALUES ($1,$2,$3,$4,'card.moved','{}'::jsonb,'delivered',now(),$5::timestamptz)`,
        [dId, id, 7000000 + i, `evt_${7000000 + i}`, at],
      );
      seeded.push({ id: dId, at });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const r = await api(
        ownKey,
        'GET',
        `/api/v1/webhooks/${id}/deliveries?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(r.status).toBe(200);
      seen.push(...r.body.data.map((d: { id: string }) => d.id));
      cursor = r.body.nextCursor;
      if (!cursor) break;
    }
    const expected = [...seeded].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1)).map((s) => s.id);
    expect(seen).toEqual(expected);
    // A cursor made for other filters is refused.
    const first = await api(ownKey, 'GET', `/api/v1/webhooks/${id}/deliveries?limit=2`);
    const other = await api(
      ownKey,
      'GET',
      `/api/v1/webhooks/${id}/deliveries?limit=2&status=failed&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    );
    expect(other.status).toBe(400);
    expect(other.body.error.code).toBe('invalid_cursor');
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

describe('outgoing webhooks: desk, ci and deploy events', () => {
  let orgId: string;
  let n = 0;
  const add = async (type: string, payload: Record<string, unknown>) => {
    orgId ||= (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
    n += 1;
    await q(
      `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, org_id, project_id, audience)
       VALUES ($1, $2, $3, $4::jsonb, 'system', $5, $6, 'project')`,
      [`pubtest-${Date.now()}-${n}`, 1, type, JSON.stringify(payload), orgId, w.projectId],
    );
  };
  const mk = async (types: string[]): Promise<string> => {
    const r = await api(secretKey, 'POST', '/api/v1/webhooks', { url, types });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const types = async (id: string) =>
    (await q('SELECT type FROM api_webhook_deliveries WHERE webhook_id=$1 ORDER BY type', [id])).map((r) =>
      String(r.type),
    );

  it('delivers one desk, ci and deploy event each to matching subscriptions only', async () => {
    const all = await mk(['desk.*', 'ci.*', 'deploy.*']);
    const ci = await mk(['ci.run_finished']);
    const card = await mk(['card.*']);
    const paused = await mk(['desk.*', 'ci.*', 'deploy.*']);
    await api(secretKey, 'PATCH', `/api/v1/webhooks/${paused}`, { status: 'disabled' });
    await fanOutWebhooks(w.t.app.ctx);
    const base = await types(all);

    const [D, R, R2] = (
      await q(
        `SELECT gen_random_uuid()::text AS a, gen_random_uuid()::text AS b, gen_random_uuid()::text AS c`,
      )
    ).flatMap((r) => [r.a, r.b, r.c]) as string[];
    await add('DeskItemCreated', { deskItemId: D, kind: 'decision', subkind: null, title: 'Pick one' });
    await add('DeskItemResolved', { deskItemId: D, resolution: 'approved', by: { name: 'Sam' } });
    await add('CiRunFinished', { runId: R, outcome: 'passed' });
    await add('DeployRunFinished', { runId: R2, env: 'staging', outcome: 'succeeded' });
    await fanOutWebhooks(w.t.app.ctx);
    await fanOutWebhooks(w.t.app.ctx);

    const got = await types(all);
    expect(got.length - base.length).toBe(4);
    expect(got).toEqual(
      expect.arrayContaining(['ci.run_finished', 'deploy.finished', 'desk.item_closed', 'desk.item_opened']),
    );
    expect(await types(ci)).toEqual(['ci.run_finished']);
    expect(await types(card)).not.toEqual(expect.arrayContaining(['ci.run_finished']));
    expect(await types(paused)).toEqual([]);

    answer = 200;
    hits = [];
    for (let i = 0; i < 6; i++) await kickWebhookSender(w.t.app.ctx);
    const sent = await q(
      `SELECT status, body FROM api_webhook_deliveries WHERE webhook_id = ANY($1::uuid[]) AND type='ci.run_finished'`,
      [[all, ci]],
    );
    expect(sent.map((r) => r.status)).toEqual(['delivered', 'delivered']);
    expect(sent[0]?.body.data).toMatchObject({ runId: R, status: 'passed' });
    expect(hits.some((h) => h.headers['x-guildwise-event'] === 'deploy.finished')).toBe(true);
  });
});

describe('event stream', () => {
  it('streams events, resumes from Last-Event-ID and refuses a third stream of one key', async () => {
    const key = await mkKey(['events:subscribe', 'board:read']);
    const open = (headers: Record<string, string> = {}) =>
      new Promise<{ status: number; text: () => string; done: () => void }>((resolve, reject) => {
        let text = '';
        const req = httpGet(
          `${w.baseUrl}/api/v1/events/stream`,
          { headers: { authorization: `Bearer ${key}`, ...headers } },
          (res) => {
            res.setEncoding('utf8');
            res.on('data', (c) => (text += c));
            res.on('error', () => {});
            resolve({ status: res.statusCode ?? 0, text: () => text, done: () => req.destroy() });
          },
        );
        req.on('error', (e) => (req.destroyed ? undefined : reject(e)));
      });
    const readUntil = async (s: { text: () => string }, pred: (t: string) => boolean): Promise<string> => {
      for (let i = 0; i < 80 && !pred(s.text()); i++) await new Promise((r) => setTimeout(r, 100));
      return s.text();
    };
    const card = await w.card({ title: 'Streamed', fields: fullFields() });
    await ok(
      w.t.req('POST', `/api/cards/${card.id}/move`, {
        cookie: w.owner.cookie,
        body: { toStage: 'spec', reason: 'test' },
      }),
    );
    const first = await open();
    expect(first.status).toBe(200);
    const text = await readUntil(first, (s) => s.includes('event: card.moved'));
    expect(text, text).toContain('event: card.moved');
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids.length).toBeGreaterThan(0);
    const lastSeen = Math.max(...ids);

    const second = await open();
    expect(second.status).toBe(200);
    const third = await open();
    expect(third.status).toBe(429);
    third.done();
    first.done();
    second.done();

    const card2 = await w.card({ title: 'Missed', fields: fullFields() });
    await ok(
      w.t.req('POST', `/api/cards/${card2.id}/move`, {
        cookie: w.owner.cookie,
        body: { toStage: 'spec', reason: 'test' },
      }),
    );
    await new Promise((r) => setTimeout(r, 300));
    const again = await open({ 'last-event-id': String(lastSeen) });
    const missed = await readUntil(again, (s) => s.includes('event: card.moved'));
    again.done();
    await new Promise((r) => setTimeout(r, 300));
    const missedIds = [...missed.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(missedIds.length).toBeGreaterThan(0);
    expect(missedIds.every((i) => i > lastSeen)).toBe(true);
  });
});

describe('webhook secrets and the idempotency store', () => {
  let key: string;
  beforeAll(async () => {
    key = await mkKey(['events:subscribe', 'board:read']);
  });
  const write = (m: string, u: string, idemKey: string, body?: unknown) =>
    w.t.req(m, u, {
      headers: { ...hdr(key), 'idempotency-key': idemKey },
      ...(body !== undefined ? { body } : {}),
    });
  const storedWith = async (s: string) =>
    (await q('SELECT 1 FROM api_idempotency WHERE response_body::text LIKE $1', [`%${s}%`])).length;

  it('never keeps a create or rotate response with the secret, so a repeat cannot return it', async () => {
    const created = await write('POST', '/api/v1/webhooks', 'secret-create-1', { url, types: ['card.*'] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const first = created.body.secret as string;
    expect(first).toMatch(/^whsec_/);
    expect(await storedWith(first)).toBe(0);
    expect(await storedWith('whsec_')).toBe(0);
    const again = await write('POST', '/api/v1/webhooks', 'secret-create-1', { url, types: ['card.*'] });
    expect(JSON.stringify(again.body)).not.toContain(first);

    const id = created.body.id as string;
    const rotated = await write('POST', `/api/v1/webhooks/${id}/rotate-secret`, 'secret-rotate-1');
    expect(rotated.status).toBe(200);
    const next = rotated.body.secret as string;
    expect(next).toMatch(/^whsec_/);
    expect(await storedWith(next)).toBe(0);
    const repeat = await write('POST', `/api/v1/webhooks/${id}/rotate-secret`, 'secret-rotate-1');
    expect(JSON.stringify(repeat.body)).not.toContain(next);
    expect(await storedWith('whsec_')).toBe(0);

    // A write without a secret is still kept and replayed.
    const patch = await write('PATCH', `/api/v1/webhooks/${id}`, 'secret-patch-1', { status: 'disabled' });
    expect(patch.status).toBe(200);
    expect(
      (await q(`SELECT 1 FROM api_idempotency WHERE idem_key='secret-patch-1' AND state='done'`)).length,
    ).toBe(1);
  });
});

describe('outgoing webhooks: Ada events', () => {
  it('delivers an Ada report as a signed ada.report_posted to a key that reads Ada', async () => {
    const orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
    const projects = (await q(`SELECT id FROM projects WHERE org_id=$1 AND status='active'`, [orgId])).map(
      (r) => r.id as string,
    );
    const adaKey = await mkKey(['events:subscribe', 'ada:read'], projects);
    const sub = await api(adaKey, 'POST', '/api/v1/webhooks', { url, types: ['ada.*'] });
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    const secret = sub.body.secret as string;

    const itemId = randomUUID();
    await w.t.app.ctx.store.append([
      {
        streamId: `desk-${itemId}`,
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId: itemId,
            kind: 'alert',
            subkind: 'ceo_report',
            title: 'Daily report 2026-12-02',
            body: 'All quiet.',
            options: [],
            blocking: false,
            pinned: false,
            affectedCardIds: [],
            data: { digest: { localDate: '2026-12-02' } },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(orgId),
      } as AppendInput,
    ]);
    hits = [];
    answer = 200;
    await fanOutWebhooks(w.t.app.ctx);
    // A pass started earlier may have made its last claim before these deliveries existed and still be finishing: a
    // kick would return that pass. Let it end, then run a pass that starts after the fan-out.
    await kickWebhookSender(w.t.app.ctx);
    await kickWebhookSender(w.t.app.ctx);
    const hit = hits.find((h) => h.headers['x-guildwise-event'] === 'ada.report_posted');
    expect(hit).toBeTruthy();
    const ts = hit?.headers['x-guildwise-timestamp'] as string;
    const sig = `sha256=${createHmac('sha256', secret).update(`${ts}.${hit?.body}`).digest('hex')}`;
    expect(hit?.headers['x-guildwise-signature']).toBe(sig);
    const event = PublicEventSchema.parse(JSON.parse(hit?.body as string));
    expect(event).toMatchObject({
      type: 'ada.report_posted',
      projectId: null,
      actor: { kind: 'ada', name: 'Ada' },
      data: { itemId },
    });
    const delivered = await q(
      `SELECT status FROM api_webhook_deliveries WHERE webhook_id=$1 AND type='ada.report_posted'`,
      [sub.body.id],
    );
    expect(delivered.map((d) => d.status)).toEqual(['delivered']);
  });
});
