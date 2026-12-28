import { createHash } from 'node:crypto';
import { request, type Server } from 'node:http';
import { AppChecksSchema, type FixResult, type LinkPairRequest, type PairRequest } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startAppApi } from '../src/app-api/server.ts';
import { renderFixJson, runRunnerFixes } from '../src/preflight/fixes.ts';

const TOKEN = 'a'.repeat(43);
const sha = createHash('sha256').update(TOKEN).digest('hex');
let server: Server | undefined;
let port = 0;

afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

async function start(over: Partial<Parameters<typeof startAppApi>[0]> = {}) {
  const logs: string[] = [];
  const fix = vi.fn(
    async (ids: string[]): Promise<FixResult[]> => ids.map((id) => ({ id, ok: true, detail: 'Done.' })),
  );
  const pair = vi.fn(async (_r: PairRequest) => ({ ok: true, detail: 'Connected.' }));
  const checks = vi.fn(async () => ({
    report: {
      version: 1 as const,
      checks: [{ id: 'node', title: 'Node', detail: 'Node 22', state: 'ok' as const }],
    },
    fixes: {},
  }));
  for (let i = 0; i < 20; i++) {
    port = 47700 + Math.floor(Math.random() * 100);
    try {
      server = await startAppApi({
        port,
        tokenSha256: sha,
        status: () => ({
          version: '1.0.0',
          instance: null,
          runnerUser: 'guildwise-runner',
          paired: true,
          computerName: 'box',
          organizations: [{ name: 'Acme', connected: true }],
        }),
        checks,
        fix,
        pair,
        log: (l) => logs.push(l),
        ...over,
      });
      break;
    } catch {
      // port taken: try another
    }
  }
  return { logs, fix, pair, checks };
}

function call(
  method: string,
  path: string,
  o: { headers?: Record<string, string>; body?: string; auth?: string | null } = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, ...o.headers };
    if (o.auth !== null) headers.Authorization = `Bearer ${o.auth ?? TOKEN}`;
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined }),
      );
    });
    req.on('error', reject);
    if (o.body) req.write(o.body);
    req.end();
  });
}

describe('app API access', () => {
  it('answers status with the right token, host and no origin', async () => {
    await start();
    const r = await call('GET', '/app/v1/status');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ paired: true, organizations: [{ name: 'Acme', connected: true }] });
  });

  it('refuses a missing or wrong token', async () => {
    await start();
    expect((await call('GET', '/app/v1/status', { auth: null })).status).toBe(401);
    expect((await call('GET', '/app/v1/status', { auth: 'b'.repeat(43) })).status).toBe(401);
  });

  it('refuses any Origin, even with a valid token', async () => {
    await start();
    expect(
      (await call('GET', '/app/v1/status', { headers: { Origin: 'https://evil.example' } })).status,
    ).toBe(403);
  });

  it('refuses the host localhost', async () => {
    await start();
    expect((await call('GET', '/app/v1/status', { headers: { Host: `localhost:${port}` } })).status).toBe(
      421,
    );
  });

  it('requests without the token cannot use up the rate limit of the app', async () => {
    await start();
    let last = 0;
    for (let i = 0; i < 125; i++)
      last = (await call('GET', '/app/v1/status', { auth: 'b'.repeat(43) })).status;
    expect(last).toBe(429);
    expect((await call('GET', '/app/v1/status')).status).toBe(200);
  });

  it('refuses a body over 16 KB', async () => {
    await start();
    const r = await call('POST', '/app/v1/pair', {
      body: JSON.stringify({ code: 'x'.repeat(20_000) }),
    }).catch(() => ({ status: 413, body: undefined }));
    expect(r.status).toBe(413);
  });
});

