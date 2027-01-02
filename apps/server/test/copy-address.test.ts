import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { COPY_ADDRESS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyDomainOf } from '../src/config.ts';
import { webPortOf } from '../src/copy-address/addresses.ts';
import { createCopyListener } from '../src/copy-address/listener.ts';
import { PASSWORD, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_COPY_DOMAIN: 'copy.localhost', AOM_COPY_SCHEME: 'http', AOM_FIRST_RUN_HIRE_CAP: 'false' },
  });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const ORG = () => w.owner.id;
const ctx = () => w.t.app.ctx;

/** A run environment row for the project, on the world's computer. */
async function makeEnv(state = 'healthy', port: number | null = 4000, error: string | null = null) {
  const id = randomUUID();
  await q(
    `INSERT INTO run_environments (id, org_id, project_id, workstation_id, purpose, state, services_status, branch_key, created_at, updated_at, last_error)
     VALUES ($1,$2,$3,$4,'manual',$5,$6::jsonb,$7,now(),now(),$8)`,
    [
      id,
      ORG(),
      w.projectId,
      w.workstationId,
      state,
      JSON.stringify(
        port
          ? [{ name: 'web', ports: [{ name: 'http', port, url: `http://localhost:${port}` }], urls: [] }]
          : [],
      ),
      `k-${id}`,
      error,
    ],
  );
  return id;
}

async function starterAddress(envId: string) {
  const { ensureCopyAddressIn } = await import('../src/copy-address/addresses.ts');
  const id = await ensureCopyAddressIn(ctx(), ctx().pool, {
    orgId: ORG(),
    projectId: w.projectId,
    kind: 'starter',
    envId,
    workstationId: w.workstationId,
  });
  const row = (await q('SELECT label FROM copy_addresses WHERE id=$1', [id]))[0];
  return { id, label: row?.label as string, host: `${row?.label}.copy.localhost` };
}

const authorize = (cookie: string, host: string, path = '/') =>
  w.t.req('POST', '/api/copy-access/authorize', {
    cookie,
    headers: { 'x-aom-org': ORG() },
    body: { host, path },
  });

const codeOf = (url: string) => new URL(url).searchParams.get('code') as string;

describe('config', () => {
  it('keeps the copy domain a site of its own', () => {
    expect(copyDomainOf(undefined, 'https://app.example.com', 'https')).toBeNull();
    expect(copyDomainOf('guildwise.run', 'https://app.guildwise.cloud', 'https')).toBe('guildwise.run');
    for (const bad of ['app.example.com', 'example.com', 'copies.app.example.com', 'other.example.com'])
      expect(() => copyDomainOf(bad, 'https://app.example.com', 'https')).toThrow(
        /different site|AOM_COPY_DOMAIN/,
      );
    expect(() => copyDomainOf('guildwise.run', 'https://app.example.com', 'http')).toThrow(/localhost/);
    expect(copyDomainOf('copy.localhost', 'http://localhost:5173', 'http')).toBe('copy.localhost');
    expect(() => copyDomainOf('not a domain', 'https://app.example.com', 'https')).toThrow(
      /not a domain name/,
    );
  });

  it('finds the web port: a service called web, then the first http port', () => {
    expect(
      webPortOf([
        { name: 'db', ports: [{ port: 5432 }] },
        { name: 'web', ports: [{ port: 3000, url: 'http://localhost:3000' }] },
      ]),
    ).toBe(3000);
    expect(webPortOf([{ name: 'api', ports: [{ port: 8080, url: 'http://localhost:8080' }] }])).toBe(8080);
    expect(webPortOf([{ name: 'db', ports: [{ port: 5432 }] }])).toBeNull();
    expect(webPortOf([])).toBeNull();
  });
});

describe('addresses', () => {
  it('gives each subject one address that follows its newest copy', async () => {
    const env1 = await makeEnv();
    const a = await starterAddress(env1);
    expect(a.label).toMatch(/^toy-test-[a-z0-9-]+-[a-z2-7]{4}$/);
    const env2 = await makeEnv();
    const b = await starterAddress(env2);
    expect(b.id).toBe(a.id);
    expect(b.label).toBe(a.label);
    const row = (await q('SELECT env_id FROM copy_addresses WHERE id=$1', [a.id]))[0];
    expect(row?.env_id).toBe(env2);
  });

  it('is listed for the owner only, with the state the rule gives', async () => {
    const list = (
      await w.t.req('GET', `/api/projects/${w.projectId}/copy-addresses`, {
        cookie: w.owner.cookie,
        headers: { 'x-aom-org': ORG() },
      })
    ).body;
    expect(Array.isArray(list)).toBe(true);
    expect(list[0]).toMatchObject({ kind: 'starter', card: null });
    expect(['failed', 'waiting', 'running']).toContain(list[0].state);
    // an admin of the same organization gets a refusal, not the list
    const admin = await w.t.userSession(uniqueEmail('adm'));
    await w.t.addOrgMember(ORG(), admin.id, 'admin');
    const res = await w.t.req('GET', `/api/projects/${w.projectId}/copy-addresses`, {
      cookie: admin.cookie,
      headers: { 'x-aom-org': ORG() },
    });
    expect(res.status).toBe(403);
  });
});

