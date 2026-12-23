import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startEgressProxy } from '../src/sandbox/egress-proxy.ts';

const canListenUnix = await new Promise<boolean>((resolve) => {
  const dir = mkdtempSync(join(tmpdir(), 'aom-gb-'));
  const s = netServer();
  s.once('error', () => resolve(false));
  s.listen(join(realpathSync(dir), 'p.sock'), () => s.close(() => resolve(true)));
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

describe.skipIf(!canListenUnix)('a route bearer sent as x-goog-api-key (GWP-570)', () => {
  async function setup() {
    const seen: IncomingHttpHeaders[] = [];
    const up = createServer((req, res) => {
      seen.push(req.headers);
      res.end('ok');
    });
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', () => r()));
    const port = (up.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'aom-gb-'));
    const socketPath = join(dir, 'p.sock');
    const proxy = await startEgressProxy({
      socketPath,
      allowedHosts: [],
      routeHosts: ['127.0.0.1'],
      allowPrivate: true,
      allowedPorts: [port],
      routes: [
        {
          prefix: '/gemini',
          upstream: `http://127.0.0.1:${port}`,
          headers: { 'x-goog-api-key': 'AIza-REAL' },
          bearer: 'aom-gemini-box-abc',
          allowPrivateUpstream: true,
        },
      ],
    });
    cleanups.push(async () => {
      await proxy.close();
      await new Promise<void>((r) => up.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });
    const call = (headers: Record<string, string>): Promise<number> =>
      new Promise((resolve) => {
        const req = httpRequest(
          { socketPath, path: '/gemini/v1beta/models', method: 'GET', headers },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', () => resolve(-1));
        req.end();
      });
    return { call, seen };
  }

  it('accepts the session bearer in x-goog-api-key, forwards only the real key', async () => {
    const { call, seen } = await setup();
    expect(await call({ 'x-goog-api-key': 'aom-gemini-box-abc' })).toBe(200);
    expect(seen[0]?.['x-goog-api-key']).toBe('AIza-REAL');
    expect(JSON.stringify(seen[0])).not.toContain('aom-gemini-box-abc');
  });

  it('refuses a wrong or missing bearer', async () => {
    const { call, seen } = await setup();
    expect(await call({ 'x-goog-api-key': 'wrong' })).toBe(401);
    expect(await call({})).toBe(401);
    expect(seen).toHaveLength(0);
  });
});
