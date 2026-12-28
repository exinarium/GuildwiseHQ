import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type HeldRecord, heldVersion } from '../src/policy/held.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { readAudit } from '../src/window/audit.ts';
import {
  approvalsPair,
  approvalsPasskeyAdd,
  approvalsPasskeyList,
  approvalsPasskeyRemove,
  approvalsPort,
  passkeyRegistrationState,
  startPasskeyRegistration,
} from '../src/window/cli.ts';
import { LocalPasskeyStore } from '../src/window/local-passkeys.ts';
import { canonicalJson, changeHashOf, DeviceStore, passkeyChangeChallenge } from '../src/window/pairing.ts';
import { completeRegistration } from '../src/window/passkey-register.ts';
import type { ApprovalsWindow } from '../src/window/server.ts';
import {
  authed,
  change,
  type Env,
  http,
  makeEnv,
  newBrowser,
  post,
  signIn,
  startEnv,
} from './window-helpers.ts';

/** The approval passkey of this computer (GWP-249), over real HTTP, with a software authenticator. */

const open: ApprovalsWindow[] = [];
afterEach(async () => {
  while (open.length) await (open.pop() as ApprovalsWindow).close();
});
async function up(e: Env): Promise<ApprovalsWindow> {
  const w = await startEnv(e);
  open.push(w);
  return w;
}

const b64u = (b: Buffer) => b.toString('base64url');
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest();

/** A software authenticator: an ES256 key, a credential id and a sign counter. */
class Authn {
  readonly kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  readonly credId = randomBytes(16);
  count = 1;
  get id() {
    return b64u(this.credId);
  }
  spki() {
    return (this.kp.publicKey as KeyObject).export({ type: 'spki', format: 'der' }).toString('base64');
  }
  create(
    port: number,
    challenge: string,
    o: { type?: string; origin?: string; flags?: number; id?: Buffer; challenge?: string } = {},
  ) {
    const client = Buffer.from(
      JSON.stringify({
        type: o.type ?? 'webauthn.create',
        challenge: o.challenge ?? challenge,
        origin: o.origin ?? `http://localhost:${port}`,
        crossOrigin: false,
      }),
    );
    const head = Buffer.alloc(37);
    sha('localhost').copy(head, 0);
    head[32] = o.flags ?? 0x45;
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.credId.length);
    const authData = Buffer.concat([head, Buffer.alloc(16), idLen, o.id ?? this.credId, Buffer.alloc(10)]);
    return {
      credentialId: this.id,
      clientDataJSON: b64u(client),
      authenticatorData: b64u(authData),
      publicKey: this.spki(),
      alg: -7,
    };
  }
  get(port: number, challenge: string, o: { count?: number; flags?: number } = {}) {
    const client = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin: `http://localhost:${port}`,
        crossOrigin: false,
      }),
    );
    const auth = Buffer.alloc(37);
    sha('localhost').copy(auth, 0);
    auth[32] = o.flags ?? 0x05;
    auth.writeUInt32BE(o.count ?? this.count++, 33);
    const data = Buffer.concat([auth, sha(client)]);
    return {
      credentialId: this.id,
      authenticatorData: b64u(auth),
      clientDataJSON: b64u(client),
      signature: b64u(sign('sha256', data, this.kp.privateKey as KeyObject)),
    };
  }
}

const LH = (port: number) => ({ host: `localhost:${port}`, origin: `http://localhost:${port}` });
const lpost = (port: number, path: string, body: unknown, extra: Record<string, string> = {}) =>
  post(port, path, body, { ...LH(port), ...extra });
const bearerOf = (t: string) => ({ authorization: `Bearer ${t}` });

/** Starts a registration the way `approvals passkey add` does; returns the token. */
function startRegistration(e: Env): { token: string; id: string } {
  const { rec, token } = new LocalPasskeyStore(e.dir, () => e.clock.t).addPending('Sam’s PC');
  return { token, id: rec.id };
}