describe('access', () => {
  it('sends the owner on with a single-use code, and nobody else', async () => {
    const a = await starterAddress(await makeEnv());
    const ok = (await authorize(w.owner.cookie, a.host, '/a?b=1')).body;
    expect(ok.kind).toBe('redirect');
    expect(ok.url.startsWith(`http://${a.host}/__guildwise/enter?code=`)).toBe(true);

    const admin = await w.t.userSession(uniqueEmail('adm2'));
    await w.t.addOrgMember(ORG(), admin.id, 'admin');
    const member = await w.t.userSession(uniqueEmail('mem'));
    await w.t.addOrgMember(ORG(), member.id, 'member');
    const stranger = await w.t.userSession(uniqueEmail('str'));
    const refusals = await Promise.all([
      authorize(admin.cookie, a.host).then((r) => r.body),
      authorize(member.cookie, a.host).then((r) => r.body),
      authorize(stranger.cookie, a.host).then((r) => r.body),
      authorize(w.owner.cookie, `unknown-label.copy.localhost`).then((r) => r.body),
      authorize(w.owner.cookie, 'evil.example.com').then((r) => r.body),
      authorize(w.owner.cookie, `a.${a.host}`).then((r) => r.body),
    ]);
    // every refusal is the same answer
    for (const r of refusals) expect(r).toEqual({ kind: 'refused' });
    // signed out: the sign-in comes first
    const out = await w.t.req('POST', '/api/copy-access/authorize', { body: { host: a.host, path: '/' } });
    expect(out.status).toBe(401);
  });

  it('turns a code into a copy session once, for its own host and while the app session lives', async () => {
    const a = await starterAddress(await makeEnv());
    const access = ctx().services.copyAccess;
    const first = (await authorize(w.owner.cookie, a.host, '//evil.test')).body;
    const got = await access.enter(codeOf(first.url), a.label);
    expect(got?.path).toBe('/'); // an open redirect is not followed
    expect(await access.enter(codeOf(first.url), a.label)).toBeNull(); // single use
    const who = await access.check(got?.token, a.label);
    expect(who?.orgId).toBe(ORG());
    expect(await access.check(got?.token, 'another-label')).toBeNull(); // another address
    expect(await access.check('nope', a.label)).toBeNull();
    expect(await access.check(undefined, a.label)).toBeNull();

    // a code for another host does nothing
    const second = (await authorize(w.owner.cookie, a.host)).body;
    expect(await access.enter(codeOf(second.url), 'someone-else')).toBeNull();

    // an expired code does nothing
    const third = (await authorize(w.owner.cookie, a.host)).body;
    await q(`UPDATE copy_access_grants SET expires_at = now() - interval '1 second'`);
    expect(await access.enter(codeOf(third.url), a.label)).toBeNull();

    // signing out ends the access: a second sign-in of the owner, used and then ended
    const login = await w.t.req('POST', '/api/auth/login', {
      body: { email: w.owner.email, password: PASSWORD },
    });
    const other = login.cookie as string;
    const fourth = (await authorize(other, a.host)).body;
    const second2 = await access.enter(codeOf(fourth.url), a.label);
    expect(await access.check(second2?.token, a.label)).not.toBeNull();
    await w.t.req('POST', '/api/auth/logout', { cookie: other });
    expect(await access.check(second2?.token, a.label)).toBeNull();
  });
});

