import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { type AddressInfo, createServer } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { AppApiClient, type Fetch } from '../../apps/desktop/src/core/app-api-client.ts';
import { Controller, type ControllerState } from '../../apps/desktop/src/core/controller.ts';
import { startAppApi } from '../../apps/runner/src/app-api/server.ts';
import { type HeldRecord, HeldStore, heldVersion } from '../../apps/runner/src/policy/held.ts';
import { ensurePolicyKey } from '../../apps/runner/src/policy/integrity.ts';
import { PasskeyStore } from '../../apps/runner/src/policy/passkey-store.ts';
import { PolicyStore } from '../../apps/runner/src/policy/store.ts';
import { readAudit } from '../../apps/runner/src/window/audit.ts';
import {
  approvalsPair,
  passkeyRegistrationState,
  startPasskeyRegistration,
} from '../../apps/runner/src/window/cli.ts';
import { LocalPasskeyStore } from '../../apps/runner/src/window/local-passkeys.ts';
import { DeviceStore, writePort } from '../../apps/runner/src/window/pairing.ts';
import { type ApprovalsWindow, startApprovalsWindow } from '../../apps/runner/src/window/server.ts';
import type { AppChecks, FixResult } from '../../packages/shared/src/index.ts';
import { IN_AGENT_SESSION, LOCAL_APPROVAL_REASON, paths, ROOT } from '../support/env.ts';

// The approval passkey made during setup: the desktop app's "Create your approval passkey" row (its built window, its own
// controller and app API client), the runner's own app API and approvals page (real code, real HTTP), a real browser with
// a virtual WebAuthn authenticator in place of Windows Hello / Touch ID, and the real `aom-runner doctor` and
// `approvals passkey list` reading the same policy folder. The held items are put in the runner's held store as a shift
// would; the page's decision is what the runner replays (approved) or drops (denied). No browser is ever paired by
// `approvals pair`, except in the coexistence test, which pairs one on purpose.
test.describe.configure({ mode: 'serial' });
// every write here is a local approval setting, which the runner refuses from an agent session: DevOps runs this spec
test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);

const RENDERER = join(ROOT, 'apps/desktop/dist/renderer');
const HOME = paths.runnerHome('approval-passkey');
const POLICY = `${HOME}-policy`;
const COMPUTER = 'E2E Passkey Box';
const APP_TOKEN = randomBytes(32).toString('base64url');

let browser: Browser;
let appWindow: Page;
let rendererServer: Server;
let appApi: Server;
let approvals: ApprovalsWindow;
let port = 0;
let appPort = 0;
let controller: Controller;
let held: HeldStore;
/** Every decision the page made, in order: what the runner then replays (approved) or drops (denied). */
const decided: Array<{ id: string; state: 'approved' | 'denied' }> = [];
/** The links the desktop app opened in the default browser. */
const opened: string[] = [];

/** The browser on this computer with a platform authenticator (Windows Hello / Touch ID stand-in). */
let userContext: BrowserContext;
let user: Page;
let authenticatorId = '';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen({ host: '127.0.0.1', port: 0 }, () => {
      const a = s.address() as AddressInfo;
      s.close(() => resolve(a.port));
    });
  });
}

function heldItem(id: string, what: string): HeldRecord {
  const now = Date.now();
  const r: HeldRecord = {
    id,
    kind: 'deploy.exec',
    pairing: '/data/p1',
    summary: what,
    detail: `docker compose up -d (${what})`,
    commandHash: createHash('sha256').update(id).digest('hex'),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
    replay: { type: 'command', body: {} },
    state: 'held',
  };
  held.put(r);
  return r;
}

/** The runner's own CLI over the same policy folder (a separate process, as a person would run it). */
function runnerCli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('node', [paths.runnerBin, ...args], {
    env: { ...process.env, AOM_RUNNER_MOCK: '1', AOM_RUNNER_HOME: HOME, AOM_RUNNER_POLICY_DIR: POLICY },
    encoding: 'utf8',
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function doctorChecks(): AppChecks['report'] {
  const r = runnerCli('doctor', '--json', '--data-dir', HOME);
  return JSON.parse(r.stdout) as AppChecks['report'];
}

const nodeFetch: Fetch = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, json: () => res.json() };
};