/** Registers `a` through the page's routes. */
async function register(e: Env, a: Authn): Promise<void> {
  const { token } = startRegistration(e);
  const o = await lpost(e.port, '/api/passkey/register/options', { token });
  expect(o.status).toBe(200);
  const body = a.create(e.port, o.json().challenge as string);
  const r = await lpost(e.port, '/api/passkey/register', { token, ...body });
  expect(r.status, r.text).toBe(200);
}

async function signInPasskey(e: Env, a: Authn): Promise<string> {
  const c = (await lpost(e.port, '/api/passkey/session-challenge', {})).json();
  const r = await lpost(e.port, '/api/passkey/session', {
    nonce: c.nonce,
    ...a.get(e.port, c.challenge as string),
  });
  expect(r.status, r.text).toBe(200);
  return r.json().token as string;
}

function heldItem(e: Env, id: string): HeldRecord {
  const at = new Date(e.clock.t).toISOString();
  const r: HeldRecord = {
    id,
    kind: 'deploy.exec',
    pairing: '/data/p1',
    summary: `Publish ${id}`,
    detail: 'deploy',
    commandHash: id.padEnd(64, 'c').slice(0, 64),
    createdAt: at,
    expiresAt: new Date(e.clock.t + 3_600_000).toISOString(),
    replay: { type: 'command', body: {} },
    state: 'held',
  };
  e.held.put(r);
  return r;
}

/** The touch for one change, as the page does it: change-challenge, get(), then /api/passkey/change. */
async function touch(e: Env, a: Authn, token: string, chg: unknown, o: { sign?: unknown } = {}) {
  const c = await lpost(e.port, '/api/passkey/change-challenge', { change: chg }, bearerOf(token));
  expect(c.status, c.text).toBe(200);
  const j = c.json();
  const asr = a.get(e.port, j.challenge as string);
  return lpost(
    e.port,
    '/api/passkey/change',
    { change: o.sign ?? chg, nonce: j.nonce, ...asr },
    bearerOf(token),
  );
}

