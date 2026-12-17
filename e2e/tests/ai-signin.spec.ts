import { generateKeyPairSync } from 'node:crypto';
import { expect, type Page, type Route, test } from '@playwright/test';
import { ADMIN } from '../support/env.ts';

// "Sign in to your AI" (/start/ai): the page the user sees while the runner does the work on the computer. The runner
// is played at the API edge: the browser's calls to the integration routes are answered with what a runner reports
// (found sign-in, waiting for the provider page, connected, install failed, expired). The words are the drawn ones
// of GW2-02-SCREENS fr-12 to fr-14 and the proposed ones for the states that are not drawn.
test.describe.configure({ mode: 'serial' });

const WS = '0192f3a0-0000-7000-8000-0000000000c1';
const NOW = new Date().toISOString();
const COMPUTER = 'Sam’s PC';

type Status = Record<string, unknown>;
const st = (kind: string, state: string, over: Status = {}): Status => ({
  kind,
  instance: '',
  state,
  scope: 'machine',
  checkedAt: NOW,
  ...over,
});

const reqDto = (id: string, over: Status): Status => ({
  id,
  op: 'session',
  kind: 'claude-code',
  instance: '',
  method: null,
  state: 'pending',
  prompt: null,
  status: null,
  error: null,
  createdAt: NOW,
  updatedAt: NOW,
  expiresAt: NOW,
  ...over,
});

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

type Fake = {
  statuses: Status[];
  /** Answer of GET .../requests/:id, by request id. */
  requests: Record<string, () => Status>;
  posts: { path: string; body: unknown }[];
};

async function fakeRunner(page: Page, fake: Fake) {
  await page.route('**/api/integrations/workstations', (r) =>
    json(r, {
      workstations: [
        { id: WS, name: COMPUTER, connected: true, lastSeenAt: NOW, needsAttention: 0, total: 2 },
      ],
    }),
  );
  await page.route(`**/api/workstations/${WS}/integrations`, (r) =>
    json(r, {
      workstation: { id: WS, name: COMPUTER },
      key: null,
      serverTime: NOW,
      runner: { connected: true, version: '9.0.0', integrationsVersion: 1, policy: null },
      integrations: fake.statuses,
      activeSessions: [],
      legacy: false,
    }),
  );
  await page.route(`**/api/workstations/${WS}/integrations/**`, async (r) => {
    const url = new URL(r.request().url());
    const path = url.pathname.split('/integrations/')[1] ?? '';
    if (r.request().method() === 'POST') {
      const body = r.request().postDataJSON() as { requestId?: string };
      fake.posts.push({ path, body });
      const id = path === 'install' ? (body.requestId ?? 'install-1') : 'sess-1';
      return json(r, { id, state: 'pending' }, 202);
    }
    const m = /^requests\/(.+)$/.exec(path);
    const answer = m?.[1] ? fake.requests[m[1]] : undefined;
    return answer ? json(r, answer()) : json(r, reqDto(m?.[1] ?? 'x', {}));
  });
}

async function login(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('empty: no sign-in found shows the drawn list and no "Use this"', async ({ page }) => {
  await fakeRunner(page, { statuses: [st('claude-code', 'not_connected')], requests: {}, posts: [] });
  await page.goto(`/start/ai?workstation=${WS}`);
  await expect(page.getByRole('heading', { name: 'Sign in to your AI' })).toBeVisible();
  await expect(
    page.getByText('Agents think with the AI plan you already have. Guildwise adds no AI charge of its own.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use this' })).toHaveCount(0);
  await expect(page.getByText('Plus or Pro plan, runs Codex')).toBeVisible();
  await expect(page.getByText('Pay per use, from any provider')).toBeVisible();
  await expect(page.getByRole('link', { name: 'See what each plan allows.' })).toBeVisible();
});