/** The desktop window: the built renderer, with the preload bridge wired to the controller. */
async function openDesktopWindow(p: Page): Promise<void> {
  await p.exposeFunction('__gwCall', async (name: string) => {
    if (name === 'getState')
      return { state: controller.get(), os: 'win32', defaultServer: 'https://e2e.test' };
    // the row does not wait for the whole run (the renderer does not either)
    if (name === 'passkey') void controller.createPasskey();
    if (name === 'refresh') return controller.refresh();
  });
  await p.addInitScript(() => {
    const listeners: Array<(s: unknown) => void> = [];
    const call = (window as unknown as { __gwCall: (...a: unknown[]) => Promise<unknown> }).__gwCall;
    Object.assign(window, {
      __gwPush: (s: unknown) => {
        for (const fn of listeners) fn(s);
      },
      guildwise: {
        getState: () => call('getState'),
        subscribe: (fn: (s: unknown) => void) => {
          listeners.push(fn);
          return () => undefined;
        },
        passkey: () => call('passkey'),
        refresh: () => call('refresh'),
        fix: async () => undefined,
        runner: async () => undefined,
        install: async () => undefined,
        pair: async () => undefined,
      },
    });
  });
  let chain = Promise.resolve();
  controller.subscribe((s: ControllerState) => {
    chain = chain
      .then(() =>
        p.evaluate((state) => (window as unknown as { __gwPush(s: unknown): void }).__gwPush(state), s),
      )
      .catch(() => undefined);
  });
  await p.goto(`http://127.0.0.1:${(rendererServer.address() as AddressInfo).port}/index.html`);
}

const passkeyStep = () =>
  appWindow
    .locator('li.step')
    .filter({ has: appWindow.locator('.title', { hasText: 'Create your approval passkey' }) });

/** A new tab in the person's browser, with this computer's platform authenticator (a virtual one is per tab). */
async function openUserTab(): Promise<Page> {
  const tab = await userContext.newPage();
  const cdp = await userContext.newCDPSession(tab);
  await cdp.send('WebAuthn.enable');
  // the person's first touch is cancelled (user verification fails), as when they close the Windows Hello prompt
  const a = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: false,
      automaticPresenceSimulation: true,
    },
  });
  authenticatorId = a.authenticatorId;
  (tab as unknown as { __cdp: typeof cdp }).__cdp = cdp;
  return tab;
}

/** The link the app opened last, opened as the default browser opens it: in a new tab, which loads the page. */
async function openLastLink(): Promise<string> {
  await expect.poll(() => opened.length, { message: 'the app opened the runner link' }).toBeGreaterThan(0);
  const url = opened.at(-1) as string;
  expect(url).toMatch(new RegExp(`^http://localhost:${port}/#passkey-new=[A-Za-z0-9_-]+$`));
  const tab = await openUserTab();
  await tab.goto(url);
  const previous = user;
  user = tab;
  await previous.close();
  return url;
}

/** The person signs in on the localhost page with the passkey (one touch); the page keeps no session across loads. */
async function signInUser(): Promise<void> {
  await user.goto(`http://localhost:${port}/`);
  await user.getByRole('button', { name: 'Sign in with your approval passkey' }).click();
  await expect(user.getByRole('heading', { name: 'Waiting for your yes' })).toBeVisible();
}

