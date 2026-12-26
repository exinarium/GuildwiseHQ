import { randomUUID } from 'node:crypto';
import { createServer, get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  REPLAY_FLOOR_SQL,
  REPLAY_FLOOR_TTL_MS,
  REPLAY_FLOOR_TX_MAX_MS,
  replayFloorSeq,
} from '../src/public-api/events/replay-floor.ts';
import { closeAdminPool, inRolledBackTransaction, q, TEST_DB_URL } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

const DAY = 86_400_000;
const WINDOW_MS = 7 * DAY;

let w: World;
let key: string;
/** Created before any clock travel: the owner's session expires when the clock moves far forward. */
let streamKey: string;
let hookKey: string;
let url: string;
/** The clock offset before the cases move it; restored after the file so nothing later starts in the future. */
let startOffset = 0;
/** A successful stream connect answers only with the first heartbeat (no event in the window is visible to the key). */
const STREAM_CASE_TIMEOUT_MS = 90_000;
const hook = createServer((_req, res) => {
  res.statusCode = 200;
  res.end('ok');
});

beforeAll(async () => {
  await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
  w = await createWorld({ env: { AOM_WEBHOOK_ALLOW_PRIVATE: 'true' } });
  key = await mkKey(['events:subscribe', 'board:read']);
  streamKey = await mkKey(['events:subscribe', 'board:read']);
  hookKey = await mkKey(['events:subscribe', 'board:read']);
  startOffset = w.t.clock.offsetMs;
});
afterAll(async () => {
  w.t.clock.setOffset(startOffset);
  hook.closeAllConnections();
  hook.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
let idem = 0;

async function mkKey(scopes: string[]): Promise<string> {
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name: `floor-${randomUUID().slice(0, 8)}`, scopes, projectIds: [w.projectId] },
  });
  expect(r.status).toBe(201);
  return r.body.secret as string;
}

/** The floor as the old query computed it, at the current clock. */
async function refFloor(): Promise<number> {
  const cutoff = new Date(w.t.clock.now().getTime() - WINDOW_MS);
  return Number(
    (
      await q<{ s: string }>('SELECT COALESCE(min(seq),0) AS s FROM events WHERE created_at >= $1', [cutoff])
    )[0]?.s,
  );
}

/** Inserts an event with an explicit `created_at` (in the window when it is at or after the cutoff). */
async function addEvent(createdAt: Date): Promise<number> {
  const r = await q<{ seq: string }>(
    `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, audience, created_at)
     VALUES ($1, 1, 'test.floor', '{}'::jsonb, 'system', 'org', $2) RETURNING seq`,
    [`floor-${randomUUID()}`, createdAt],
  );
  return Number(r[0]?.seq);
}

const expireCache = () => w.t.clock.advance(REPLAY_FLOOR_TTL_MS);

type PlanNode = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; Plans?: PlanNode[] };
const allNodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(allNodes)];