test('found: "Use this" starts the runner’s own sign-in, waits, then shows signed in', async ({ page }) => {
  const fake: Fake = {
    statuses: [
      st('claude-code', 'not_connected', {
        signInMethod: 'claude_login',
        found: { label: 'sam@pawsome.studio', plan: 'max', source: 'installer', checkedAt: NOW },
      }),
    ],
    requests: {},
    posts: [],
  };
  let polls = 0;
  fake.requests['sess-1'] = () => {
    polls += 1;
    if (polls < 3)
      return reqDto('sess-1', {
        state: 'awaiting_user',
        prompt: { url: 'https://claude.ai/oauth/authorize?x=1', urlHost: 'claude.ai' },
      });
    return reqDto('sess-1', {
      state: 'done',
      status: st('claude-code', 'connected', { account: 'sam@pawsome.studio' }),
    });
  };
  await fakeRunner(page, fake);
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await page.goto(`/start/ai?workstation=${WS}`);
  await expect(page.getByText('Found on this computer: Claude Code, signed in')).toBeVisible();
  await expect(page.getByText('sam@pawsome.studio · Max plan')).toBeVisible();
  await page.getByRole('button', { name: 'Use this' }).click();
  await expect(page.getByText('Finish in the Claude window')).toBeVisible();
  await expect(page.getByText('Waiting for Claude…')).toBeVisible();
  await expect(page.getByText('Claude is signed in')).toBeVisible({ timeout: 15_000 });
  expect(fake.posts.find((p) => p.path === 'sessions')?.body).toEqual({
    kind: 'claude-code',
    instance: '',
    method: 'claude_login',
  });
});

test('Codex: Sign in shows the device code page and ends signed in', async ({ page }) => {
  const fake: Fake = {
    statuses: [st('codex', 'not_connected', { signInMethod: 'codex_login' })],
    requests: {},
    posts: [],
  };
  let polls = 0;
  fake.requests['sess-1'] = () => {
    polls += 1;
    return polls < 3
      ? reqDto('sess-1', {
          kind: 'codex',
          state: 'awaiting_user',
          prompt: {
            url: 'https://auth.openai.com/codex/device',
            urlHost: 'auth.openai.com',
            userCode: 'AB12-CD345',
          },
        })
      : reqDto('sess-1', { kind: 'codex', state: 'done', status: st('codex', 'connected') });
  };
  await fakeRunner(page, fake);
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await page.goto(`/start/ai?workstation=${WS}`);
  await page.getByRole('button', { name: 'Sign in: ChatGPT' }).click();
  await expect(page.getByText('Finish in the ChatGPT window')).toBeVisible();
  await expect(page.getByText('AB12-CD345')).toBeVisible();
  await expect(page.getByText('ChatGPT is signed in')).toBeVisible({ timeout: 15_000 });
  expect(fake.posts.find((p) => p.path === 'sessions')?.body).toMatchObject({
    kind: 'codex',
    method: 'codex_login',
  });
});

test('missing runtime: install fails with the reason, Try again installs, then sign-in continues', async ({
  page,
}) => {
  const fake: Fake = {
    statuses: [st('codex', 'unavailable', { installable: true, detail: 'Codex is not installed.' })],
    requests: {},
    posts: [],
  };
  let installs = 0;
  await fakeRunner(page, fake);
  await page.route(`**/api/workstations/${WS}/integrations/requests/*`, (r) => {
    const id = r.request().url().split('/').pop() ?? '';
    if (id === 'sess-1')
      return json(r, reqDto('sess-1', { kind: 'codex', state: 'done', status: st('codex', 'connected') }));
    return json(
      r,
      installs === 1
        ? reqDto(id, { op: 'install', kind: 'codex', state: 'failed', error: 'There is no network.' })
        : reqDto(id, { op: 'install', kind: 'codex', state: 'done' }),
    );
  });
  await page.route(`**/api/workstations/${WS}/integrations/install`, (r) => {
    installs += 1;
    const body = r.request().postDataJSON() as { requestId: string };
    return json(r, { id: body.requestId, state: 'pending' }, 202);
  });
  await page.goto(`/start/ai?workstation=${WS}`);
  await page.getByRole('button', { name: 'Sign in: ChatGPT' }).click();
  await expect(page.getByText(`Codex could not be installed on ${COMPUTER}.`)).toBeVisible();
  await expect(page.getByText('There is no network.')).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('ChatGPT is signed in')).toBeVisible({ timeout: 15_000 });
  expect(installs).toBe(2);
});

