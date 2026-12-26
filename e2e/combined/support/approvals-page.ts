import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { request } from 'node:http';
import { LocalPasskeyStore } from '../../../apps/runner/src/window/local-passkeys.ts';
import { DeviceStore, signedText } from '../../../apps/runner/src/window/pairing.ts';

const b64u = (b: Buffer) => b.toString('base64url');
const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest();

/**
 * A software platform authenticator for the approval passkey of this computer: ES256, relying party `localhost`, user
 * present and verified on every use (what a laptop's fingerprint key answers). Same shapes as a browser's
 * `navigator.credentials.create/get`, sent the way the page's window.js sends them.
 */
class SoftLocalPasskey {
  private readonly kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  private readonly credId = randomBytes(16);
  private count = 1;

  constructor(private readonly origin: string) {}

  create(challenge: string) {
    const client = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge, origin: this.origin, crossOrigin: false }),
    );
    const head = Buffer.alloc(37);
    sha256('localhost').copy(head, 0);
    head[32] = 0x45; // UP, UV, attested credential data
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.credId.length);
    return {
      credentialId: b64u(this.credId),
      clientDataJSON: b64u(client),
      authenticatorData: b64u(Buffer.concat([head, Buffer.alloc(16), idLen, this.credId, Buffer.alloc(10)])),
      publicKey: (this.kp.publicKey as KeyObject).export({ type: 'spki', format: 'der' }).toString('base64'),
      alg: -7,
    };
  }

  get(challenge: string) {
    const client = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin: this.origin, crossOrigin: false }),
    );
    const auth = Buffer.alloc(37);
    sha256('localhost').copy(auth, 0);
    auth[32] = 0x05; // UP, UV
    auth.writeUInt32BE(this.count++, 33);
    return {
      credentialId: b64u(this.credId),
      authenticatorData: b64u(auth),
      clientDataJSON: b64u(client),
      signature: b64u(sign('sha256', Buffer.concat([auth, sha256(client)]), this.kp.privateKey as KeyObject)),
    };
  }
}

/**
 * A client of the runner's real approvals page (apps/runner/src/window/server.ts): the same device-key sign-in a browser
 * does (ECDSA P-256, a nonce signed over `gw-approvals|<instance>|<port>|<nonce>`). The one step a person does at the
 * keyboard, `guildwise-runner approvals pair <code>` + typing "yes", is the product's own `DeviceStore.confirmPending`
 * on the same policy dir (the CLI needs a terminal for the typed yes).
 */
export interface PageState {
  header: { instance: string };
  waiting: Array<{
    id: string;
    version: string;
    kind: string;
    summary: string;
    detail: string;
    note?: string;
  }>;
  blocked: Array<{
    requestId: string;
    switch: string;
    switchLabel: string;
    agentName: string;
    summary: string;
    command?: string;
  }>;
  status: { connected: boolean; policyError?: string };
  allows: {
    devopsInstall: boolean;
    devopsRequests: string;
    toolInstall: boolean;
    hygiene: boolean;
    ceiling: { docker: boolean; containerEgress: boolean; mountRoots: string[] };
  };
}

export class ApprovalsPage {
  private token = '';
  private readonly origin: string;