describe('the copy host', () => {
  let server: http.Server;
  let copy: http.Server;
  let copyPort: number;
  let listenPort: number;
  let seen: { host?: string | undefined; cookie?: string | undefined; origin?: string | undefined }[] = [];

  beforeAll(async () => {
    copy = http.createServer((req, res) => {
      seen.push({
        host: req.headers.host,
        cookie: req.headers.cookie,
        origin: req.headers.origin as string | undefined,
      });
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://localhost:${copyPort}/next` });
        return void res.end();
      }
      res.writeHead(200, { 'set-cookie': ['sid=1; Domain=copy.localhost; Path=/', 'gw_copy=evil; Path=/'] });
      res.end('the starter');
    });
    await new Promise<void>((r) => copy.listen(0, '127.0.0.1', () => r()));
    copyPort = (copy.address() as AddressInfo).port;
    server = createCopyListener(ctx());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    listenPort = (server.address() as AddressInfo).port;
    // the pipe to the computer: here, straight to the local "copy"
    ctx().services.copyDial.dial = async () => net.connect({ host: '127.0.0.1', port: copyPort });
  });
  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    copy.close();
  });

  const call = (host: string, o: { method?: string; path?: string; cookie?: string; origin?: string } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: listenPort,
          method: o.method ?? 'GET',
          path: o.path ?? '/',
          headers: {
            host,
            ...(o.cookie ? { cookie: o.cookie } : {}),
            ...(o.origin ? { origin: o.origin } : {}),
          },
          agent: false,
        },
        (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  async function ownerCookie(a: { host: string; label: string }) {
    const r = (await authorize(w.owner.cookie, a.host)).body;
    const enter = await call(a.host, { path: new URL(r.url).pathname + new URL(r.url).search });
    expect(enter.status).toBe(302);
    const set = String(enter.headers['set-cookie']?.[0]);
    expect(set).toMatch(/^gw_copy=/);
    expect(set).toContain('HttpOnly');
    expect(set).not.toContain('Domain');
    return set.split(';')[0] as string;
  }

  it('sends a visitor without a cookie to sign in, and refuses a write; nothing of the copy is served', async () => {
    const a = await starterAddress(await makeEnv('healthy', copyPort));
    seen = [];
    const get = await call(a.host, { path: '/secret?x=1' });
    expect(get.status).toBe(302);
    expect(String(get.headers.location)).toContain('/copy-access?host=');
    expect(get.body).toBe('');
    const post = await call(a.host, { method: 'POST' });
    expect(post.status).toBe(401);
    expect(post.body).toContain('Only the owner of this organization can open this test copy.');
    expect(post.body).not.toContain('the starter');
    const forged = await call(a.host, { cookie: 'gw_copy=forged' });
    expect(forged.status).toBe(302);
    expect(seen).toEqual([]);
    expect((await call('other.example.com')).status).toBe(404);
  });

  it('serves the copy to the owner: the Host is local, the copy cookie is stripped, Location and cookies are rewritten', async () => {
    const a = await starterAddress(await makeEnv('healthy', copyPort));
    const cookie = await ownerCookie(a);
    seen = [];
    const r = await call(a.host, {
      cookie: `${cookie}; app=1`,
      origin: `http://${a.host}`,
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe('the starter');
    expect(seen[0]).toEqual({
      host: `localhost:${copyPort}`,
      cookie: 'app=1',
      origin: `http://localhost:${copyPort}`,
    });
    const cookies = (r.headers['set-cookie'] ?? []).join('|');
    expect(cookies).toContain('sid=1');
    expect(cookies).not.toMatch(/domain=/i);
    expect(cookies).not.toContain('gw_copy=evil');
    expect(r.headers['x-robots-tag']).toBe('noindex, nofollow');
    const loc = await call(a.host, { cookie, path: '/redirect' });
    expect(loc.headers.location).toBe(`http://${a.host}/next`);
  });

  it('answers "not running" once the copy stopped, and the owner and everyone else lose it', async () => {
    const env = await makeEnv('healthy', copyPort);
    const a = await starterAddress(env);
    const cookie = await ownerCookie(a);
    expect((await call(a.host, { cookie })).status).toBe(200);
    await q(`UPDATE run_environments SET state='stopped' WHERE id=$1`, [env]);
    ctx().services.copyAddresses.envChanged(env);
    const stopped = await call(a.host, { cookie });
    expect(stopped.status).toBe(503);
    expect(stopped.body).toContain('This test copy is not running.');
    expect(stopped.body).not.toContain('the starter');
    // someone without the cookie is still sent to sign in, and then refused
    expect((await call(a.host)).status).toBe(302);
  });

  it('says the copy is starting, with a refresh, while it starts', async () => {
    // a computer that is online and can serve addresses: the copy is starting, not failed
    const runner = await w.connectRunner({ capabilities: [COPY_ADDRESS_CAPABILITY] });
    const env = await makeEnv('starting', null);
    const a = await starterAddress(env);
    const cookie = await ownerCookie(a);
    const r = await call(a.host, { cookie });
    runner.close();
    expect(r.status).toBe(503);
    expect(r.body).toContain('This test copy is starting.');
    expect(r.body).toContain('http-equiv="refresh"');
  });
});

describe('switching the listener on', () => {
  it('registers its close hooks before the app listens, then listens on its own port and closes cleanly', async () => {
    const { prepareCopyListener } = await import('../src/copy-address/boot.ts');
    const { createApp } = await import('../src/app.ts');
    const { loadConfig } = await import('../src/config.ts');
    const config = loadConfig({
      ...process.env,
      AOM_COPY_DOMAIN: 'copy.localhost',
      AOM_COPY_SCHEME: 'http',
    });
    const app = await createApp(config, { background: false });
    const start = prepareCopyListener(app, {
      ...config,
      host: '127.0.0.1',
      copy: { ...config.copy, port: 0 },
    });
    expect(start).not.toBeNull();
    await app.listen({ port: 0, host: '127.0.0.1' });
    await start?.();
    await app.close();
  });

  it('does nothing without a copy domain', async () => {
    const { prepareCopyListener } = await import('../src/copy-address/boot.ts');
    const config = { ...ctx().config, copy: { ...ctx().config.copy, domain: null } };
    expect(prepareCopyListener(w.t.app, config as never)).toBeNull();
  });
});
