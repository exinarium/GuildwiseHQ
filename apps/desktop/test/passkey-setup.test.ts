import type { AppChecks, AppStatus, PreflightCheck } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { AppApiClient, type Fetch } from '../src/core/app-api-client.ts';
import { Controller, type ControllerDeps } from '../src/core/controller.ts';
import { PASSKEY_GIVE_UP_MS } from '../src/core/passkey-setup.ts';
import { passkeyWords } from '../src/core/words.ts';

const rec = (id: string, state: PreflightCheck['state'], fixId?: string): PreflightCheck => ({
  id,
  title: id,
  detail: `${id} says ${state}`,
  state,
  ...(fixId ? { fixId } : {}),
});
const STATUS: AppStatus = {
  version: '1.12.0',
  instance: null,
  runnerUser: 'guildwise-runner',
  paired: true,
  computerName: 'desk',
  organizations: [{ name: 'Acme', connected: true }],
};
const checks = (passkey: 'ok' | 'needs_you'): AppChecks => ({
  report: {
    version: 1,
    checks: [
      rec('sandbox', 'ok'),
      rec('approval-passkey', passkey, passkey === 'ok' ? undefined : 'create-approval-passkey'),
    ],
  },
  fixes: {},
});
const URL = 'http://localhost:4455/#passkey-new=abcdefghijkl';
const ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const LINK = { version: 1 as const, port: 47711, token: 'T'.repeat(40), instance: null };

type Reply = { status: number; body: unknown };

/**
 * A controller whose app API is the real client over a fake fetch: `start` answers POST /app/v1/passkey and `states`
 * answers each GET /app/v1/passkey/<id> in turn (the last one repeats).
 */
function setup(
  o: {
    start?: Reply | Reply[];
    states?: Reply[];
    os?: 'win32' | 'linux' | 'darwin';
    sleep?: (ms: number) => Promise<void>;
  } = {},
) {
  let current = checks('needs_you');
  const openUrl = vi.fn();
  const calls: { method: string; url: string; auth?: string; body?: unknown }[] = [];
  let starts = 0;
  let looks = 0;
  const startReplies = Array.isArray(o.start)
    ? o.start
    : [o.start ?? { status: 200, body: { id: ID, url: URL } }];
  const states = o.states ?? [{ status: 200, body: { state: 'done', name: 'desk', credentialId: 'abc' } }];
  const fetch: Fetch = async (url, init) => {
    const call: (typeof calls)[number] = { method: init.method, url };
    if (init.headers.authorization) call.auth = init.headers.authorization;
    if (init.body) call.body = JSON.parse(init.body);
    if (url.endsWith('/passkey') || url.includes('/passkey/')) calls.push(call);
    let r: Reply;
    if (url.endsWith('/app/v1/status')) r = { status: 200, body: STATUS };
    else if (url.endsWith('/app/v1/checks?states=2')) r = { status: 200, body: current };
    else if (init.method === 'POST' && url.endsWith('/app/v1/passkey'))
      r = startReplies[Math.min(starts++, startReplies.length - 1)] as Reply;
    else if (init.method === 'GET' && url.includes('/app/v1/passkey/'))
      r = states[Math.min(looks++, states.length - 1)] as Reply;
    else r = { status: 404, body: {} };
    return { status: r.status, json: async () => r.body };
  };
  const client = new AppApiClient(LINK, fetch);
  let t = 0;
  const deps: ControllerDeps = {
    os: o.os ?? 'win32',
    adminTool: 'x',
    elevate: vi.fn(),
    readService: vi.fn(async () => ({ state: 'running' as const })),
    api: () => client,
    prepareInstall: vi.fn(),
    readProgress: vi.fn(),
    openUrl,
    now: () => t,
    sleep:
      o.sleep ??
      (async (ms) => {
        t += ms;
      }),
  };
  const c = new Controller(deps);
  const step = () => c.get().view.steps.find((s) => s.step === 'passkey');
  return {
    c,
    openUrl,
    calls,
    step,
    starts: () => starts,
    runnerSaysOk: () => (current = checks('ok')),
  };
}

const state = (body: object): Reply => ({ status: 200, body });

