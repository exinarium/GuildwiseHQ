import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { closeAdminPool } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

describe('/api/runner/ws before hello', () => {
  // ws caps the fragments of one message at maxFragments (default 16384; @fastify/websocket does not change it,
  // see apps/server/src/app.ts). Past the cap ws fails with RangeError and closes the socket with 1008.
  it('closes a peer that streams more fragments than the cap before hello, and keeps serving others', async () => {
    // A paired runner token but no hello: the peer has not signed in yet, so nothing is proven.
    const flood = await w.connectRunner({ hello: false });
    // The first frame opens a text message (FIN=0); every later one is a one-byte continuation (FIN=0).
    for (let i = 0; i < 20_000 && flood.ws.readyState === WebSocket.OPEN; i++) {
      flood.ws.send('x', { fin: false });
    }
    const closed = await flood.waitClosed(10_000);
    expect(closed.code).toBe(1008);

    const health = await w.t.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);

    // A second runner opened afterwards still completes a normal hello and gets welcome.
    const next = await w.connectRunner();
    expect(next.of('welcome')).toHaveLength(1);
    next.close();
  });
});
