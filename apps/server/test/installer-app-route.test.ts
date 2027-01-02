import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { closeAdminPool } from './helpers/db.ts';

/** `GET /install/app/:file`: the installer the desktop app runs. No sign-in, and nothing secret in it. */
let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

describe('the desktop app installer route', () => {
  it.each(['linux.sh', 'macos.sh'])('serves %s with no pairing code and no session token', async (file) => {
    const res = await t.app.inject({ method: 'GET', url: `/install/app/${file}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/x-shellscript');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toContain("PAIRING_CODE=''");
    expect(res.body).toContain("SESSION_TOKEN=''");
    expect(res.body).toContain("SERVER_URL='http://aom.test'");
    expect(res.body).toContain('--app) OPT_APP=1');
  });

  it('serves windows.ps1 pointing at the app paths', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/install/app/windows.ps1' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("$SessionToken = ''");
    expect(res.body).toContain("$LinuxScriptUrl = 'http://aom.test/install/app/linux.sh'");
  });

  it('serves nothing else', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/install/app/install.sh' })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: '/install/app/..%2Fx' })).statusCode).toBe(404);
  });
});