describe('registration', () => {
  it('stores the credential only under the runner window dir (sealed, 600) and lists it', async () => {
    const e = await makeEnv();
    ensurePolicyKey(e.dir);
    await up(e);
    const a = new Authn();
    await register(e, a);
    const file = join(e.dir, 'window', 'passkeys.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    expect(stored.integrity).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.passkeys).toHaveLength(1);
    expect(new LocalPasskeyStore(e.dir).list()[0]).toMatchObject({
      credentialId: a.id,
      rpId: 'localhost',
      origin: `http://localhost:${e.port}`,
      name: 'Sam’s PC',
    });
    expect((await http(e.port, '/api/hello')).json().approvalPasskey).toBe(true);
    expect(readAudit(e.dir).find((l) => l.action === 'passkey.register')).toMatchObject({
      method: 'setup-passkey',
      device: `passkey:${a.id.slice(0, 12)}`,
    });
  });

  it('a planted or badly sealed file trusts nothing', async () => {
    const e = await makeEnv();
    ensurePolicyKey(e.dir);
    await up(e);
    const a = new Authn();
    await register(e, a);
    const file = join(e.dir, 'window', 'passkeys.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ passkeys: j.passkeys }));
    expect(new LocalPasskeyStore(e.dir).list()).toEqual([]);
    writeFileSync(file, JSON.stringify({ ...j, integrity: 'f'.repeat(64) }));
    expect(new LocalPasskeyStore(e.dir).list()).toEqual([]);
  });

  it('each bad registration is refused, nothing is stored, and the token is used up', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    const cases: Array<[string, (c: string) => Record<string, unknown>]> = [
      ['wrong type', (c) => a.create(e.port, c, { type: 'webauthn.get' })],
      ['wrong challenge', (c) => a.create(e.port, c, { challenge: 'x'.repeat(43) })],
      ['wrong origin', (c) => a.create(e.port, c, { origin: `http://127.0.0.1:${e.port}` })],
      ['other port', (c) => a.create(e.port, c, { origin: `http://localhost:${e.port + 1}` })],
      ['no UV', (c) => a.create(e.port, c, { flags: 0x41 })],
      ['no attested credential', (c) => a.create(e.port, c, { flags: 0x05 })],
      ['credential id mismatch', (c) => a.create(e.port, c, { id: randomBytes(16) })],
      ['bad key', (c) => ({ ...a.create(e.port, c), publicKey: 'AAAA' })],
      ['bad alg', (c) => ({ ...a.create(e.port, c), alg: -257 })],
    ];
    for (const [label, make] of cases) {
      const { token } = startRegistration(e);
      const o = await lpost(e.port, '/api/passkey/register/options', { token });
      const r = await lpost(e.port, '/api/passkey/register', {
        token,
        ...make(o.json().challenge as string),
      });
      expect(r.status, label).toBe(400);
      // used up: a second try with the same token is refused
      const again = await lpost(e.port, '/api/passkey/register/options', { token });
      expect(again.status, label).toBe(403);
    }
    expect(new LocalPasskeyStore(e.dir).list()).toEqual([]);
    expect(readAudit(e.dir).filter((l) => l.action === 'passkey.refused')).toHaveLength(cases.length);
  });

  it('a wrong, reused or expired token gets nothing', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    expect((await lpost(e.port, '/api/passkey/register/options', { token: 'n'.repeat(32) })).status).toBe(
      403,
    );
    await register(e, a);
    const { token } = startRegistration(e);
    e.clock.t += 11 * 60_000;
    expect((await lpost(e.port, '/api/passkey/register/options', { token })).status).toBe(403);
  });

  it('the page reports a cancelled prompt: state failed with the reason, nothing stored', async () => {
    const e = await makeEnv();
    await up(e);
    const { token, id } = startRegistration(e);
    await lpost(e.port, '/api/passkey/register/options', { token });
    expect((await lpost(e.port, '/api/passkey/register/failed', { token, reason: 'cancelled' })).status).toBe(
      200,
    );
    expect(new LocalPasskeyStore(e.dir).pendingById(id)).toMatchObject({
      state: 'failed',
      reason: 'cancelled',
    });
    expect(new LocalPasskeyStore(e.dir).list()).toEqual([]);
  });

  it('at most 5 passkeys, and the same credential twice is refused', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    const { token } = startRegistration(e);
    const o = await lpost(e.port, '/api/passkey/register/options', { token });
    const r = await lpost(e.port, '/api/passkey/register', {
      token,
      ...a.create(e.port, o.json().challenge as string),
    });
    expect(r.status).toBe(400);
    for (let i = 0; i < 4; i++) await register(e, new Authn());
    const { token: t2 } = startRegistration(e);
    const o2 = await lpost(e.port, '/api/passkey/register/options', { token: t2 });
    const r2 = await lpost(e.port, '/api/passkey/register', {
      token: t2,
      ...new Authn().create(e.port, o2.json().challenge as string),
    });
    expect(r2.status).toBe(400);
    expect(new LocalPasskeyStore(e.dir).list()).toHaveLength(5);
  });
});

describe('hosts', () => {
  it('the passkey routes answer only on localhost; the origin must match the host', async () => {
    const e = await makeEnv();
    await up(e);
    expect((await post(e.port, '/api/passkey/session-challenge', {})).status).toBe(421);
    // Host localhost with an Origin of the IP address is refused
    expect(
      (await post(e.port, '/api/passkey/session-challenge', {}, { host: `localhost:${e.port}` })).status,
    ).toBe(403);
    expect(
      (await post(e.port, '/api/passkey/session-challenge', {}, { host: `evil.test:${e.port}` })).status,
    ).toBe(421);
    expect((await lpost(e.port, '/api/passkey/session-challenge', {})).status).toBe(200);
  });
});

