import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { serverClock, serverNow, serverTime } from './server-clock.ts';

const OFFSET = 3 * 3_600_000;

async function withStub(
  status: number,
  fn: (url: string, seen: { body: string; origin?: string }) => Promise<void>,
) {
  const seen: { body: string; origin?: string } = { body: '' };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      seen.body = body;
      seen.origin = req.headers.origin;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ now: new Date(Date.now() + OFFSET).toISOString(), offsetMs: OFFSET }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen);
  } finally {
    srv.close();
  }
}

test('serverTime posts advanceMs 0 and returns the server time and offset', async () => {
  await withStub(200, async (url, seen) => {
    const t = await serverTime(url);
    assert.deepEqual(JSON.parse(seen.body), { advanceMs: 0 });
    assert.equal(seen.origin, url);
    assert.equal(t.offsetMs, OFFSET);
    assert.ok(Math.abs(t.now.getTime() - (Date.now() + OFFSET)) < 5_000);
  });
});

test('serverNow and serverClock follow the server offset', async () => {
  await withStub(200, async (url) => {
    assert.ok(Math.abs((await serverNow(url)).getTime() - (Date.now() + OFFSET)) < 5_000);
    const clock = await serverClock(url);
    assert.equal(clock.offsetMs, OFFSET);
    assert.ok(Math.abs(clock.now().getTime() - (Date.now() + OFFSET)) < 5_000);
  });
});

test('a 404 (no test clock on the server) throws', async () => {
  await withStub(404, async (url) => {
    await assert.rejects(serverTime(url), /404/);
  });
});