test.beforeAll(async ({ browser: b }) => {
  test.skip(
    !existsSync(join(RENDERER, 'index.html')),
    'apps/desktop is not built (pnpm -C apps/desktop build)',
  );
  browser = b;
  rmSync(HOME, { recursive: true, force: true });
  rmSync(POLICY, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  mkdirSync(POLICY, { recursive: true });
  ensurePolicyKey(POLICY);
  const policy = new PolicyStore(POLICY);
  policy.write({ ...policy.get(), setupDone: true });
  held = new HeldStore(POLICY);
  port = await freePort();
  writePort(POLICY, port);
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  approvals = await startApprovalsWindow({
    instance: null,
    serverOrigins: ['https://e2e.test'],
    version: '0.0.0-e2e',
    status: () => ({ connected: { 'https://e2e.test': true }, shifts: [], runnerUser: 'guildwise-runner' }),
    held,
    policy,
    passkeys: new PasskeyStore(POLICY),
    offers: () => ({ orgs: [], repos: [] }),
    log: log as never,
    decide: (id, state, extra, expectedVersion) => {
      const r = held.decide(id, state, 'local', extra, expectedVersion);
      decided.push({ id, state });
      return r;
    },
    dir: POLICY,
    cli: join(HOME, 'guildwise-runner'),
  });
  expect(approvals.windowError, 'the approvals page started').toBeUndefined();
  expect(approvals.port).toBe(port);

  // the runner's app API, wired as the runner's `start` wires it (the same policy folder as the page)
  appPort = await freePort();
  appApi = await startAppApi({
    port: appPort,
    tokenSha256: createHash('sha256').update(APP_TOKEN).digest('hex'),
    status: () => ({
      version: '0.0.0-e2e',
      instance: null,
      runnerUser: 'guildwise-runner',
      paired: true,
      computerName: COMPUTER,
      organizations: [{ name: 'e2e.test', connected: true }],
    }),
    checks: async () => ({ report: doctorChecks(), fixes: {} }) as AppChecks,
    fix: async (ids) => ids.map((id): FixResult => ({ id, ok: false, detail: 'not here' })),
    pair: async () => ({ ok: false, detail: 'not here' }),
    passkeyStart: (name) => startPasskeyRegistration(POLICY, name),
    passkeyState: (id) => passkeyRegistrationState(POLICY, id),
  });

  rendererServer = createHttpServer((req, res) => {
    const file = normalize(join(RENDERER, (req.url ?? '/').split('?')[0] ?? '/'));
    if (!file.startsWith(RENDERER) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const type =
      { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[extname(file)] ??
      'application/octet-stream';
    res.writeHead(200, { 'content-type': type }).end(readFileSync(file));
  });
  await new Promise<void>((r) => rendererServer.listen(0, '127.0.0.1', r));

  controller = new Controller({
    os: 'win32',
    adminTool: 'C:\\Program Files\\Guildwise\\guildwise-admin.exe',
    elevate: async () => ({ kind: 'failed', detail: 'not here' }) as never,
    readService: async () => ({ state: 'running' }),
    api: () => new AppApiClient({ version: 1, port: appPort, token: APP_TOKEN, instance: null }, nodeFetch),
    prepareInstall: async () => {
      throw new Error('not here');
    },
    readProgress: async () => '',
    openUrl: (url) => {
      opened.push(url);
    },
  });
  await controller.refresh();
  appWindow = await (await browser.newContext({ viewport: { width: 460, height: 1000 } })).newPage();
  await openDesktopWindow(appWindow);

  userContext = await browser.newContext();
  user = await openUserTab();
});

test.afterAll(async () => {
  await userContext?.close();
  await approvals?.close();
  appApi?.closeAllConnections();
  rendererServer?.closeAllConnections();
  await new Promise((r) => (appApi ? appApi.close(r) : r(undefined)));
  await new Promise((r) => (rendererServer ? rendererServer.close(r) : r(undefined)));
});

const cdpOf = () =>
  (user as unknown as { __cdp: { send: (m: string, p: unknown) => Promise<unknown> } }).__cdp;

test('empty: the setup list shows "Create your approval passkey" with the drawn words and button; the runner has none', async () => {
  const step = passkeyStep();
  await expect(step).toBeVisible();
  await expect(step).toContainText(
    'Windows Hello signs your approvals. Replaces pairing codes and fingerprints.',
  );
  await expect(step.getByRole('button', { name: 'Create with Windows Hello' })).toBeVisible();
  const list = runnerCli('approvals', 'passkey', 'list', '--json');
  expect(list.status, list.stderr).toBe(0);
  expect(JSON.parse(list.stdout)).toEqual({ passkeys: [] });
  expect(new DeviceStore(POLICY).devices(), 'no browser was ever paired').toEqual([]);
});

test('cancelled OS prompt: the page and the app show the failed state with a retry, and nothing is stored', async () => {
  await passkeyStep().getByRole('button', { name: 'Create with Windows Hello' }).click();
  // waiting: the app opened the runner's link in the default browser
  await expect(passkeyStep()).toContainText('Finish in your browser. Your computer asks for your passkey.');
  await openLastLink();
  // the token is taken out of the address bar at once
  await expect.poll(() => new URL(user.url()).hash).toBe('');
  await expect(user.getByRole('heading', { name: 'Create your approval passkey' })).toBeVisible();
  await user.getByRole('button', { name: 'Create approval passkey' }).click();
  await expect(user.getByRole('heading', { name: 'The passkey was not created.' })).toBeVisible();
  await expect(user.getByText('The window was closed or timed out. Nothing was saved.')).toBeVisible();

  await expect(passkeyStep()).toContainText('The passkey was cancelled. Nothing was saved.');
  await expect(passkeyStep().getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(new LocalPasskeyStore(POLICY).list()).toEqual([]);
  expect(JSON.parse(runnerCli('approvals', 'passkey', 'list', '--json').stdout)).toEqual({ passkeys: [] });
});

test('retry: creating the passkey succeeds, the app shows it created, and the runner lists it (and doctor counts it)', async () => {
  const before = opened.length;
  await passkeyStep().getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => opened.length).toBe(before + 1);
  await openLastLink();
  await expect.poll(() => new URL(user.url()).hash).toBe('');
  await cdpOf().send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: true });
  await user.getByRole('button', { name: 'Create approval passkey' }).click();
  await expect(user.getByText('Approval passkey created. You can close this tab.')).toBeVisible();

  await expect(passkeyStep()).toContainText(`Passkey created on ${COMPUTER}.`);
  await expect(passkeyStep().getByRole('button', { name: /Create with|Try again/ })).toHaveCount(0);

  const list = runnerCli('approvals', 'passkey', 'list', '--json');
  expect(list.status, list.stderr).toBe(0);
  const listed = JSON.parse(list.stdout) as { passkeys: Array<{ id: string; name: string }> };
  expect(listed.passkeys).toHaveLength(1);
  expect(listed.passkeys[0]?.name).toBe(COMPUTER);
  expect(list.stdout, 'the list never shows the public key').not.toContain(
    new LocalPasskeyStore(POLICY).list()[0]?.publicKey ?? 'missing',
  );
  const check = doctorChecks().checks.find((c) => c.id === 'approval-passkey');
  expect(check?.state).toBe('ok');

  // stored only in the runner's own policy folder on this computer, sealed
  const file = join(POLICY, 'window', 'passkeys.json');
  expect(existsSync(file)).toBe(true);
  expect(JSON.parse(readFileSync(file, 'utf8')).integrity).toMatch(/^[0-9a-f]{64}$/);
  expect(readdirSync(HOME).filter((f) => f.includes('passkey'))).toEqual([]);
  expect(readAudit(POLICY).some((l) => l.action === 'passkey.register' && l.method === 'setup-passkey')).toBe(
    true,
  );
});

test('approve with the passkey on a machine that never paired a browser; the held action proceeds and is audited', async () => {
  expect(new DeviceStore(POLICY).devices()).toEqual([]);
  const item = heldItem('a1a1a1a1a1', 'Publish the website');
  await signInUser();
  const card = user.locator(`#held-${item.id}`);
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Look and approve' }).click();
  await user.getByRole('dialog').getByRole('button', { name: 'Allow with passkey' }).click();
  await expect(user.locator(`#held-${item.id}`)).toHaveCount(0);

  expect(held.get(item.id)?.state).toBe('approved');
  expect(decided).toContainEqual({ id: item.id, state: 'approved' });
  const id12 = (new LocalPasskeyStore(POLICY).list()[0]?.credentialId ?? '').slice(0, 12);
  const line = readAudit(POLICY).find(
    (l) => l.action === 'held.approve' && String(l.target).includes(item.id),
  );
  expect(line).toMatchObject({ method: 'setup-passkey', device: `passkey:${id12}` });
});

test('refuse with the passkey: the held action does not run', async () => {
  const item = heldItem('b2b2b2b2b2', 'Delete the old volume');
  await signInUser();
  const card = user.locator(`#held-${item.id}`);
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Deny' }).click();
  await user.getByRole('dialog').getByRole('button', { name: 'Yes, deny' }).click();
  await expect(user.locator(`#held-${item.id}`)).toHaveCount(0);

  expect(held.get(item.id)?.state).toBe('denied');
  expect(decided).toContainEqual({ id: item.id, state: 'denied' });
  expect(decided).not.toContainEqual({ id: item.id, state: 'approved' });
  const line = readAudit(POLICY).find((l) => l.action === 'held.deny' && String(l.target).includes(item.id));
  expect(line?.method).toBe('setup-passkey');
});

test('request-bound: an assertion made for one held item cannot approve another; the try is refused and audited', async () => {
  const first = heldItem('c3c3c3c3c3', 'Restart the API');
  const other = heldItem('d4d4d4d4d4', 'Open port 22 to the internet');
  await signInUser();
  await expect(user.locator(`#held-${first.id}`)).toBeVisible();

  // the touch the person makes for the first item is caught on its way out and sent for the other item instead
  let caught: { body: Record<string, unknown>; auth: string } | null = null;
  await user.route('**/api/passkey/change', async (route) => {
    caught = {
      body: route.request().postDataJSON() as Record<string, unknown>,
      auth: (await route.request().allHeaders()).authorization ?? '',
    };
    await route.abort();
  });
  await user.locator(`#held-${first.id}`).getByRole('button', { name: 'Look and approve' }).click();
  await user.getByRole('dialog').getByRole('button', { name: 'Allow with passkey' }).click();
  await expect.poll(() => caught !== null).toBe(true);
  await user.unroute('**/api/passkey/change');
  const got = caught as unknown as { body: Record<string, unknown>; auth: string };
  expect((got.body.change as { id: string }).id).toBe(first.id);

  const otherChange = { ...(got.body.change as Record<string, unknown>), id: other.id };
  const replay = await user.evaluate(
    async ({ body, auth }) => {
      const r = await fetch('/api/passkey/change', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify(body),
      });
      return { status: r.status, text: await r.text() };
    },
    { body: { ...got.body, change: otherChange }, auth: got.auth },
  );
  expect(replay.status, replay.text).toBe(403);
  expect(held.get(other.id)?.state).toBe('held');
  expect(held.get(first.id)?.state).toBe('held');
  expect(decided.map((d) => d.id)).not.toContain(other.id);
  const refused = readAudit(POLICY).find(
    (l) => l.action === 'passkey.refused' && String(l.target).includes(other.id),
  );
  expect(refused, 'the replay is audited').toBeTruthy();
  expect(refused?.method).toBe('setup-passkey');
});