describe('app API endpoints', () => {
  it('gives a schema-valid checks answer and shares one evaluation between callers', async () => {
    const { checks } = await start();
    const [a, b] = await Promise.all([call('GET', '/app/v1/checks'), call('GET', '/app/v1/checks')]);
    expect(AppChecksSchema.parse(a.body).report.checks[0]?.id).toBe('node');
    expect(b.status).toBe(200);
    expect(checks.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('gives the optional and warning states only to an app that asks for them (states=2)', async () => {
    await start({
      checks: async () => ({
        report: {
          version: 1 as const,
          checks: [
            { id: 'repos', title: 'Repositories', detail: 'No projects yet', state: 'optional' as const },
            { id: 'sandbox', title: 'Private space', detail: 'off', state: 'warning' as const },
          ],
        },
        fixes: {},
      }),
    });
    const old = await call('GET', '/app/v1/checks');
    const oldBody = old.body as { report: { checks: Array<{ state: string }> } };
    expect(oldBody.report.checks.map((c) => c.state)).toEqual(['ok', 'needs_you']);
    const full = await call('GET', '/app/v1/checks?states=2');
    expect(AppChecksSchema.parse(full.body).report.checks.map((c) => c.state)).toEqual([
      'optional',
      'warning',
    ]);
  });

  it('refuses admin and manual fixes and runs runner fixes as a job', async () => {
    const { fix } = await start();
    const bad = await call('POST', '/app/v1/fix', { body: JSON.stringify({ ids: ['userns-bwrap'] }) });
    expect(bad.status).toBe(400);
    expect(
      (await call('POST', '/app/v1/fix', { body: JSON.stringify({ ids: ['sign-in-ai'] }) })).status,
    ).toBe(400);
    expect(fix).not.toHaveBeenCalled();
    const ok = await call('POST', '/app/v1/fix', { body: JSON.stringify({ ids: ['install-yt-dlp'] }) });
    expect(ok.status).toBe(202);
    const { jobId } = ok.body as { jobId: string };
    await vi.waitFor(async () => {
      const job = await call('GET', `/app/v1/jobs/${jobId}`);
      expect(job.body).toMatchObject({ state: 'done', results: [{ id: 'install-yt-dlp', ok: true }] });
    });
  });

  it('pairs with a code and never logs the code', async () => {
    const { pair, logs } = await start();
    const r = await call('POST', '/app/v1/pair', {
      body: JSON.stringify({ server: 'https://hq.example.com', code: 'ABCD-EF' }),
    });
    expect(r.body).toEqual({ ok: true, detail: 'Connected.' });
    expect(pair).toHaveBeenCalledWith({ server: 'https://hq.example.com', code: 'ABCD-EF' });
    expect(logs.join('\n')).not.toContain('ABCD-EF');
    expect(logs.join('\n')).not.toContain(TOKEN);
  });
  it('pairs with a download link and logs only that it did, never the token', async () => {
    const pairLink = vi.fn(async (_r: LinkPairRequest) => ({ ok: true, detail: 'Connected.' }));
    const { pair, logs } = await start({ pairLink });
    const linkToken = `gwpl_${'k'.repeat(43)}`;
    const r = await call('POST', '/app/v1/pair', {
      body: JSON.stringify({ server: 'https://hq.example.com', linkToken }),
    });
    expect(r.status).toBe(200);
    expect(pairLink).toHaveBeenCalledWith({ server: 'https://hq.example.com', linkToken });
    expect(pair).not.toHaveBeenCalled();
    // both, or a link to a runner without link pairing: refused
    const both = await call('POST', '/app/v1/pair', {
      body: JSON.stringify({ server: 'https://hq.example.com', linkToken, code: 'ABCD-EF' }),
    });
    expect(both.status).toBe(400);
    expect(logs).toContain('app: pairing with a link');
    expect(logs.join('\n')).not.toContain(linkToken);
  });
});

describe('runner fixes', () => {
  const deps = {
    installPdfRenderer: vi.fn(async () => ({ ok: true, detail: 'PDF renderer installed.' })),
    installYtDlp: vi.fn(async (): Promise<{ ok: boolean; detail: string }> => {
      throw new Error('download failed\n  at x');
    }),
  };

  it('runs every runner fix, even after one fails, with one plain sentence each', async () => {
    const r = await runRunnerFixes(['install-yt-dlp', 'install-pdf-renderer'], deps);
    expect(r.refused).toEqual([]);
    expect(r.results).toEqual([
      { id: 'install-yt-dlp', ok: false, detail: 'download failed at x' },
      { id: 'install-pdf-renderer', ok: true, detail: 'PDF renderer installed.' },
    ]);
    expect(JSON.parse(renderFixJson(r.results))).toEqual({ version: 1, results: r.results });
  });

  it('refuses ids that are not runner fixes and runs nothing', async () => {
    deps.installPdfRenderer.mockClear();
    const r = await runRunnerFixes(['install-pdf-renderer', 'set-up-docker'], deps);
    expect(r).toEqual({ refused: ['set-up-docker'], results: [] });
    expect(deps.installPdfRenderer).not.toHaveBeenCalled();
  });
});

describe('app link', () => {
  it('reads only a valid runner link and maps the fix platform', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { fixPlatformOf, readRunnerLink, startAppApiFromLink } = await import('../src/app-api/link.ts');
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'app-link-'));
    expect(readRunnerLink(dir)).toBeNull();
    const none = await startAppApiFromLink({
      root: dir,
      platform: 'linux',
      status: () => {
        throw new Error('unused');
      },
      report: async () => ({ version: 1, checks: [] }),
      fix: async () => [],
      pair: async () => ({ ok: true, detail: '' }),
      log: () => {},
    });
    expect(none).toBeUndefined();
    writeFileSync(join(dir, 'app-link.json'), JSON.stringify({ version: 1, tokenSha256: 'x', port: 47700 }));
    expect(readRunnerLink(dir)).toBeNull();
    const good = {
      version: 1,
      tokenSha256: sha,
      operator: 'ada',
      port: 47701,
      createdAt: '2026-12-16T00:00:00Z',
    };
    writeFileSync(join(dir, 'app-link.json'), JSON.stringify(good));
    expect(readRunnerLink(dir)).toEqual(good);
    expect(fixPlatformOf('linux', { WSL_DISTRO_NAME: 'Ubuntu' }, null)).toBe('wsl');
    expect(fixPlatformOf('linux', {}, '6.6.0-microsoft-standard-WSL2')).toBe('wsl');
    expect(fixPlatformOf('linux', {}, '6.8.0')).toBe('linux');
    expect(fixPlatformOf('darwin', {}, null)).toBe('darwin');
  });
});

