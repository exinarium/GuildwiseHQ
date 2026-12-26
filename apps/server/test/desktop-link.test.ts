import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAIRING_CODE_PATTERN, PAIRING_LINK_TOKEN_PATTERN, parseDesktopOpenUrl } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOG_REDACT, redactUrl } from '../src/app.ts';
import { createTestApp, PASSWORD, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { ok } from './helpers/world.ts';

let t: TestApp;
let dir: string;
const runner = { name: 'Laptop', platform: 'linux', hostname: 'h', runnerVersion: '0.1.0' };
const pairLink = (linkToken: string) => t.req('POST', '/api/runner/pair', { body: { ...runner, linkToken } });
const pairCode = (code: string) => t.req('POST', '/api/runner/pair', { body: { ...runner, code } });
const tokenOf = (s: { downloadUrl: string }) => new URL(s.downloadUrl).searchParams.get('token') ?? '';

async function mint(cookie: string, os = 'linux') {
  return ok<any>(t.req('POST', '/api/workstations/desktop-links', { cookie, body: { os } }), 201);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'desktop-release-'));
  mkdirSync(join(dir, 'desktop'));
  writeFileSync(join(dir, 'aom-runner-0.1.0.tgz'), 'x');
  writeFileSync(join(dir, 'desktop', 'Guildwise-0.2.0.AppImage'), 'appimage bytes');
  writeFileSync(
    join(dir, 'desktop', 'latest.json'),
    JSON.stringify({
      version: '0.2.0',
      files: { linux: { name: 'Guildwise-0.2.0.AppImage', size: 14, sha256: 'a'.repeat(64) } },
    }),
  );
  t = await createTestApp({ env: { AOM_RUNNER_RELEASE_DIR: dir } });
});
afterAll(async () => {
  await t.close();
  rmSync(dir, { recursive: true, force: true });
  await closeAdminPool();
});

describe('desktop download links', () => {
  it('mints a one-time gwpl_ token for 30 minutes, in the download link and the app link, with a code fallback', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    const s = await mint(user.cookie);
    const token = tokenOf(s);
    expect(token).toMatch(PAIRING_LINK_TOKEN_PATTERN);
    expect(new URL(s.downloadUrl).pathname).toBe('/desktop/download/linux');
    const open = new URL(s.openUrl);
    expect(open.protocol).toBe('guildwise:');
    expect(open.searchParams.get('server')).toBe('http://aom.test');
    expect(open.searchParams.get('token')).toBe(token);
    // the app accepts plain http only for this computer: a real server's link is https
    expect(parseDesktopOpenUrl(s.openUrl.replace('http%3A%2F%2Faom.test', 'https%3A%2F%2Faom.test'))).toEqual(
      {
        server: 'https://aom.test',
        token,
      },
    );
    expect(s.code.code).toMatch(PAIRING_CODE_PATTERN);
    expect(s.release).toEqual({ version: '0.2.0', size: 14 });
    const ttl = new Date(s.expiresAt).getTime() - t.clock.now().getTime();
    expect(ttl).toBeGreaterThan(29 * 60_000);
    expect(ttl).toBeLessThanOrEqual(30 * 60_000);
    const rows = await q(
      `SELECT kind, group_id, user_id, code_hash FROM pairing_codes WHERE user_id=$1 ORDER BY kind`,
      [user.id],
    );
    expect(rows.map((r) => r.kind)).toEqual(['code', 'link']);
    expect(rows[0]!.group_id).toBe(rows[1]!.group_id);
    expect(JSON.stringify(rows)).not.toContain(token);
    const session = await q(`SELECT channel, fallback_code_id FROM installer_sessions WHERE id=$1`, [s.id]);
    expect(session[0]).toMatchObject({ channel: 'desktop' });
    expect(session[0]!.fallback_code_id).toBeTruthy();
  });

  it('needs a signed-in user', async () => {
    const r = await t.req('POST', '/api/workstations/desktop-links', { body: { os: 'linux' } });
    expect(r.status).toBe(401);
  });

  it('pairs once by link for the user who downloaded; a second use is refused as used, and the code stops too', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    const s = await mint(user.cookie);
    const token = tokenOf(s);
    const first = await pairLink(token);
    expect(first.status).toBe(200);
    expect(first.body.runnerToken).toMatch(/^aomr_/);
    const w = await q('SELECT user_id FROM workstations WHERE id=$1', [first.body.workstationId]);
    expect(w[0]!.user_id).toBe(user.id);
    const again = await pairLink(token);
    expect(again.status).toBe(401);
    expect(again.body.error).toMatchObject({ code: 'pairing_link_refused', details: { reason: 'used' } });
    expect(JSON.stringify(again.body)).not.toContain(token);
    // the fallback code of the same download no longer pairs
    expect((await pairCode(s.code.code)).status).toBe(401);
    // the page follows along
    const status = await ok<any>(
      t.req('GET', `/api/workstations/installers/${s.id}`, { cookie: user.cookie }),
    );
    expect(status).toMatchObject({ channel: 'desktop', state: 'paired', workstationConnected: false });
    await q(`UPDATE workstations SET connected=true WHERE id=$1`, [first.body.workstationId]);
    const now = await ok<any>(t.req('GET', `/api/workstations/installers/${s.id}`, { cookie: user.cookie }));
    expect(now.workstationConnected).toBe(true);
    expect(now.workstationId).toBe(first.body.workstationId);
  });

  it('the fallback code pairs and then the link is refused', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    const s = await mint(user.cookie);
    const byCode = await pairCode(s.code.code);
    expect(byCode.status).toBe(200);
    const link = await pairLink(tokenOf(s));
    expect(link.status).toBe(401);
    expect(link.body.error.details.reason).toBe('expired');
    const status = await ok<any>(
      t.req('GET', `/api/workstations/installers/${s.id}`, { cookie: user.cookie }),
    );
    expect(status.state).toBe('paired');
  });

  it('refuses a link older than 30 minutes as expired, and an unknown one as unknown', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    const s = await mint(user.cookie);
    t.clock.advance(30 * 60_000 + 1000);
    try {
      const r = await pairLink(tokenOf(s));
      expect(r.status).toBe(401);
      expect(r.body.error.details.reason).toBe('expired');
    } finally {
      t.clock.setOffset(0);
    }
    const unknown = await pairLink(`gwpl_${'A'.repeat(43)}`);
    expect(unknown.status).toBe(401);
    expect(unknown.body.error).toMatchObject({
      code: 'pairing_link_refused',
      details: { reason: 'unknown' },
    });
  });

  it('wants exactly one of code and link token; a link token sent as a code never matches', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    const s = await mint(user.cookie);
    const token = tokenOf(s);
    const both = await t.req('POST', '/api/runner/pair', {
      body: { ...runner, linkToken: token, code: s.code.code },
    });
    expect(both.status).toBe(400);
    expect((await t.req('POST', '/api/runner/pair', { body: runner })).status).toBe(400);
    expect((await pairCode(token)).status).toBe(401);
    // nothing was spent: the link still pairs
    expect((await pairLink(token)).status).toBe(200);
  });

  it('a new download retires the earlier one; a terminal installer session is left alone', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    const script = await ok<any>(
      t.req('POST', '/api/workstations/installers', { cookie: user.cookie, body: { os: 'linux' } }),
      201,
    );
    const first = await mint(user.cookie);
    const second = await mint(user.cookie);
    expect((await pairLink(tokenOf(first))).body.error?.details?.reason).toBe('expired');
    expect((await pairCode(first.code.code)).status).toBe(401);
    const old = await ok<any>(
      t.req('GET', `/api/workstations/installers/${first.id}`, { cookie: user.cookie }),
    );
    expect(old.state).toBe('expired');
    const scriptStatus = await ok<any>(
      t.req('GET', `/api/workstations/installers/${script.id}`, { cookie: user.cookie }),
    );
    expect(scriptStatus).toMatchObject({ channel: 'script', state: 'waiting' });
    expect((await pairLink(tokenOf(second))).status).toBe(200);
  });

  it('link tokens do not count against the three active codes', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    await mint(user.cookie);
    await ok(t.req('POST', '/api/workstations/pairing-codes', { cookie: user.cookie }), 201);
    await ok(t.req('POST', '/api/workstations/pairing-codes', { cookie: user.cookie }), 201);
    expect((await t.req('POST', '/api/workstations/pairing-codes', { cookie: user.cookie })).status).toBe(
      429,
    );
  });

  it('a desktop session never serves a terminal script', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    await mint(user.cookie);
    const rows = await q(
      `SELECT count(*)::int AS n FROM installer_sessions WHERE user_id=$1 AND channel='script'`,
      [user.id],
    );
    expect(rows[0]!.n).toBe(0);
  });
});