describe('sign-in and approving', () => {
  it('approves with a touch, on a machine that never paired a browser, and audits the setup passkey', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    expect(new DeviceStore(e.dir).devices()).toEqual([]);
    const item = heldItem(e, 'abc123def0');
    const token = await signInPasskey(e, a);
    const st = (await authed(e.port, token, '/api/state')).json() as { status: { session: string } };
    expect(st.status.session).toBe('setup-passkey');
    const r = await touch(e, a, token, { action: 'held.approve', id: item.id, version: heldVersion(item) });
    expect(r.status, r.text).toBe(200);
    expect(e.held.get(item.id)?.state).toBe('approved');
    const line = readAudit(e.dir).find((l) => l.action === 'held.approve');
    expect(line).toMatchObject({
      method: 'setup-passkey',
      device: `passkey:${a.id.slice(0, 12)}`,
      target: `deploy.exec ${item.id}`,
    });
  });

  it('an assertion made for one item cannot approve another (refused and audited)', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    const x = heldItem(e, 'aaaaaa1111');
    const y = heldItem(e, 'bbbbbb2222');
    const token = await signInPasskey(e, a);
    const r = await touch(
      e,
      a,
      token,
      { action: 'held.approve', id: x.id, version: heldVersion(x) },
      { sign: { action: 'held.approve', id: y.id, version: heldVersion(y) } },
    );
    expect(r.status).toBe(403);
    expect(e.held.get(y.id)?.state).toBe('held');
    expect(e.held.get(x.id)?.state).toBe('held');
    expect(
      readAudit(e.dir).find((l) => l.action === 'passkey.refused' && String(l.target).includes(y.id)),
    ).toBeTruthy();
  });

  it('a changed item (another version) is refused after the touch and audited', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    const x = heldItem(e, 'aaaaaa1111');
    const token = await signInPasskey(e, a);
    const r = await touch(e, a, token, { action: 'held.approve', id: x.id, version: 'f'.repeat(64) });
    expect(r.status).toBe(409);
    expect(e.held.get(x.id)?.state).toBe('held');
    expect(
      readAudit(e.dir).some((l) => l.action === 'passkey.refused' && String(l.target).includes(x.id)),
    ).toBe(true);
  });

  it('a challenge is single use, and a lower sign count is refused', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    const x = heldItem(e, 'aaaaaa1111');
    const token = await signInPasskey(e, a);
    const chg = { action: 'held.approve', id: x.id, version: heldVersion(x) };
    const c = (await lpost(e.port, '/api/passkey/change-challenge', { change: chg }, bearerOf(token))).json();
    const asr = a.get(e.port, c.challenge as string);
    const first = await lpost(
      e.port,
      '/api/passkey/change',
      { change: chg, nonce: c.nonce, ...asr },
      bearerOf(token),
    );
    expect(first.status).toBe(200);
    const replay = await lpost(
      e.port,
      '/api/passkey/change',
      { change: chg, nonce: c.nonce, ...asr },
      bearerOf(token),
    );
    expect(replay.status).toBe(403);
    // a sign count that went backwards (a cloned authenticator)
    const y = heldItem(e, 'bbbbbb2222');
    const chg2 = { action: 'held.approve', id: y.id, version: heldVersion(y) };
    const c2 = (
      await lpost(e.port, '/api/passkey/change-challenge', { change: chg2 }, bearerOf(token))
    ).json();
    const low = await lpost(
      e.port,
      '/api/passkey/change',
      { change: chg2, nonce: c2.nonce, ...a.get(e.port, c2.challenge as string, { count: 1 }) },
      bearerOf(token),
    );
    expect(low.status).toBe(403);
    expect(e.held.get(y.id)?.state).toBe('held');
  });

  it('refusing works on the passkey session without a second touch; widening needs the touch', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    const x = heldItem(e, 'aaaaaa1111');
    const token = await signInPasskey(e, a);
    // the plain route refuses to approve or widen on a passkey session
    expect(
      (await change(e.port, token, { action: 'held.approve', id: x.id, version: heldVersion(x) })).status,
    ).toBe(403);
    expect(
      (await change(e.port, token, { action: 'devops.grant', orgId: '0190a000-0000-7000-8000-00000000000a' }))
        .status,
    ).toBe(403);
    const d = await change(e.port, token, { action: 'held.deny', id: x.id });
    expect(d.status, d.text).toBe(200);
    expect(e.held.get(x.id)?.state).toBe('denied');
    expect(readAudit(e.dir).find((l) => l.action === 'held.deny')).toMatchObject({ method: 'setup-passkey' });
    // a DevOps grant goes through a touch
    const g = await touch(e, a, token, {
      action: 'devops.grant',
      orgId: '0190a000-0000-7000-8000-00000000000a',
    });
    expect(g.status, g.text).toBe(200);
  });

  it('the sign-in challenge is single use, and a paired browser is not a passkey session', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    const c = (await lpost(e.port, '/api/passkey/session-challenge', {})).json();
    const asr = a.get(e.port, c.challenge as string);
    expect((await lpost(e.port, '/api/passkey/session', { nonce: c.nonce, ...asr })).status).toBe(200);
    expect((await lpost(e.port, '/api/passkey/session', { nonce: c.nonce, ...asr })).status).toBe(401);
    const other = new Authn();
    const c2 = (await lpost(e.port, '/api/passkey/session-challenge', {})).json();
    expect(
      (
        await lpost(e.port, '/api/passkey/session', {
          nonce: c2.nonce,
          ...other.get(e.port, c2.challenge as string),
        })
      ).status,
    ).toBe(401);
  });
});