test('terminal pairing still works next to the passkey: approvals pair with the fingerprint, then the browser approves', async () => {
  expect(new LocalPasskeyStore(POLICY).list()).toHaveLength(1);
  const item = heldItem('e5e5e5e5e5', 'Run the database migration');
  const ctx = await browser.newContext();
  const paired = await ctx.newPage();
  await paired.goto(`http://127.0.0.1:${port}/`);
  // on the IP address the page offers the passkey at its localhost address, and pairing as before
  await expect(paired.getByRole('link', { name: 'Use your approval passkey' })).toHaveAttribute(
    'href',
    `http://localhost:${port}/`,
  );
  const pairAnswer = paired.waitForResponse((r) => r.url().endsWith('/api/pair'));
  await paired.getByRole('button', { name: 'Pair this browser' }).click();
  const p = (await (await pairAnswer).json()) as { code: string; fingerprint: string };
  await expect(paired.getByText(p.fingerprint)).toBeVisible();

  const out: string[] = [];
  let question = '';
  await approvalsPair(
    {
      dir: POLICY,
      instance: 'this computer',
      out: (l) => out.push(l),
      ask: async (q) => {
        question = q;
        return q.includes(p.fingerprint) ? 'yes' : 'no';
      },
    },
    p.code,
  );
  expect(question).toContain(p.fingerprint);
  expect(out.join('\n')).toContain('Paired.');

  const card = paired.locator(`#held-${item.id}`);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole('button', { name: 'Look and approve' }).click();
  await paired.getByRole('dialog').getByRole('button', { name: 'Yes, approve' }).click();
  await expect(paired.locator(`#held-${item.id}`)).toHaveCount(0);
  expect(held.get(item.id)?.state).toBe('approved');
  const line = readAudit(POLICY).find(
    (l) => l.action === 'held.approve' && String(l.target).includes(item.id),
  );
  expect(line?.method).not.toBe('setup-passkey');
  expect(String(line?.device ?? '')).not.toMatch(/^passkey:/);
  expect(new DeviceStore(POLICY).devices()).toHaveLength(1);
  await ctx.close();
});