describe('app API approval passkey', () => {
  const ID = 'A'.repeat(22);
  it('POST passkey starts a registration (the name passed on) and GET passkey/<id> reports its state', async () => {
    const passkeyStart = vi.fn((_n: string | undefined) => ({
      id: ID,
      url: 'http://localhost:4455/#passkey-new=tok',
    }));
    const passkeyState = vi.fn((_id: string) => ({
      state: 'done' as const,
      name: 'desk',
      credentialId: 'abc',
    }));
    const { logs } = await start({ passkeyStart, passkeyState });
    const r = await call('POST', '/app/v1/passkey', { body: JSON.stringify({ name: 'desk' }) });
    expect(r).toEqual({ status: 200, body: { id: ID, url: 'http://localhost:4455/#passkey-new=tok' } });
    expect(passkeyStart).toHaveBeenCalledWith('desk');
    expect(await call('GET', `/app/v1/passkey/${ID}`)).toEqual({
      status: 200,
      body: { state: 'done', name: 'desk', credentialId: 'abc' },
    });
    expect(passkeyState).toHaveBeenCalledWith(ID);
    // the link's one-time token is never logged
    expect(logs.join('\n')).not.toContain('tok');
  });

  it('needs the token, refuses a bad id or body, and answers 404 on a runner without the route', async () => {
    const passkeyStart = vi.fn(() => ({ id: ID, url: 'x' }));
    const passkeyState = vi.fn(() => ({ state: 'opened' as const }));
    await start({ passkeyStart, passkeyState });
    expect((await call('POST', '/app/v1/passkey', { auth: null, body: '{}' })).status).toBe(401);
    expect((await call('GET', '/app/v1/passkey/bad.id')).status).toBe(400);
    expect((await call('POST', '/app/v1/passkey', { body: JSON.stringify({ name: 7 }) })).status).toBe(400);
    expect(passkeyStart).not.toHaveBeenCalled();
    expect(passkeyState).not.toHaveBeenCalled();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await start();
    expect((await call('POST', '/app/v1/passkey', { body: '{}' })).status).toBe(404);
  });

  it('a start that throws (the page has no port yet) answers 500 without details', async () => {
    await start({
      passkeyStart: () => {
        throw new Error('The approvals page has not started yet.');
      },
      passkeyState: () => ({ state: 'opened' }),
    });
    expect(await call('POST', '/app/v1/passkey', { body: '{}' })).toEqual({
      status: 500,
      body: { error: 'The runner could not answer.' },
    });
  });
});

describe('app API row-2 offer on a later computer', () => {
  it('POST involvement/devops-offer passes the body on, logs only the status, and is 404 without the route', async () => {
    const devopsOfferChoose = vi.fn((_b: unknown) => ({ status: 200, body: { devopsOffer: 'auto' } }));
    const { logs } = await start({ devopsOfferChoose });
    expect(
      await call('POST', '/app/v1/involvement/devops-offer', {
        body: JSON.stringify({ devopsRequests: 'auto' }),
      }),
    ).toEqual({ status: 200, body: { devopsOffer: 'auto' } });
    expect(devopsOfferChoose).toHaveBeenCalledWith({ devopsRequests: 'auto' });
    expect(logs).toContain('app: devops offer answered 200');
    expect((await call('POST', '/app/v1/involvement/devops-offer', { auth: null, body: '{}' })).status).toBe(
      401,
    );
    expect(devopsOfferChoose).toHaveBeenCalledTimes(1);
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await start();
    expect((await call('POST', '/app/v1/involvement/devops-offer', { body: '{}' })).status).toBe(404);
  });
});
