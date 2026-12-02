import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalChallengePreimage, type HeldItem } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { Approvals } from '../src/policy/approvals.ts';
import { sha256Hex } from '../src/policy/deploy-pin.ts';
import { HeldStore, heldAction, heldVersion } from '../src/policy/held.ts';
import { PasskeyStore } from '../src/policy/passkey-store.ts';
import type { TrustedPasskey } from '../src/policy/schema.ts';
import { PolicyStore } from '../src/policy/store.ts';

const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const PAIRING = '/data/pairing-1';
const WS = '0190a000-0000-7000-8000-0000000000aa';
const WS2 = '0190a000-0000-7000-8000-0000000000bb';
const PROJECT = '0190a000-0000-7000-8000-0000000000cc';
const RP = 'hq.example';
const ORIGIN = 'https://hq.example';
const H = (s: string) => sha256Hex(s);

const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const TRUSTED: TrustedPasskey = {
  credentialId: 'cred-one',
  publicKey: (kp.publicKey as KeyObject).export({ type: 'spki', format: 'der' }).toString('base64'),
  alg: -7,
  rpId: RP,
  origin: ORIGIN,
  signCount: 0,
  workstationId: WS,
};
let count = 1;

/** A WebAuthn assertion over `challenge`, as an authenticator would make it (UP + UV, rising sign count). */
function assertion(
  itemId: string,
  challenge: string,
  extra: { requestHash?: string; credentialId?: string } = {},
) {
  const client = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN, crossOrigin: false }),
  );
  const auth = Buffer.alloc(37);
  createHash('sha256').update(RP).digest().copy(auth, 0);
  auth[32] = 0x05;
  auth.writeUInt32BE(count++, 33);
  const data = Buffer.concat([auth, createHash('sha256').update(client).digest()]);
  return {
    itemId,
    credentialId: extra.credentialId ?? TRUSTED.credentialId,
    authenticatorData: auth.toString('base64url'),
    clientDataJSON: client.toString('base64url'),
    signature: sign('sha256', data, kp.privateKey as KeyObject).toString('base64url'),
    ...(extra.requestHash ? { requestHash: extra.requestHash } : {}),
  };
}

function env(o: { workstationId?: string; dir?: string; trusted?: TrustedPasskey[] } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'aom-pk-'));
  const store = new PolicyStore(dir);
  if (!o.dir) store.write({ ...store.get(), setupDone: true, passkeys: o.trusted ?? [TRUSTED] });
  const held = new HeldStore(dir);
  const sent: Array<{ items: HeldItem[] }> = [];
  const executed: string[] = [];
  const audit: Array<{ action: string; target: string; device?: string; after?: unknown }> = [];
  const approvals = new Approvals({
    policy: store,
    held,
    passkeys: new PasskeyStore(dir),
    pairing: PAIRING,
    serverOrigin: ORIGIN,
    send: (_t, p) => sent.push(p),
    execute: async (r) => {
      executed.push(r.id);
    },
    refuse: () => {},
    log: quiet,
    cli: 'guildwise-runner',
    workstationId: o.workstationId ?? WS,
    audit: (e) => audit.push(e),
  });
  const last = (id: string) => sent.at(-1)?.items.find((i) => i.id === id);
  return { dir, store, held, approvals, sent, executed, audit, last };
}
type Env = ReturnType<typeof env>;

const recipe = (a: Env, project = PROJECT) =>
  a.approvals.hold({
    decision: {
      action: 'hold',
      kind: 'test.recipe_egress',
      summary: 'internet for the test services of APP',
      detail: 'recipe text',
      commandHash: H(`recipe${project}`),
    },
    replay: { type: 'test.recipe', body: { projectId: project, text: 'x', digests: [] } },
  });

const tool = heldAction('tool.install', 'install Node.js 22.23.5 (checksum-verified download)', {
  tool: 'node',
  name: 'Node.js',
  version: '22.23.5',
  url: 'https://nodejs.org/dist/v22.23.5/node.tar.xz',
  checksum: `sha256:${H('node')}`,
});
const deps = heldAction('deps.install', 'install dependencies of App', {
  repo: 'github.com/acme/app',
  dir: '.',
  command: 'pnpm install --frozen-lockfile',
  lockfile: `pnpm-lock.yaml sha256:${H('lock')}`,
  scripts: 'script-free',
});

const envEnsure = (a: Env, actions = [tool, deps], commandId = 'c1') =>
  a.approvals.hold({
    decision: {
      action: 'hold',
      kind: 'env.ensure',
      summary: 'prepare the environment',
      detail: 'installs',
      commandHash: H(commandId),
    },
    commandId,
    replay: {
      type: 'command',
      body: {
        command: 'env.ensure',
        payload: {
          requestId: commandId,
          projectId: PROJECT,
          repos: [{ repoId: commandId, name: 'App', remoteUrlNormalized: 'github.com/acme/app' }],
          access: { allowInstall: true },
        },
      },
    },
    actions,
  });

