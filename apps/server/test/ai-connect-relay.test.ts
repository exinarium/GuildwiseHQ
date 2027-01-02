import { randomUUID } from 'node:crypto';
import { CLAUDE_ACCOUNTS_CAPABILITY, PROVIDER_ACCOUNTS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, MOCK_RUNTIME, ok, type World } from './helpers/world.ts';

/**
 * Connecting an AI provider from the app: the server only relays. A key (sealed in the browser), the ciphertext once
 * relayed, and any sign-in token never land in a table or an API answer; only the runner's facts do (state, e-mail, the
 * last 4 characters of a key, a found sign-in's label).
 */

let w: World;
let r: FakeRunner;
const KEY = { keyId: 'abcd1234abcd1234', publicKey: 'AAAA' };
const CIPHER = 'Y2lwaGVydGV4dC1vZi10aGUta2V5LW1hcmtlcg';
const PLAIN_KEY = 'sk-proj-PLAINKEYMARKER0123456789wxyz';
const envelope = () => ({
  v: 1,
  alg: 'RSA-OAEP-256+A256GCM',
  keyId: KEY.keyId,
  wrappedKey: CIPHER,
  iv: 'aXY',
  ct: CIPHER,
});

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ hello: false });
  r.hello({
    runtimes: MOCK_RUNTIME,
    sudoKey: KEY,
    integrationsVersion: 1,
    capabilities: [CLAUDE_ACCOUNTS_CAPABILITY, PROVIDER_ACCOUNTS_CAPABILITY],
  });
  await r.waitFor('welcome');
  await w.t.app.ctx.notifier.flush();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const qa = (sql: string, params?: unknown[]) => q(sql, params) as unknown as Promise<any[]>;
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const base = () => `/api/workstations/${w.workstationId}/integrations`;
const settle = async () => {
  await r.barrier();
  await w.t.app.ctx.notifier.flush();
};
const nextCommand = (type: string, from: number) =>
  r.waitFor('command', (c) => c.command === type, 5000, from);
const answer = (commandId: string, result: unknown) =>
  r.send('command.result', { commandId, ok: true, result });
const now = () => new Date().toISOString();

/** Every row of every table of this workstation's integration records, as text. */
async function everything(): Promise<string> {
  const parts = await Promise.all([
    qa('SELECT * FROM integration_requests WHERE workstation_id=$1', [w.workstationId]),
    qa('SELECT * FROM workstation_integrations WHERE workstation_id=$1', [w.workstationId]),
    qa(`SELECT * FROM runner_commands WHERE workstation_id=$1 AND type LIKE 'integration.%'`, [
      w.workstationId,
    ]),
    qa('SELECT * FROM events ORDER BY 1 DESC LIMIT 200').catch(() => []),
  ]);
  return JSON.stringify(parts);
}

describe('connect an AI provider from the app: relay only', () => {
  it('a Codex API key: only the key ending reaches the server; the ciphertext is forgotten once answered', async () => {
    const requestId = randomUUID();
    const from = r.received.length;
    const res = await owner('POST', `${base()}/connect`, {
      requestId,
      kind: 'codex',
      instance: '',
      method: 'api_key',
      envelope: envelope(),
    });
    expect(res.body).toMatchObject({ state: 'pending' });
    expect(res.status).toBe(202);
    const cmd = await nextCommand('integration.connect', from);
    // the runner answers with facts only (it would never send the key; a stray token field is dropped)
    answer(cmd.commandId, {
      status: {
        kind: 'codex',
        instance: '',
        state: 'connected',
        scope: 'machine',
        method: 'api_key',
        keyEnding: 'wxyz',
        checkedAt: now(),
        token: PLAIN_KEY,
      },
    });
    await settle();
    const req = await ok<any>(owner('GET', `${base()}/requests/${requestId}`));
    expect(req.status).toMatchObject({ state: 'connected', keyEnding: 'wxyz' });
    const list = await owner('GET', base());
    const all = (await everything()) + JSON.stringify(req) + JSON.stringify(list.body);
    expect(all).toContain('wxyz');
    expect(all).not.toContain(CIPHER);
    expect(all).not.toContain(PLAIN_KEY);
    expect(all).not.toMatch(/sk-ant-|sk-proj-/);
  });

  it('a found sign-in and the sign-in route pass through the status report', async () => {
    r.send('integrations.report', {
      integrations: [
        {
          kind: 'claude-code',
          instance: '',
          state: 'not_connected',
          scope: 'machine',
          checkedAt: now(),
          signInMethod: 'claude_login',
          found: { label: 'me@x.test', plan: 'max', source: 'installer', checkedAt: now() },
        },
      ],
      registryVersion: 1,
      policy: { allowWeb: true, machineScopeFromWeb: 'primary', primaryPairing: true },
    });
    await settle();
    const list = await ok<any>(owner('GET', base()));
    const claude = (list.integrations ?? list.workstation?.integrations ?? []).find(
      (s: any) => s.kind === 'claude-code' && s.instance === '',
    );
    expect(claude).toMatchObject({
      signInMethod: 'claude_login',
      found: { label: 'me@x.test', plan: 'max' },
    });
  });

  it('install: relayed as integration.install; a failure keeps the one-sentence reason', async () => {
    const requestId = randomUUID();
    const from = r.received.length;
    const res = await owner('POST', `${base()}/install`, { requestId, kind: 'codex' });
    expect(res.body).toMatchObject({ state: 'pending' });
    expect(res.status).toBe(202);
    const cmd = await nextCommand('integration.install', from);
    expect(cmd.payload).toEqual({ requestId, kind: 'codex', instance: '' });
    answer(cmd.commandId, { error: 'The disk is full.', code: 'failed' });
    await settle();
    const req = await ok<any>(owner('GET', `${base()}/requests/${requestId}`));
    expect(req).toMatchObject({ state: 'failed', error: 'The disk is full.' });
    const [row] = await qa('SELECT op FROM integration_requests WHERE id=$1', [requestId]);
    expect(row.op).toBe('install');
  });

  it('install refuses a runtime that cannot be installed from the app', async () => {
    const res = await owner('POST', `${base()}/install`, { requestId: randomUUID(), kind: 'jira' });
    expect(res.status).toBe(400);
  });
});