describe('removing the passkey', () => {
  it('ends its sessions and approves nothing afterwards (page and CLI)', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    const x = heldItem(e, 'aaaaaa1111');
    const token = await signInPasskey(e, a);
    const rm = await change(e.port, token, { action: 'localPasskey.remove', credentialId: a.id });
    expect(rm.status, rm.text).toBe(200);
    expect(new LocalPasskeyStore(e.dir).list()).toEqual([]);
    expect((await authed(e.port, token, '/api/state')).status).toBe(401);
    const c = (await lpost(e.port, '/api/passkey/session-challenge', {})).json();
    expect(
      (
        await lpost(e.port, '/api/passkey/session', {
          nonce: c.nonce,
          ...a.get(e.port, c.challenge as string),
        })
      ).status,
    ).toBe(401);
    expect(e.held.get(x.id)?.state).toBe('held');

    // the CLI: remove by prefix
    const b = new Authn();
    await register(e, b);
    const out: string[] = [];
    const d = { dir: e.dir, instance: 'uat', now: () => e.clock.t, out: (l: string) => out.push(l) };
    expect(() => approvalsPasskeyRemove(d, 'zz', false)).toThrow(/use:/);
    approvalsPasskeyRemove(d, b.id.slice(0, 8), false);
    expect(new LocalPasskeyStore(e.dir).list()).toEqual([]);
    expect(
      readAudit(e.dir)
        .filter((l) => l.action === 'passkey.remove')
        .map((l) => l.method),
    ).toEqual(['setup-passkey', 'cli']);
  });
});

describe('coexistence', () => {
  it('a paired browser still signs in and approves while a passkey is registered', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    await register(e, a);
    const b = await newBrowser();
    const r = await post(e.port, '/api/pair', { spki: b.spki });
    await approvalsPair(
      { dir: e.dir, instance: 'uat', now: () => e.clock.t, out: () => {}, ask: async () => 'yes' },
      r.json().code as string,
    );
    const s = await signIn(e.port, b);
    expect(s.status).toBe(200);
    const x = heldItem(e, 'aaaaaa1111');
    const ok = await change(e.port, s.json().token as string, {
      action: 'held.approve',
      id: x.id,
      version: heldVersion(x),
    });
    expect(ok.status, ok.text).toBe(200);
    const line = readAudit(e.dir).find((l) => l.action === 'held.approve');
    expect(line?.device).toBe(b.keyHash.slice(0, 12));
    expect(line?.method).toBeUndefined();
  });

  it('moving the port forgets the passkeys', async () => {
    const e = await makeEnv();
    await up(e);
    await register(e, new Authn());
    const out: string[] = [];
    await approvalsPort(
      { dir: e.dir, instance: 'uat', now: () => e.clock.t, out: (l) => out.push(l), ask: async () => 'yes' },
      String(e.port + 1),
    );
    expect(new LocalPasskeyStore(e.dir).list()).toEqual([]);
    expect(out.join('\n')).toContain('approval passkey');
    expect(readAudit(e.dir).find((l) => l.action === 'port')).toMatchObject({ before: { passkeys: 1 } });
  });
});