describe('the desktop download', () => {
  it('redirects to the token-free file, notes the download and never spends the token', async () => {
    const user = await t.userSession(uniqueEmail('dl'));
    const s = await mint(user.cookie);
    const url = new URL(s.downloadUrl);
    const r = await t.app.inject({ method: 'GET', url: url.pathname + url.search });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('/api/desktop/releases/Guildwise-0.2.0.AppImage');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    const status = await ok<any>(
      t.req('GET', `/api/workstations/installers/${s.id}`, { cookie: user.cookie }),
    );
    expect(status.downloadedAt).toBeTruthy();
    expect(status.state).toBe('waiting');
    const file = await t.app.inject({ method: 'GET', url: r.headers.location as string });
    expect(file.statusCode).toBe(200);
    expect(file.body).toBe('appimage bytes');
    expect((await pairLink(tokenOf(s))).status).toBe(200);
  });

  it('serves the file for an unknown token too, and 404 for a system without a release', async () => {
    const r = await t.app.inject({
      method: 'GET',
      url: `/desktop/download/linux?token=gwpl_${'B'.repeat(43)}`,
    });
    expect(r.statusCode).toBe(302);
    const none = await t.app.inject({ method: 'GET', url: '/desktop/download/windows' });
    expect(none.statusCode).toBe(404);
    expect(JSON.parse(none.body).error.code).toBe('no_desktop_release');
    expect(await ok<any>(t.req('GET', '/api/desktop/release/linux'))).toMatchObject({
      available: true,
      version: '0.2.0',
      size: 14,
      verified: false,
    });
    expect((await ok<any>(t.req('GET', '/api/desktop/release/macos'))).available).toBe(false);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/desktop/releases/..%2Flatest.json' })).statusCode,
    ).toBe(404);
  });
});

describe('logs', () => {
  it('redact the link token in the query, the installer token in the path, and linkToken in bodies', () => {
    const token = `gwpl_${'C'.repeat(43)}`;
    expect(redactUrl(`/desktop/download/linux?token=${token}`)).not.toContain(token);
    expect(redactUrl('/install/abcdefghijklmnopqrstuvwx/install.sh')).toBe('/install/[redacted]/install.sh');
    expect(redactUrl('/install/app/linux.sh')).toBe('/install/app/linux.sh');
    expect(LOG_REDACT.paths).toContain('req.body.linkToken');
    expect(PASSWORD).toBeTruthy();
  });
});
