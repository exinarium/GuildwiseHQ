import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createWebSocketStream, type WebSocket, WebSocketServer } from 'ws';
import { CopyDialer, type CopyDialReason } from '../src/runs/copy-dial.ts';

const ENV = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
const DIAL = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d02';

const closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
});

const listen = (s: http.Server) =>
  new Promise<number>((resolve) =>
    s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)),
  );

async function world(live: { ports: Set<number> }) {
  // the copy: a tiny web page on a local port
  const copy = http.createServer((req, res) => res.end(`hello ${req.url} host=${req.headers.host}`));
  const copyPort = await listen(copy);
  closers.push(() => copy.close());
  // the server: accepts the runner's dial-back
  const sockets: { path: string; auth: string | undefined; ws: WebSocket }[] = [];
  const web = http.createServer();
  const wss = new WebSocketServer({ server: web });
  wss.on('connection', (ws, req) =>
    sockets.push({ path: req.url ?? '', auth: req.headers.authorization, ws }),
  );
  const webPort = await listen(web);
  closers.push(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    web.close();
  });
  const failures: [string, CopyDialReason][] = [];
  const dialer = new CopyDialer({
    ports: () => live.ports,
    serverUrl: () => `http://127.0.0.1:${webPort}`,
    token: () => 'aomr_token',
    failed: (id, reason) => failures.push([id, reason]),
    log: { info: () => undefined, warn: () => undefined },
    sweepMs: 60_000,
  });
  closers.push(() => dialer.close());
  const connected = async () => {
    for (let i = 0; i < 100 && sockets.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    return sockets[0];
  };
  return { copyPort, dialer, failures, connected };
}

describe('CopyDialer', () => {
  it('refuses an environment that is not live', async () => {
    const w = await world({ ports: new Set() });
    w.dialer.handle({ dialId: DIAL, envId: ENV, port: w.copyPort });
    expect(w.failures).toEqual([[DIAL, 'not_live']]);
  });

  it('refuses a port that is not the environment’s own, and the reserved ports', async () => {
    const w = await world({ ports: new Set([4000]) });
    w.dialer.handle({ dialId: DIAL, envId: ENV, port: w.copyPort });
    w.dialer.handle({ dialId: DIAL, envId: ENV, port: 3128 });
    w.dialer.handle({ dialId: DIAL, envId: ENV, port: 1080 });
    expect(w.failures.map((f) => f[1])).toEqual(['port_refused', 'port_refused', 'port_refused']);
  });

  it('reports connect_failed when nothing listens on the port', async () => {
    const free = http.createServer();
    const port = await listen(free);
    await new Promise((r) => free.close(r));
    const w = await world({ ports: new Set([port]) });
    w.dialer.handle({ dialId: DIAL, envId: ENV, port });
    for (let i = 0; i < 100 && w.failures.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(w.failures).toEqual([[DIAL, 'connect_failed']]);
  });

  it('dials back with its token and pipes bytes to the local port', async () => {
    const live = { ports: new Set<number>() };
    const w = await world(live);
    live.ports.add(w.copyPort);
    w.dialer.handle({ dialId: DIAL, envId: ENV, port: w.copyPort });
    const s = await w.connected();
    expect(s?.path).toBe(`/api/runner/copy-dial/${DIAL}`);
    expect(s?.auth).toBe('Bearer aomr_token');
    const stream = createWebSocketStream((s as { ws: WebSocket }).ws);
    let got = '';
    stream.on('data', (d: Buffer) => {
      got += d.toString();
    });
    stream.write(`GET /page HTTP/1.1\r\nHost: localhost:${w.copyPort}\r\nConnection: close\r\n\r\n`);
    for (let i = 0; i < 100 && !got.includes('hello'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(got).toContain(`hello /page host=localhost:${w.copyPort}`);
    expect(w.failures).toEqual([]);
  });

  it('destroys the pipes of an environment when it stops', async () => {
    const live = { ports: new Set<number>() };
    const w = await world(live);
    live.ports.add(w.copyPort);
    w.dialer.handle({ dialId: DIAL, envId: ENV, port: w.copyPort });
    const s = await w.connected();
    for (let i = 0; i < 100 && w.dialer.open === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(w.dialer.open).toBe(1);
    const closed = new Promise<void>((r) => (s as { ws: WebSocket }).ws.once('close', () => r()));
    live.ports.clear(); // the environment stopped
    w.dialer.sweep();
    expect(w.dialer.open).toBe(0);
    await closed;
  });
});