describe('request binding', () => {
  it('the challenge covers the instance, port, credential, nonce and the exact change (group members too)', () => {
    const g = (v: string) => ({
      action: 'held.approveGroup',
      id: 'group-x',
      hash: 'a'.repeat(64),
      members: [
        { id: 'aaaaaa', version: v.repeat(64) },
        { id: 'bbbbbb', version: 'c'.repeat(64) },
      ],
    });
    expect(changeHashOf(g('d'))).not.toBe(changeHashOf(g('e')));
    // key order does not matter
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    const base = passkeyChangeChallenge('uat', 4000, 'cred', 'n1', changeHashOf(g('d')));
    expect(passkeyChangeChallenge('prod', 4000, 'cred', 'n1', changeHashOf(g('d')))).not.toBe(base);
    expect(passkeyChangeChallenge('uat', 4001, 'cred', 'n1', changeHashOf(g('d')))).not.toBe(base);
    expect(passkeyChangeChallenge('uat', 4000, 'other', 'n1', changeHashOf(g('d')))).not.toBe(base);
    expect(passkeyChangeChallenge('uat', 4000, 'cred', 'n2', changeHashOf(g('d')))).not.toBe(base);
    expect(passkeyChangeChallenge('uat', 4000, 'cred', 'n1', changeHashOf(g('e')))).not.toBe(base);
  });
});