describe('approval passkey row', () => {
  it('empty: the drawn sentence and the Create button; nothing runs yet', async () => {
    const t = setup();
    await t.c.refresh();
    expect(t.step()).toMatchObject({
      state: 'needs_you',
      detail: 'Windows Hello signs your approvals. Replaces pairing codes and fingerprints.',
      button: 'create-passkey',
    });
    expect(passkeyWords.create('win32')).toBe('Create with Windows Hello');
    expect(passkeyWords.create('darwin')).toBe('Create with Touch ID');
    expect(t.calls).toEqual([]);
  });

  it.each(['win32', 'linux', 'darwin'] as const)(
    '%s: asks the running runner over its app API (no command, no elevation, no home path)',
    async (os) => {
      const t = setup({ os });
      await t.c.refresh();
      await t.c.createPasskey();
      expect(t.calls).toEqual([
        {
          method: 'POST',
          url: 'http://127.0.0.1:47711/app/v1/passkey',
          auth: `Bearer ${LINK.token}`,
          body: { name: 'desk' },
        },
        { method: 'GET', url: `http://127.0.0.1:47711/app/v1/passkey/${ID}`, auth: `Bearer ${LINK.token}` },
      ]);
    },
  );

  it('waiting: opens the link once in the browser and shows the waiting words, then opened', async () => {
    const seen: (string | undefined)[] = [];
    const t = setup({
      states: [
        state({ state: 'waiting' }),
        state({ state: 'opened' }),
        state({ state: 'done', name: 'desk', credentialId: 'a' }),
      ],
    });
    t.c.subscribe((s) => seen.push(s.view.steps.find((x) => x.step === 'passkey')?.detail));
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.openUrl).toHaveBeenCalledTimes(1);
    expect(t.openUrl).toHaveBeenCalledWith(URL);
    expect(seen).toContain(passkeyWords.waiting);
    expect(seen).toContain(passkeyWords.opened);
  });

  it('a second press while waiting does nothing', async () => {
    let release: () => void = () => {};
    let slept!: () => void;
    const sleeping = new Promise<void>((r) => (slept = r));
    const t = setup({
      states: [state({ state: 'done', name: 'desk', credentialId: 'a' })],
      sleep: () =>
        new Promise<void>((r) => {
          release = r;
          slept();
        }),
    });
    await t.c.refresh();
    const p = t.c.createPasskey();
    await sleeping;
    await t.c.createPasskey();
    expect(t.step()).toMatchObject({ state: 'running', detail: passkeyWords.waiting });
    expect(t.step()?.button).toBeUndefined();
    expect(t.starts()).toBe(1);
    release();
    await p;
    expect(t.c.get().passkey.state).toBe('done');
  });

  it('done: the line is ok with the passkey name', async () => {
    const t = setup();
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.step()).toMatchObject({ state: 'ok', detail: passkeyWords.done('desk') });
    expect(t.c.get().passkey.state).toBe('done');
  });

  it.each([
    ['cancelled', 'The passkey was cancelled. Nothing was saved.'],
    ['expired', 'The passkey took too long. Nothing was saved.'],
    ['timed_out', 'The passkey took too long. Nothing was saved.'],
    ['no_authenticator', 'This computer has no passkey to use. Nothing was saved.'],
    ['refused', 'The passkey was refused. Nothing was saved.'],
  ])(
    'failed (%s): shows the words and Try again; a retry starts a new registration',
    async (reason, words) => {
      const t = setup({
        states: [
          state({ state: 'failed', reason }),
          state({ state: 'done', name: 'desk', credentialId: 'a' }),
        ],
      });
      await t.c.refresh();
      await t.c.createPasskey();
      expect(t.step()).toMatchObject({ state: 'failed', button: 'try-again', callout: { title: words } });
      await t.c.createPasskey();
      expect(t.starts()).toBe(2);
      expect(t.step()?.state).toBe('ok');
    },
  );

  it('a runner that does not answer, or has no passkey route (older runner: 404), fails as unavailable', async () => {
    for (const status of [500, 404]) {
      const t = setup({ start: { status, body: {} } });
      await t.c.refresh();
      await t.c.createPasskey();
      expect(t.step()).toMatchObject({ state: 'failed', button: 'try-again' });
      expect(t.c.get().passkey).toEqual({ state: 'failed', reason: 'unavailable' });
      expect(t.openUrl).not.toHaveBeenCalled();
    }
  });

  it('the runner going away while waiting fails after a few missed looks', async () => {
    const t = setup({ states: [state({ state: 'waiting' }), { status: 500, body: {} }] });
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.c.get().passkey).toEqual({ state: 'failed', reason: 'unavailable' });
  });

  it('a registration still waiting after the runner limit fails as timed out', async () => {
    const t = setup({ states: [state({ state: 'waiting' })] });
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.c.get().passkey).toEqual({ state: 'failed', reason: 'timed_out' });
    expect(t.step()).toMatchObject({ callout: { title: 'The passkey took too long. Nothing was saved.' } });
  });

  it('never opens a link that is not the runner page on localhost', async () => {
    const t = setup({
      start: { status: 200, body: { id: ID, url: 'https://evil.example/#passkey-new=abcdefghijkl' } },
    });
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.openUrl).not.toHaveBeenCalled();
    expect(t.c.get().passkey).toEqual({ state: 'failed', reason: 'refused' });
  });

  it('the runner reporting ok (a passkey on file) keeps the row ok with no button', async () => {
    const t = setup();
    t.runnerSaysOk();
    await t.c.refresh();
    expect(t.step()).toMatchObject({ state: 'ok' });
    expect(t.step()?.button).toBeUndefined();
  });
});