test('an expired sign-in shows the failed state and can be restarted', async ({ page }) => {
  const fake: Fake = {
    statuses: [st('claude-code', 'not_connected', { signInMethod: 'claude_login' })],
    requests: {},
    posts: [],
  };
  let sessions = 0;
  await fakeRunner(page, fake);
  await page.route(`**/api/workstations/${WS}/integrations/sessions`, (r) => {
    sessions += 1;
    return json(r, { id: `sess-${sessions}`, state: 'pending' }, 202);
  });
  await page.route(`**/api/workstations/${WS}/integrations/requests/*`, (r) => {
    const id = r.request().url().split('/').pop() ?? '';
    return json(
      r,
      id === 'sess-1'
        ? reqDto(id, { state: 'expired' })
        : reqDto(id, { state: 'done', status: st('claude-code', 'connected') }),
    );
  });
  await page.goto(`/start/ai?workstation=${WS}`);
  await page.getByRole('button', { name: 'Sign in: Claude' }).click();
  await expect(page.getByText('The Claude sign-in page expired.')).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Claude is signed in')).toBeVisible({ timeout: 15_000 });
  expect(sessions).toBe(2);
});

test('the API key row opens the key dialog', async ({ page }) => {
  await fakeRunner(page, { statuses: [st('claude-code', 'not_connected')], requests: {}, posts: [] });
  await page.goto(`/start/ai?workstation=${WS}`);
  await page.getByRole('button', { name: 'Paste key: An API key' }).click();
  await expect(page.getByRole('heading', { name: 'Paste your API key' })).toBeVisible();
});

test('API key: the key leaves the browser only sealed; the done screen shows the last 4 characters', async ({
  page,
}) => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const KEY = 'sk-ant-e2e-secret-value-7Q3Z';
  const fake: Fake = { statuses: [st('claude-code', 'not_connected')], requests: {}, posts: [] };
  await fakeRunner(page, fake);
  await page.route(`**/api/workstations/${WS}/integrations`, (r) =>
    json(r, {
      workstation: { id: WS, name: COMPUTER },
      key: { keyId: 'e2e-key-1', publicKey: spki },
      serverTime: new Date().toISOString(),
      runner: { connected: true, version: '9.0.0', integrationsVersion: 1, policy: null },
      integrations: fake.statuses,
      activeSessions: [],
      legacy: false,
    }),
  );
  await page.route(`**/api/workstations/${WS}/integrations/connect`, (r) => {
    fake.posts.push({ path: 'connect', body: r.request().postDataJSON() });
    return json(
      r,
      { id: (r.request().postDataJSON() as { requestId: string }).requestId, state: 'pending' },
      202,
    );
  });
  await page.route(`**/api/workstations/${WS}/integrations/requests/*`, (r) =>
    json(
      r,
      reqDto(r.request().url().split('/').pop() ?? '', {
        op: 'connect',
        state: 'done',
        status: st('claude-code', 'connected', { method: 'api_key', keyEnding: '7Q3Z' }),
      }),
    ),
  );
  await page.goto(`/start/ai?workstation=${WS}`);
  await page.getByRole('button', { name: 'Paste key: An API key' }).click();
  await page.getByLabel('Paste your API key').fill(KEY);
  await page.getByRole('button', { name: 'Save key' }).click();
  await expect(page.getByText('Key ending 7Q3Z', { exact: false })).toBeVisible({ timeout: 15_000 });
  const sent = fake.posts.find((p) => p.path === 'connect');
  expect(sent).toBeTruthy();
  expect(JSON.stringify(sent?.body)).not.toContain(KEY);
  expect(sent?.body).toMatchObject({ kind: 'claude-code', method: 'api_key' });
});
