import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { closeAdminPool } from './helpers/db.ts';

let t: TestApp;
beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aom-web-'));
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>aom</title><div id=root></div>');
  await writeFile(join(dir, 'app.js'), 'console.log(1)');
  // The real dist serves Vite's hashed bundles from a nested folder; the static routes come from a walk of the tree.
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'assets', 'app-abc123.js'), 'console.log("nested")');
  await writeFile(join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {})');
  await writeFile(join(dir, '.hidden'), 'not public');
  t = await createTestApp({ env: { AOM_SERVE_WEB: 'true', AOM_WEB_DIST: dir } });
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

describe('AOM_SERVE_WEB', () => {
  it('serves the SPA, falls back to index.html for client routes, and keeps /api as JSON', async () => {
    const root = await t.app.inject({ method: 'GET', url: '/' });
    expect(root.statusCode).toBe(200);
    expect(String(root.headers['content-type'])).toContain('text/html');
    expect(root.body).toContain('<div id=root>');
    expect((await t.app.inject({ method: 'GET', url: '/app.js' })).body).toBe('console.log(1)');
    const route = await t.app.inject({ method: 'GET', url: '/cards/TOY-1' });
    expect(route.statusCode).toBe(200);
    expect(route.body).toContain('<div id=root>');
    const missing = await t.app.inject({ method: 'GET', url: '/api/nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('not_found');
    expect((await t.app.inject({ method: 'GET', url: '/api/health' })).json()).toEqual({
      ok: true,
      db: true,
    });
  });

  it('serves files from nested folders and the service worker, but never dot files', async () => {
    const nested = await t.app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(nested.statusCode).toBe(200);
    expect(nested.body).toBe('console.log("nested")');
    expect(String(nested.headers['content-type'])).toContain('javascript');
    const sw = await t.app.inject({ method: 'GET', url: '/sw.js' });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
    expect(sw.headers['service-worker-allowed']).toBe('/');
    const hidden = await t.app.inject({ method: 'GET', url: '/.hidden' });
    expect(hidden.body).not.toContain('not public');
  });

  it('serves the app at /delivery/releases (load and reload), while /releases stays the public release blog', async () => {
    for (const url of ['/delivery/releases', '/delivery/releases?tab=waiting']) {
      const r = await t.app.inject({ method: 'GET', url });
      expect(r.statusCode, url).toBe(200);
      expect(r.body).toContain('<div id=root>');
    }
    // the blog's page is the server's own, never the app shell
    const blog = await t.app.inject({ method: 'GET', url: '/releases' });
    expect(blog.body).not.toContain('<div id=root>');
  });

  it('sends a CSP and no HSTS on a plain-http origin (review M8)', async () => {
    const root = await t.app.inject({ method: 'GET', url: '/' });
    const csp = String(root.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("connect-src 'self' ws://aom.test");
    expect(root.headers['strict-transport-security']).toBeUndefined();
    expect(root.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('HSTS (review M8)', () => {
  it('is sent when the public origin is https', async () => {
    const https = await createTestApp({ env: { AOM_PUBLIC_ORIGIN: 'https://aom.example.com' } });
    try {
      const r = await https.app.inject({ method: 'GET', url: '/api/health' });
      expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      expect(String(r.headers['content-security-policy'])).toContain('wss://aom.example.com');
      expect(String(r.headers['content-security-policy'])).toContain('upgrade-insecure-requests');
    } finally {
      await https.close();
    }
  });

  const hstsOn = async (origin: string): Promise<unknown[]> => {
    const t = await createTestApp({ env: { AOM_PUBLIC_ORIGIN: origin } });
    try {
      const api = await t.app.inject({ method: 'GET', url: '/api/health' });
      const page = await t.app.inject({ method: 'GET', url: '/' });
      return [api.headers['strict-transport-security'], page.headers['strict-transport-security']];
    } finally {
      await t.close();
    }
  };

  it.each(['https://localhost:4443', 'https://gw.localhost', 'https://127.0.0.1:4443', 'https://[::1]:4443'])(
    'clears an old rule with max-age=0 when the public origin %s is this machine',
    async (origin) => {
      expect(await hstsOn(origin)).toEqual(['max-age=0', 'max-age=0']);
    },
  );

  it.each(['https://guildwise.example.com', 'https://localhost.example.com'])(
    'keeps the one-year rule for the real domain %s',
    async (origin) => {
      const v = 'max-age=31536000; includeSubDomains';
      expect(await hstsOn(origin)).toEqual([v, v]);
    },
  );

  it.each(['http://localhost:8026', 'http://guildwise.example.com'])(
    'sends none for the plain http origin %s',
    async (origin) => {
      expect(await hstsOn(origin)).toEqual([undefined, undefined]);
    },
  );
});

describe('access logs do not carry secrets (review low)', () => {
  it('redacts invitation tokens and pairing codes in logged URLs', async () => {
    const { redactUrl, requestLogSerializer } = await import('../src/app.ts');
    expect(redactUrl('/api/invitations/abcDEF123_-xyz')).toBe('/api/invitations/[redacted]');
    expect(redactUrl('/api/invitations/abc123/accept?x=1')).toBe('/api/invitations/[redacted]/accept?x=1');
    expect(redactUrl('/invite/secretToken')).toBe('/invite/[redacted]');
    expect(redactUrl('/pair?code=ABCD-1234&x=1')).toBe('/pair?code=[redacted]&x=1');
    expect(redactUrl('/api/health')).toBe('/api/health');
    expect(redactUrl('/api/m/desk/tok_en-1.2~3')).toBe('/api/m/desk/[redacted]');
    expect(redactUrl('/api/m/desk/tok_en-1/apply?x=1')).toBe('/api/m/desk/[redacted]/apply?x=1');
    expect(redactUrl('/m/desk/tok_en-1')).toBe('/m/desk/[redacted]');
    expect(redactUrl('/login?next=%2Fm%2Fdesk%2Ftok_en-1&a=b')).toBe(
      '/login?next=%2Fm%2Fdesk%2F[redacted]&a=b',
    );
    expect(redactUrl('/login?next=/m/desk/tok_en-1')).toBe('/login?next=/m/desk/[redacted]');
    expect(requestLogSerializer({ method: 'GET', url: '/invite/tok123' }).url).toBe('/invite/[redacted]');
  });

  it('redacts the relay token and the whole query of an inbound relay call', async () => {
    const { redactUrl } = await import('../src/app.ts');
    expect(redactUrl('/relay/in/rly_abc-DEF_123')).toBe('/relay/in/[redacted]');
    expect(redactUrl('/relay/in/rly_abc?hub.mode=subscribe&hub.verify_token=SECRET&hub.challenge=1')).toBe(
      '/relay/in/[redacted]',
    );
  });
});
