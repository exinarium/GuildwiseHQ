import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createClock } from '../src/clock.ts';
import { createPool } from '../src/db/pool.ts';
import { Notifier, STOP_ATTEMPT_TIMEOUT_MS } from '../src/eventstore/notifier.ts';
import { PgEventStore } from '../src/eventstore/pg-event-store.ts';
import type { AppendInput } from '../src/eventstore/types.ts';
import { closeAdminPool, resetDb, TEST_DB_URL } from './helpers/db.ts';

const pool = createPool(TEST_DB_URL, 10);
const renamed = (): AppendInput => {
  const workstationId = randomUUID();
  return {
    streamId: `workstation-${workstationId}`,
    event: { type: 'WorkstationRenamed', payload: { workstationId, name: 'ws' } },
    actor: { kind: 'system', id: null },
    scope: { orgId: null, projectId: null, audience: 'system' },
  };
};

beforeEach(resetDb);
afterAll(async () => {
  await pool.end();
  await closeAdminPool();
});

const until = async (cond: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** TCP proxy in front of the test database for the notifier only; the pool stays direct. */
const makeProxy = async () => {
  const target = new URL(TEST_DB_URL);
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  let down = false;
  const server = net.createServer((c) => {
    accepted++;
    if (down) {
      c.destroy();
      return;
    }
    const up = net.connect(Number(target.port || 5432), target.hostname);
    sockets.add(c);
    sockets.add(up);
    c.pipe(up);
    up.pipe(c);
    c.on('error', () => up.destroy());
    up.on('error', () => c.destroy());
    c.on('close', () => up.destroy());
    up.on('close', () => c.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = new URL(TEST_DB_URL);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as net.AddressInfo).port);
  return {
    url: url.toString(),
    get accepted() {
      return accepted;
    },
    setDown(v: boolean) {
      down = v;
      if (v) for (const s of sockets) s.destroy();
    },
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
};

describe('notifier reconnect', () => {
  it('LISTENs again after pg_terminate_backend and delivers a new event quickly', async () => {
    const store = new PgEventStore(pool, {}, createClock());
    const status: string[] = [];
    const notifier = new Notifier(TEST_DB_URL, store, () => {}, 60000, {
      reconnectMinMs: 20,
      reconnectMaxMs: 100,
      onStatus: (s) => status.push(s),
    });
    await notifier.start();
    const seen: bigint[] = [];
    store.subscribe((e) => {
      seen.push(e.seq);
    });
    const pid = notifier.listenPid!;
    await pool.query('SELECT pg_terminate_backend($1)', [pid]);
    await until(() => notifier.listenPid !== null && notifier.listenPid !== pid);
    const t0 = Date.now();
    await store.append([renamed()]);
    await until(() => seen.length === 1, 1000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(status).toEqual(['lost', 'reconnected']);
    await notifier.stop();
  });

  it('delivers events appended during an outage exactly once, backs off boundedly and recovers', async () => {
    const proxy = await makeProxy();
    const store = new PgEventStore(pool, {}, createClock());
    const status: string[] = [];
    const notifier = new Notifier(proxy.url, store, () => {}, 60000, {
      reconnectMinMs: 20,
      reconnectMaxMs: 80,
      onStatus: (s) => status.push(s),
    });
    await notifier.start();
    const seen: bigint[] = [];
    store.subscribe((e) => {
      seen.push(e.seq);
    });
    proxy.setDown(true);
    await until(() => status.includes('lost'));
    await store.append([renamed(), renamed()]);
    const before = proxy.accepted;
    await new Promise((r) => setTimeout(r, 600));
    const attempts = proxy.accepted - before;
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThan(25);
    expect(seen).toHaveLength(0);
    proxy.setDown(false);
    await until(() => status.includes('reconnected'));
    await until(() => seen.length === 2);
    await store.append([renamed()]);
    await until(() => seen.length === 3, 1000);
    await new Promise((r) => setTimeout(r, 100));
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
    expect(status).toEqual(['lost', 'reconnected']);
    await notifier.stop();
    await proxy.close();
  });

  it('stop during a retry cancels further connection attempts', async () => {
    const proxy = await makeProxy();
    const store = new PgEventStore(pool, {}, createClock());
    const notifier = new Notifier(proxy.url, store, () => {}, 60000, {
      reconnectMinMs: 20,
      reconnectMaxMs: 40,
    });
    await notifier.start();
    proxy.setDown(true);
    await until(() => proxy.accepted > 1);
    await notifier.stop();
    const n = proxy.accepted;
    await new Promise((r) => setTimeout(r, 200));
    expect(proxy.accepted).toBe(n);
    await proxy.close();
  });
  it('stop resolves within the timeout when a reconnect attempt never finishes its handshake', async () => {
    // silent endpoint: accepts, never answers, keeps the half-open socket
    const sockets: net.Socket[] = [];
    const ended = new Set<net.Socket>();
    const proxy = await makeProxy();
    const mute = net.createServer({ allowHalfOpen: true }, (c) => {
      sockets.push(c);
      c.on('error', () => {});
      c.on('end', () => ended.add(c));
      c.resume();
    });
    await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r));
    const store = new PgEventStore(pool, {}, createClock());
    const notifier = new Notifier(proxy.url, store, () => {}, 60000, {
      reconnectMinMs: 20,
      reconnectMaxMs: 40,
    });
    await notifier.start();
    const seen: bigint[] = [];
    store.subscribe((e) => {
      seen.push(e.seq);
    });
    // point later attempts at the silent endpoint by dropping the proxy and swapping the target
    (notifier as unknown as { connectionString: string }).connectionString = (() => {
      const u = new URL(TEST_DB_URL);
      u.hostname = '127.0.0.1';
      u.port = String((mute.address() as net.AddressInfo).port);
      return u.toString();
    })();
    proxy.setDown(true);
    await until(() => sockets.length > 0);
    const t0 = Date.now();
    await notifier.stop();
    expect(Date.now() - t0).toBeLessThan(STOP_ATTEMPT_TIMEOUT_MS + 1500);
    await until(() => sockets.every((s) => ended.has(s) || s.destroyed));
    const n = sockets.length;
    await store.append([renamed()]);
    await new Promise((r) => setTimeout(r, 200));
    expect(sockets.length).toBe(n);
    expect(seen).toHaveLength(0);
    await notifier.stop();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => mute.close(() => r()));
    await proxy.close();
  });

  it('stop is idempotent and resolves with nothing in flight', async () => {
    const store = new PgEventStore(pool, {}, createClock());
    const notifier = new Notifier(TEST_DB_URL, store, () => {}, 60000);
    await notifier.start();
    await notifier.stop();
    await notifier.stop();
  });
});
