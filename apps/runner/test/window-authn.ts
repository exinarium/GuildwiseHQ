import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { expect } from 'vitest';
import { LocalPasskeyStore } from '../src/window/local-passkeys.ts';
import { type Env, post } from './window-helpers.ts';

/** A software authenticator and the page's passkey routes, for tests that change settings the way the page must (A6). */

const b64u = (b: Buffer) => b.toString('base64url');
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest();

/** A software authenticator: an ES256 key, a credential id and a sign counter. */
export class Authn {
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

export const LH = (port: number) => ({ host: `localhost:${port}`, origin: `http://localhost:${port}` });
export const lpost = (port: number, path: string, body: unknown, extra: Record<string, string> = {}) =>
  post(port, path, body, { ...LH(port), ...extra });
export const bearerOf = (t: string) => ({ authorization: `Bearer ${t}` });

/** Starts a registration the way `approvals passkey add` does; returns the token. */
export function startRegistration(e: Env): { token: string; id: string } {
  const { rec, token } = new LocalPasskeyStore(e.dir, () => e.clock.t).addPending('Sam’s PC');
  return { token, id: rec.id };
}

/** Registers `a` through the page's routes. */
export async function register(e: Env, a: Authn): Promise<void> {
  const { token } = startRegistration(e);
  const o = await lpost(e.port, '/api/passkey/register/options', { token });
  expect(o.status).toBe(200);
  const body = a.create(e.port, o.json().challenge as string);
  const r = await lpost(e.port, '/api/passkey/register', { token, ...body });
  expect(r.status, r.text).toBe(200);
}

export async function signInPasskey(e: Env, a: Authn): Promise<string> {
  const c = (await lpost(e.port, '/api/passkey/session-challenge', {})).json();
  const r = await lpost(e.port, '/api/passkey/session', {
    nonce: c.nonce,
    ...a.get(e.port, c.challenge as string),
  });
  expect(r.status, r.text).toBe(200);
  return r.json().token as string;
}

/** The touch for one change, as the page does it: change-challenge, get(), then /api/passkey/change. */
export async function touch(
  e: Env,
  a: Authn,
  token: string,
  chg: unknown,
  o: { sign?: unknown; allowRefusedShape?: boolean } = {},
) {
  const c = await lpost(e.port, '/api/passkey/change-challenge', { change: chg }, bearerOf(token));
  // a change that is not on the page's list is refused at the challenge, before any touch
  if (o.allowRefusedShape && c.status === 403) return c;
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