test('after the passkey is removed on the page, it can no longer approve, refuse or sign in', async () => {
  const credentialId = new LocalPasskeyStore(POLICY).list()[0]?.credentialId as string;
  const toApprove = heldItem('f6f6f6f6f6', 'Push the release tag');
  const toRefuse = heldItem('a7a7a7a7a7', 'Rotate the deploy key');
  // the page keeps its session in memory only: read it from the requests it makes
  let auth = '';
  const seen = (r: { headers(): Record<string, string> }) => {
    const a = r.headers().authorization;
    if (a) auth = a;
  };
  user.on('request', seen);
  await signInUser();
  await expect(user.locator(`#held-${toApprove.id}`)).toBeVisible();
  expect(auth).toMatch(/^Bearer /);
  user.off('request', seen);
  const session = auth;

  await expect(user.getByRole('heading', { name: 'Approval passkey' })).toBeVisible();
  await user.getByRole('button', { name: 'Remove', exact: true }).first().click();
  await user.getByRole('dialog').getByRole('button', { name: 'Yes, remove' }).click();
  await expect.poll(() => new LocalPasskeyStore(POLICY).list().length).toBe(0);
  expect(JSON.parse(runnerCli('approvals', 'passkey', 'list', '--json').stdout)).toEqual({ passkeys: [] });

  // the session the passkey opened neither approves nor refuses any more
  const tries = await user.evaluate(
    async ({ approve, deny, auth: bearer }) => {
      const post = (path: string, body: unknown) =>
        fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: bearer },
          body: JSON.stringify(body),
        }).then((r) => r.status);
      return {
        challenge: await post('/api/passkey/change-challenge', { change: approve }),
        deny: await post('/api/change', deny),
      };
    },
    {
      approve: { action: 'held.approve', id: toApprove.id, version: heldVersion(toApprove) },
      deny: { action: 'held.deny', id: toRefuse.id },
      auth: session,
    },
  );
  expect(tries).toEqual({ challenge: 401, deny: 401 });
  expect(held.get(toApprove.id)?.state).toBe('held');
  expect(held.get(toRefuse.id)?.state).toBe('held');

  // a fresh sign-in with the removed credential is refused
  const signIn = await user.evaluate(
    async ({ id }) => {
      const b64 = (t: string) => {
        const n = t.replace(/-/g, '+').replace(/_/g, '/');
        const s = atob(n + '='.repeat((4 - (n.length % 4)) % 4));
        return Uint8Array.from(s, (c) => c.charCodeAt(0)).buffer;
      };
      const u = (buf: ArrayBuffer) =>
        btoa(String.fromCharCode(...new Uint8Array(buf)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');
      const post = (path: string, body: unknown) =>
        fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const c = await (await post('/api/passkey/session-challenge', {})).json();
      const cred = (await navigator.credentials.get({
        publicKey: {
          challenge: b64(c.challenge),
          rpId: 'localhost',
          allowCredentials: [{ type: 'public-key', id: b64(id) }],
          userVerification: 'required',
        },
      })) as PublicKeyCredential;
      const r = cred.response as AuthenticatorAssertionResponse;
      const res = await post('/api/passkey/session', {
        nonce: c.nonce,
        credentialId: u(cred.rawId),
        clientDataJSON: u(r.clientDataJSON),
        authenticatorData: u(r.authenticatorData),
        signature: u(r.signature),
      });
      return { status: res.status, allow: c.allowCredentials as string[] };
    },
    { id: credentialId },
  );
  expect(signIn.allow).toEqual([]);
  expect(signIn.status).toBe(401);
  await user.goto(`http://localhost:${port}/`);
  await expect(user.getByRole('heading', { name: 'Pair this browser' })).toBeVisible();
  await expect(user.getByRole('button', { name: 'Sign in with your approval passkey' })).toHaveCount(0);
  expect(readAudit(POLICY).some((l) => l.action === 'passkey.remove')).toBe(true);
});