  constructor(
    private readonly port: number,
    private readonly policyDir: string,
  ) {
    this.origin = `http://127.0.0.1:${port}`;
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    auth = true,
  ): Promise<{ status: number; json: any }> {
    const res = await fetch(`${this.origin}${path}`, {
      method,
      headers: {
        ...(method === 'POST' ? { 'content-type': 'application/json', origin: this.origin } : {}),
        ...(auth && this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }

  /** Pairs this client as a browser and signs in (once). */
  async signIn(): Promise<void> {
    if (this.token) return;
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const der = publicKey.export({ type: 'spki', format: 'der' });
    const pair = await this.call('POST', '/api/pair', { spki: der.toString('base64') }, false);
    if (pair.status !== 200)
      throw new Error(`approvals page pairing: ${pair.status} ${JSON.stringify(pair.json)}`);
    new DeviceStore(this.policyDir).confirmPending(pair.json.code as string);
    const hello = (await this.call('GET', '/api/hello', undefined, false)).json as { instance: string };
    const { nonce } = (await this.call('GET', '/api/challenge', undefined, false)).json as { nonce: string };
    const sig = sign('sha256', Buffer.from(signedText(hello.instance, this.port, nonce)), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64');
    const keyHash = createHash('sha256').update(der).digest('hex');
    const session = await this.call('POST', '/api/session', { keyHash, nonce, sig }, false);
    if (session.status !== 200)
      throw new Error(`approvals page sign-in: ${session.status} ${JSON.stringify(session.json)}`);
    this.token = session.json.token as string;
  }

  async state(): Promise<PageState> {
    await this.signIn();
    const r = await this.call('GET', '/api/state');
    if (r.status !== 200) throw new Error(`approvals page state: ${r.status}`);
    return r.json as PageState;
  }

  async change(body: Record<string, unknown>): Promise<{ status: number; json: any }> {
    await this.signIn();
    return this.call('POST', '/api/change', body);
  }

  // ---- the approval passkey of this computer (the safety settings change only after its touch)

  private passkey?: SoftLocalPasskey;
  private passkeySession = '';

  /** A same-origin JSON POST to the page on `http://localhost:<port>` (the passkey routes answer only there). */
  private localPost(path: string, body: unknown, bearer = ''): Promise<{ status: number; json: any }> {
    const host = `localhost:${this.port}`;
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: this.port,
          path,
          method: 'POST',
          setHost: false,
          headers: {
            host,
            origin: `http://${host}`,
            'content-type': 'application/json',
            'sec-fetch-site': 'same-origin',
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: unknown = {};
            try {
              json = JSON.parse(text);
            } catch {
              json = { text };
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  }

  /**
   * Registers this computer's approval passkey (once) and signs in with it. The registration starts the way
   * `guildwise-runner approvals passkey add` starts it (the product's own LocalPasskeyStore on the same policy dir); the
   * page then completes it with the authenticator's answer, as window.js does.
   */
  async signInWithPasskey(): Promise<void> {
    if (this.passkeySession) return;
    const origin = `http://localhost:${this.port}`;
    if (!this.passkey) {
      const key = new SoftLocalPasskey(origin);
      const { token } = new LocalPasskeyStore(this.policyDir).addPending('Combined test key');
      const o = await this.localPost('/api/passkey/register/options', { token });
      if (o.status !== 200) throw new Error(`passkey options: ${o.status} ${JSON.stringify(o.json)}`);
      const r = await this.localPost('/api/passkey/register', { token, ...key.create(o.json.challenge) });
      if (r.status !== 200) throw new Error(`passkey register: ${r.status} ${JSON.stringify(r.json)}`);
      this.passkey = key;
    }
    const c = await this.localPost('/api/passkey/session-challenge', {});
    if (c.status !== 200) throw new Error(`passkey session challenge: ${c.status}`);
    const s = await this.localPost('/api/passkey/session', {
      nonce: c.json.nonce,
      ...this.passkey.get(c.json.challenge),
    });
    if (s.status !== 200) throw new Error(`passkey sign-in: ${s.status} ${JSON.stringify(s.json)}`);
    this.passkeySession = s.json.token as string;
  }

  /** One change confirmed with a touch of the approval passkey: change-challenge, the touch, then /api/passkey/change. */
  async changeWithPasskey(body: Record<string, unknown>): Promise<{ status: number; json: any }> {
    await this.signInWithPasskey();
    let c = await this.localPost('/api/passkey/change-challenge', { change: body }, this.passkeySession);
    if (c.status === 401) {
      // the passkey session lapsed while the scenario waited (30 minutes idle): sign in again with the same passkey
      this.passkeySession = '';
      await this.signInWithPasskey();
      c = await this.localPost('/api/passkey/change-challenge', { change: body }, this.passkeySession);
    }
    if (c.status !== 200) return c;
    const touch = (this.passkey as SoftLocalPasskey).get(c.json.challenge);
    return this.localPost(
      '/api/passkey/change',
      { change: body, nonce: c.json.nonce, ...touch },
      this.passkeySession,
    );
  }

  /** Approves the version of the item as the page shows it now (a yes is bound to what was shown), or `version` when given. */
  approve = async (id: string, version?: string) => {
    const v = version ?? (await this.state()).waiting.find((w) => w.id === id)?.version ?? '';
    return this.change({ action: 'held.approve', id, version: v });
  };
  deny = (id: string) => this.change({ action: 'held.deny', id });
}