describe('approvals passkey CLI', () => {
  it('add --json prints waiting then done, and list shows no public key', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    const out: string[] = [];
    const store = new LocalPasskeyStore(e.dir, () => e.clock.t);
    let n = 0;
    const d = {
      dir: e.dir,
      instance: 'uat',
      now: () => e.clock.t,
      out: (l: string) => out.push(l),
      sleep: async () => {
        // the page: opens, then registers
        if (n++ > 0) return;
        const url = JSON.parse(out[0] as string).url as string;
        const token = url.split('#passkey-new=')[1] as string;
        const p = store.pendingByToken(token) as NonNullable<ReturnType<typeof store.pendingByToken>>;
        store.setPending(p.id, { state: 'opened' });
        const r = completeRegistration(store, p, a.create(e.port, p.challenge), {
          port: e.port,
          now: e.clock.t,
        });
        expect(r.ok).toBe(true);
      },
    };
    const code = await approvalsPasskeyAdd(d, { json: true, name: 'Sam’s PC' });
    expect(code).toBe(0);
    const lines = out.map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ state: 'waiting' });
    expect(lines[0].url).toMatch(new RegExp(`^http://localhost:${e.port}/#passkey-new=[A-Za-z0-9_-]{20,}$`));
    expect(lines.at(-1)).toEqual({ state: 'done', credentialId: a.id.slice(0, 12), name: 'Sam’s PC' });
    const listed: string[] = [];
    approvalsPasskeyList({ ...d, out: (l) => listed.push(l) }, { json: true });
    expect(JSON.parse(listed[0] as string).passkeys[0]).toEqual({
      id: a.id.slice(0, 12),
      name: 'Sam’s PC',
      createdAt: expect.any(String),
    });
    expect(listed[0]).not.toContain(a.spki());
  });

  it('add --json ends with failed (exit 2) when the page reports a cancel, and stores nothing', async () => {
    const e = await makeEnv();
    await up(e);
    const out: string[] = [];
    const store = new LocalPasskeyStore(e.dir, () => e.clock.t);
    const d = {
      dir: e.dir,
      instance: 'uat',
      now: () => e.clock.t,
      out: (l: string) => out.push(l),
      sleep: async () => {
        const p = store.pending()[0] as NonNullable<ReturnType<typeof store.pending>[number]>;
        store.setPending(p.id, { state: 'failed', reason: 'cancelled' });
      },
    };
    expect(await approvalsPasskeyAdd(d, { json: true })).toBe(2);
    expect(JSON.parse(out.at(-1) as string)).toEqual({ state: 'failed', reason: 'cancelled' });
    expect(store.list()).toEqual([]);
  });

  it('add needs the page to have a port, and is refused in an agent session', async () => {
    const e = await makeEnv({ dir: undefined });
    const d = { dir: join(e.dir, 'nowhere'), instance: 'uat', out: () => {} };
    await expect(approvalsPasskeyAdd(d, {})).rejects.toThrow(/Start the Guildwise app/);
    const prev = process.env.AOM_SHIFT_TOKEN;
    process.env.AOM_SHIFT_TOKEN = 'x';
    try {
      await expect(approvalsPasskeyAdd({ ...d, dir: e.dir }, {})).rejects.toThrow(/agent session/);
    } finally {
      if (prev === undefined) delete process.env.AOM_SHIFT_TOKEN;
      else process.env.AOM_SHIFT_TOKEN = prev;
    }
  });

  it('the desktop app path: start (as the runner) gives an id and the page link; the state follows the page to done', async () => {
    const e = await makeEnv();
    await up(e);
    const a = new Authn();
    const now = () => e.clock.t;
    const store = new LocalPasskeyStore(e.dir, now);
    const { id, url } = startPasskeyRegistration(e.dir, 'desk', now);
    expect(url).toMatch(new RegExp(`^http://localhost:${e.port}/#passkey-new=[A-Za-z0-9_-]{20,}$`));
    expect(passkeyRegistrationState(e.dir, id, now)).toMatchObject({ state: 'waiting' });
    // the state never repeats the one-time token
    expect(JSON.stringify(passkeyRegistrationState(e.dir, id, now))).not.toContain(
      url.split('=')[1] as string,
    );
    const p = store.pendingByToken(url.split('#passkey-new=')[1]) as NonNullable<
      ReturnType<typeof store.pendingByToken>
    >;
    store.setPending(p.id, { state: 'opened' });
    expect(passkeyRegistrationState(e.dir, id, now)).toEqual({ state: 'opened' });
    expect(
      completeRegistration(store, p, a.create(e.port, p.challenge), { port: e.port, now: e.clock.t }).ok,
    ).toBe(true);
    expect(passkeyRegistrationState(e.dir, id, now)).toEqual({
      state: 'done',
      credentialId: a.id.slice(0, 12),
      name: 'desk',
    });
    expect(store.list().map((k) => k.name)).toEqual(['desk']);
  });

  it('the desktop app path: a cancel reads as failed with the runner reason; an unknown id as expired', async () => {
    const e = await makeEnv();
    await up(e);
    const now = () => e.clock.t;
    const { id } = startPasskeyRegistration(e.dir, undefined, now);
    new LocalPasskeyStore(e.dir, now).setPending(id, { state: 'failed', reason: 'no_authenticator' });
    expect(passkeyRegistrationState(e.dir, id, now)).toEqual({ state: 'failed', reason: 'no_authenticator' });
    expect(new LocalPasskeyStore(e.dir, now).list()).toEqual([]);
    expect(passkeyRegistrationState(e.dir, 'B'.repeat(22), now)).toEqual({
      state: 'failed',
      reason: 'expired',
    });
    expect(() => startPasskeyRegistration(join(e.dir, 'nowhere'), 'x', now)).toThrow(
      /Start the Guildwise app/,
    );
  });
});