describe('replay floor', () => {
  it('finds the floor with an index lookup on a filled events table (no sequential scan)', async () => {
    await inRolledBackTransaction(async (db) => {
      await db.query(
        `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, audience, created_at)
         SELECT 'fill-old-' || g, 1, 'test.fill', '{}'::jsonb, 'system', 'org', now() - interval '10 days'
         FROM generate_series(1, 50000) g`,
      );
      await db.query(
        `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, audience)
         SELECT 'fill-new-' || g, 1, 'test.fill', '{}'::jsonb, 'system', 'org' FROM generate_series(1, 200) g`,
      );
      await db.query('ANALYZE events');
      const cutoff = new Date(Date.now() - WINDOW_MS);
      const floor = Number(
        (await db.query('SELECT min(seq) AS s FROM events WHERE created_at >= $1', [cutoff])).rows[0].s,
      );
      expect(floor).toBeGreaterThan(0);

      const plan = (await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${REPLAY_FLOOR_SQL}`, [floor, cutoff]))
        .rows[0]['QUERY PLAN'][0].Plan as PlanNode;
      const nodes = allNodes(plan);
      expect(nodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'events')).toBe(false);
      expect(nodes.some((n) => n['Index Name'] === 'events_pkey')).toBe(true);

      const row = (await db.query(REPLAY_FLOOR_SQL, [floor, cutoff])).rows[0];
      expect(Number(row.s)).toBe(floor);
    });
  });

  it(
    'runs the floor query at most once per TTL across replay, stream connects and webhook resumes',
    async () => {
      const spy = vi.spyOn(ctx().pool, 'query');
      const floorCalls = () => spy.mock.calls.filter(([text]) => text === REPLAY_FLOOR_SQL).length;
      const stream = () =>
        new Promise<number>((resolve, reject) => {
          const req = httpGet(`${w.baseUrl}/api/v1/events/stream`, { headers: bearer(streamKey) }, (res) => {
            resolve(res.statusCode ?? 0);
            req.destroy();
          });
          req.on('error', (e) => (req.destroyed ? undefined : reject(e)));
        });
      try {
        expireCache();
        for (let i = 0; i < 3; i++)
          expect((await w.t.req('GET', '/api/v1/events', { headers: bearer(key) })).status).toBe(200);
        expect(await stream()).toBe(200);
        expect(floorCalls()).toBe(1);

        expireCache();
        await Promise.all([
          w.t.req('GET', '/api/v1/events', { headers: bearer(key) }),
          w.t.req('GET', '/api/v1/events', { headers: bearer(key) }),
        ]);
        expect(floorCalls()).toBe(2);
      } finally {
        spy.mockRestore();
      }
    },
    STREAM_CASE_TIMEOUT_MS,
  );

  it('returns the same floor as the old min(seq) query for every position of the clock', async () => {
    const start = w.t.clock.now().getTime();
    for (let g = 0; g <= 10; g++) await addEvent(new Date(start - g * DAY));

    for (let day = 0; day < 10; day++) {
      w.t.clock.advance(DAY);
      expect(await replayFloorSeq(ctx())).toBe(await refFloor());
    }

    w.t.clock.advance(30 * DAY);
    expect(await refFloor()).toBe(0);
    expect(await replayFloorSeq(ctx())).toBe(0);

    // A clock that moves back brings the rows back into the window: the state must not keep the old bound.
    w.t.clock.advance(-30 * DAY);
    expireCache();
    expect(await replayFloorSeq(ctx())).toBe(await refFloor());
  });

  it('keeps the floor exact when a row with a lower seq commits after the floor was read', async () => {
    // Bring the clock past every row written so far, so the window holds only the rows this test writes.
    w.t.clock.advance(8 * DAY);
    const at = w.t.clock.now();

    expireCache();
    await replayFloorSeq(ctx()); // a settled head is recorded here

    const open = new pg.Client({ connectionString: TEST_DB_URL });
    await open.connect();
    try {
      await open.query('BEGIN');
      // Allocated after the head above, and still uncommitted.
      const a = await open.query<{ seq: string }>(
        `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, audience, created_at)
         VALUES ($1, 1, 'test.floor', '{}'::jsonb, 'system', 'org', $2) RETURNING seq`,
        [`floor-late-${randomUUID()}`, at],
      );
      const aSeq = Number(a.rows[0]?.seq);
      const bSeq = await addEvent(at);
      expect(bSeq).toBeGreaterThan(aSeq);

      w.t.clock.advance(REPLAY_FLOOR_TX_MAX_MS + 1);
      expect(await replayFloorSeq(ctx())).toBe(bSeq); // the uncommitted row is not visible yet

      await open.query('COMMIT');
      expireCache();
      const floor = await replayFloorSeq(ctx());
      expect(floor).toBe(aSeq);
      expect(floor).toBe(await refFloor());
    } finally {
      await open.end();
    }
  });

  it('refuses a cursor below the floor and lets one at or just below it through (replay)', async () => {
    expireCache();
    const floor = await refFloor();
    expect(floor).toBeGreaterThan(2);
    const get = (after?: number) =>
      w.t.req('GET', `/api/v1/events${after === undefined ? '' : `?after=${after}`}`, {
        headers: bearer(key),
      });

    expireCache();
    expect((await get(floor)).status).toBe(200);
    expect((await get(floor - 1)).status).toBe(200);
    const gone = await get(floor - 2);
    expect(gone.status).toBe(410);
    expect(JSON.stringify(gone.body)).toContain('replay_window_passed');
    expect(JSON.stringify(gone.body)).toContain(`"oldestSeq":${floor}`);
    expect((await get()).status).toBe(200);
  });

  it(
    'applies the same rule to a stream connect (Last-Event-ID)',
    async () => {
      const connect = (lastEventId: string) =>
        new Promise<number>((resolve, reject) => {
          const req = httpGet(
            `${w.baseUrl}/api/v1/events/stream`,
            { headers: { ...bearer(streamKey), 'last-event-id': lastEventId } },
            (res) => {
              resolve(res.statusCode ?? 0);
              req.destroy();
            },
          );
          req.on('error', (e) => (req.destroyed ? undefined : reject(e)));
        });
      expireCache();
      const floor = await refFloor();
      expect(await connect(String(floor - 2))).toBe(410);
      expect(await connect(String(floor - 1))).toBe(200);
    },
    STREAM_CASE_TIMEOUT_MS,
  );

  it('applies the same rule to a webhook resume', async () => {
    const write = (m: string, u: string, body?: unknown) =>
      w.t.req(m, u, {
        headers: { ...bearer(hookKey), 'idempotency-key': `floor-${++idem}` },
        ...(body !== undefined ? { body } : {}),
      });
    const created = await write('POST', '/api/v1/webhooks', { url, types: ['card.*'] });
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    expireCache();
    const floor = await refFloor();
    await q(`UPDATE api_webhooks SET status='disabled', disabled_reason='failing', last_seq=0 WHERE id=$1`, [
      id,
    ]);
    expect((await write('PATCH', `/api/v1/webhooks/${id}`, { status: 'active' })).status).toBe(200);
    expect(Number((await q(`SELECT last_seq FROM api_webhooks WHERE id=$1`, [id]))[0]?.last_seq)).toBe(
      floor - 1,
    );

    await q(`UPDATE api_webhooks SET status='disabled', disabled_reason='paused', last_seq=0 WHERE id=$1`, [
      id,
    ]);
    expect((await write('PATCH', `/api/v1/webhooks/${id}`, { status: 'active' })).status).toBe(200);
    const head = Number((await q(`SELECT COALESCE(max(seq),0) AS m FROM events`))[0]?.m);
    expect(Number((await q(`SELECT last_seq FROM api_webhooks WHERE id=$1`, [id]))[0]?.last_seq)).toBe(head);
  });
});