describe('publishing a v2 challenge', () => {
  it('a single eligible item carries a v2 challenge over workstation, item, kind and request hash', () => {
    const a = env();
    const r = recipe(a);
    const item = a.last(r.id);
    const rec = a.held.get(r.id);
    expect(item?.requestHash).toBe(rec?.version ?? heldVersion(r));
    expect(item?.detail).toBe('recipe text');
    expect(item?.passkey?.v).toBe(2);
    const want = createHash('sha256')
      .update(
        approvalChallengePreimage({
          workstationId: WS,
          itemId: r.id,
          kind: 'test.recipe_egress',
          requestHash: item?.requestHash ?? '',
          nonce: item?.passkey?.nonce ?? '',
          expiresAt: item?.passkey?.expiresAt ?? '',
        }),
        'utf8',
      )
      .digest('base64url');
    expect(item?.passkey?.challenge).toBe(want);
    expect(item?.passkey?.credentialIds).toEqual([TRUSTED.credentialId]);
  });

  it('a passkey trusted for another workstation is not offered, and no challenge is made', () => {
    const a = env({ trusted: [{ ...TRUSTED, workstationId: WS2 }] });
    const r = recipe(a);
    expect(a.last(r.id)?.passkey).toBeUndefined();
  });

  it('credentialIds lists passkeys bound to this workstation and legacy unbound ones, never one bound elsewhere', () => {
    const elsewhere: TrustedPasskey = { ...TRUSTED, credentialId: 'cred-elsewhere', workstationId: WS2 };
    const { workstationId: _ws, ...legacyBase } = TRUSTED;
    const legacy: TrustedPasskey = { ...legacyBase, credentialId: 'cred-legacy' };
    const a = env({ trusted: [TRUSTED, elsewhere, legacy] });
    const r = recipe(a);
    const ids = a.last(r.id)?.passkey?.credentialIds ?? [];
    expect(ids).toContain(TRUSTED.credentialId);
    expect(ids).toContain('cred-legacy');
    expect(ids).not.toContain('cred-elsewhere');
  });

  it('an ineligible item gets a request hash only', () => {
    const a = env();
    const r = envEnsure(a, [tool, { ...deps, fields: { ...deps.fields, scripts: 'allowed' } }]);
    const item = a.last(r.id);
    expect(item?.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(item?.passkey).toBeUndefined();
    expect(item?.detail).toBeUndefined();
  });

  it('a change of the request reissues the challenge', () => {
    const a = env();
    const r = recipe(a);
    const before = a.last(r.id)?.passkey?.challenge;
    a.approvals.annotate(r.id, 'more');
    a.approvals.publish(true);
    const after = a.last(r.id);
    expect(after?.passkey?.challenge).not.toBe(before);
    expect(after?.requestHash).toBe(a.held.get(r.id)?.version);
  });
});

describe('approving with a passkey', () => {
  it('a valid assertion approves and runs the item, spends the challenge and writes the audit line', async () => {
    const a = env();
    const r = recipe(a);
    const item = a.last(r.id);
    const res = await a.approvals.onPasskeyAssertion(
      assertion(r.id, item?.passkey?.challenge ?? '', { requestHash: item?.requestHash ?? '' }),
    );
    expect(res).toEqual({ ok: true });
    expect(a.executed).toEqual([r.id]);
    expect(a.audit.at(-1)).toMatchObject({
      action: 'held.approve',
      device: 'passkey',
      target: `test.recipe_egress ${r.id}`,
    });
  });

  it('an eligible env.ensure is approved too', async () => {
    const a = env();
    const r = envEnsure(a);
    const res = await a.approvals.onPasskeyAssertion(assertion(r.id, a.last(r.id)?.passkey?.challenge ?? ''));
    expect(res).toEqual({ ok: true });
    expect(a.executed).toEqual([r.id]);
  });

  it('an approval made for another workstation is refused and the hold stays', async () => {
    const a = env({ workstationId: WS2 });
    const r = recipe(a);
    // the same records, read by the runner of the first workstation
    const b = env({ dir: a.dir, workstationId: WS });
    const res = await b.approvals.onPasskeyAssertion(assertion(r.id, a.last(r.id)?.passkey?.challenge ?? ''));
    expect(res).toMatchObject({ ok: false, reason: /another workstation/ });
    expect(b.held.get(r.id)?.state).toBe('held');
    expect(b.executed).toEqual([]);
    expect(b.audit.at(-1)).toMatchObject({ action: 'passkey.refused' });
  });

  it('a request changed after it was shown is refused and stays held', async () => {
    const a = env();
    const r = recipe(a);
    const shown = a.last(r.id);
    a.held.update(r.id, (x) => ({ ...x, detail: 'something else' }));
    const res = await a.approvals.onPasskeyAssertion(assertion(r.id, shown?.passkey?.challenge ?? ''));
    expect(res).toMatchObject({ ok: false, reason: /changed after it was shown/ });
    expect(a.held.get(r.id)?.state).toBe('held');
  });

  it('the browser saw another request hash: refused', async () => {
    const a = env();
    const r = recipe(a);
    const res = await a.approvals.onPasskeyAssertion(
      assertion(r.id, a.last(r.id)?.passkey?.challenge ?? '', { requestHash: 'f'.repeat(64) }),
    );
    expect(res).toMatchObject({ ok: false, reason: /changed after it was shown/ });
  });

  it('a replayed assertion is refused', async () => {
    const a = env();
    const r = recipe(a);
    const as = assertion(r.id, a.last(r.id)?.passkey?.challenge ?? '');
    expect(await a.approvals.onPasskeyAssertion(as)).toEqual({ ok: true });
    expect((await a.approvals.onPasskeyAssertion(as)).ok).toBe(false);
    expect(a.executed).toEqual([r.id]);
  });

  it('a passkey not trusted locally cannot approve, whatever the server says', async () => {
    const a = env();
    const r = recipe(a);
    const res = await a.approvals.onPasskeyAssertion(
      assertion(r.id, a.last(r.id)?.passkey?.challenge ?? '', { credentialId: 'offered-not-trusted' }),
    );
    expect(res).toMatchObject({ ok: false, reason: /not trusted for this workstation/ });
    expect(a.held.get(r.id)?.state).toBe('held');
  });

  it('approving on the workstation still works with a v2 challenge in place', async () => {
    const a = env();
    const r = recipe(a);
    a.held.decide(r.id, 'approved', 'local');
    await a.approvals.tick();
    expect(a.executed).toEqual([r.id]);
  });
});

describe('approving a group with a passkey', () => {
  const group = (a: Env) => {
    const e = envEnsure(a);
    recipe(a);
    const gid = a.held.get(e.id)?.group?.id ?? '';
    a.approvals.publish(true);
    return gid;
  };

  it('every member carries the same challenge, published on the group item, and one assertion approves all', async () => {
    const a = env();
    const gid = group(a);
    const item = a.last(gid);
    expect(item?.kind).toBe('group');
    expect(item?.requestHash).toBe(item?.commandHash);
    expect(item?.passkey?.v).toBe(2);
    const members = a.held.group(gid, PAIRING);
    expect(members).toHaveLength(2);
    expect(new Set(members.map((m) => m.passkey?.challenge))).toEqual(new Set([item?.passkey?.challenge]));
    const as = assertion(gid, item?.passkey?.challenge ?? '');
    expect(await a.approvals.onPasskeyAssertion(as)).toEqual({ ok: true });
    await a.approvals.tick();
    expect(a.executed.sort()).toEqual(members.map((m) => m.id).sort());
    expect(a.audit.filter((e) => e.action.startsWith('held.')).length).toBe(2);
    expect(a.audit.every((e) => e.device === 'passkey')).toBe(true);
  });

  it('a group decided by passkey spends the challenge on every member', () => {
    const a = env();
    const gid = group(a);
    const members = a.held.group(gid, PAIRING);
    const g = a.held.decideGroup(gid, 'approved', 'passkey', {
      hash: a.last(gid)?.requestHash ?? '',
      members: members.map((m) => ({ id: m.id, version: m.version ?? heldVersion(m) })),
    });
    expect(g.every((m) => m.passkey?.usedNonce === true)).toBe(true);
  });

  it('a member changed after display is refused and the group stays held', async () => {
    const a = env();
    const gid = group(a);
    const shown = a.last(gid);
    const [m] = a.held.group(gid, PAIRING);
    a.held.update(m?.id ?? '', (x) => ({ ...x, detail: 'changed' }));
    const res = await a.approvals.onPasskeyAssertion(assertion(gid, shown?.passkey?.challenge ?? ''));
    expect(res).toMatchObject({ ok: false, reason: /changed after it was shown/ });
    expect(a.held.group(gid, PAIRING).every((x) => x.state === 'held')).toBe(true);
    expect(a.executed).toEqual([]);
  });

  it('a group with a member a passkey may not approve publishes no challenge and refuses', async () => {
    const a = env();
    const e = envEnsure(a, [tool, heldAction('path.write', 'write to /opt/x', { path: '/opt/x' })]);
    recipe(a);
    const gid = a.held.get(e.id)?.group?.id ?? '';
    a.approvals.publish(true);
    expect(a.last(gid)?.passkey).toBeUndefined();
    const res = await a.approvals.onPasskeyAssertion(assertion(gid, 'x'.repeat(43)));
    expect(res.ok).toBe(false);
  });
});
