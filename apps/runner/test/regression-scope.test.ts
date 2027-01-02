import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commandOnPath, probeAvailability } from '../src/checks/regression-scope.ts';

const area = (o: Record<string, unknown>) =>
  ({ name: 'a', part: 'hosted', requires: [], ...o }) as Parameters<typeof probeAvailability>[0][number];

describe('probeAvailability', () => {
  it('a missing program means not available', async () => {
    const r = await probeAvailability([area({ requires: ['xvfb-run'] })], null, { onPath: () => false });
    expect(r.areas.a).toEqual({ ok: false, detail: 'xvfb-run not installed on this computer' });
  });
  it('refuses a health URL that is not loopback and never fetches it', async () => {
    let fetched = false;
    const r = await probeAvailability([area({ healthUrl: 'https://example.com/health' })], null, {
      fetchFn: async () => {
        fetched = true;
        return { ok: true, status: 200 };
      },
    });
    expect(r.areas.a).toEqual({ ok: false, detail: 'health URL must be loopback' });
    expect(fetched).toBe(false);
  });
  it('a loopback health URL that answers is available; one that fails or answers badly is not', async () => {
    const ok = await probeAvailability([area({ healthUrl: 'http://127.0.0.1:4710/health' })], null, {
      fetchFn: async () => ({ ok: true, status: 200 }),
    });
    expect(ok.areas.a).toEqual({ ok: true });
    const bad = await probeAvailability([area({ healthUrl: 'http://127.0.0.1:4710/health' })], null, {
      fetchFn: async () => ({ ok: false, status: 503 }),
    });
    expect(bad.areas.a?.ok).toBe(false);
    const down = await probeAvailability([area({ healthUrl: 'http://localhost:4710/health' })], null, {
      fetchFn: async () => {
        throw new Error('refused');
      },
    });
    expect(down.areas.a?.detail).toMatch(/did not answer/);
  });
  it('takes the Docker verdict from the job and ignores e2e and docker areas', async () => {
    const r = await probeAvailability(
      [area({ name: 'e', part: 'e2e' }), area({ name: 'd', part: 'docker' })],
      'not run: no Docker (this computer: ceiling)',
    );
    expect(r.docker).toEqual({ ok: false, detail: 'no Docker (this computer: ceiling)' });
    expect(r.areas).toEqual({});
  });
  it('finds a program on PATH', () => {
    expect(commandOnPath('node')).toBe(true);
    expect(commandOnPath('no-such-tool-xyz', '/nonexistent')).toBe(false);
  });
});

describe('probeAvailability: redirects', () => {
  let server: Server;
  let base = '';
  beforeAll(async () => {
    server = createServer((req, res) => {
      const m = /^\/r(\d{3})$/.exec(req.url ?? '');
      if (m) {
        res.writeHead(Number(m[1]), { Location: `${base}/ok` });
        res.end();
      } else res.writeHead(200).end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it.each([301, 302, 307, 308])(
    'a %i answer is not healthy, even when its target answers 200',
    async (code) => {
      const r = await probeAvailability([area({ healthUrl: `${base}/r${code}` })], null);
      expect(r.areas.a?.ok).toBe(false);
      expect(r.areas.a?.detail).toContain(String(code));
      expect(r.areas.a?.detail).toContain(`${base}/ok`);
    },
  );
  it('a 2xx from the URL itself is healthy', async () => {
    const r = await probeAvailability([area({ healthUrl: `${base}/ok` })], null);
    expect(r.areas.a).toEqual({ ok: true });
  });
  it('asks fetch not to follow redirects and cuts a long detail', async () => {
    let redirect: string | undefined;
    const r = await probeAvailability([area({ healthUrl: 'http://127.0.0.1:1/h' })], null, {
      fetchFn: async (_u, init) => {
        redirect = init.redirect;
        return { ok: false, status: 302, headers: { get: () => `http://127.0.0.1/${'x'.repeat(500)}` } };
      },
    });
    expect(redirect).toBe('manual');
    expect(r.areas.a?.ok).toBe(false);
    expect(r.areas.a?.detail?.length).toBeLessThanOrEqual(300);
  });
});
