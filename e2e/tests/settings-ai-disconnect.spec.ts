import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// Settings > AI accounts: Disconnect of the main ChatGPT / Gemini sign-in. The runner decides (the `signOut` fact on the
// status); the page asks first, naming the agents, and shows a reason with one step instead when the sign-in is also the
// person's own. The runner answers are staged in the browser: the real paired computer supplies everything else.
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: 'aidisconnect@e2e.test',
  name: 'E2E AiDisconnect',
  password: 'aidisconnect-password-12345',
};
const AGENTS = [
  { scope: 'codex', agentId: '00000000-0000-4000-8000-000000000031', name: 'Ada Codex' },
  { scope: 'codex', agentId: '00000000-0000-4000-8000-000000000032', name: 'Grace Codex' },
  { scope: 'gemini', agentId: '00000000-0000-4000-8000-000000000033', name: 'Linus Gemini' },
];

let page: Page;
let api: APIRequestContext;
let wsId: string;
let removeBodies: Array<Record<string, unknown>> = [];
let removed = false;
let signOut: Record<string, unknown> | undefined;

// biome-ignore lint/suspicious/noExplicitAny: the staged response is patched loosely
type Json = any;

async function stage(kind: 'codex' | 'gemini') {
  removeBodies = [];
  removed = false;
  const tileId = kind;
  await page.route(`**/api/workstations/${wsId}/integrations`, async (route) => {
    const real: Json = await (await route.fetch()).json();
    const others = (real.integrations as Json[]).filter((s) => !(s.kind === kind && s.instance === ''));
    const main = removed
      ? { kind, instance: '', state: 'not_connected', checkedAt: new Date().toISOString(), scope: 'machine' }
      : {
          kind,
          instance: '',
          state: 'connected',
          account: 'me@example.test',
          checkedAt: new Date().toISOString(),
          scope: 'machine',
          ...(signOut ? { signOut } : {}),
        };
    await route.fulfill({ json: { ...real, integrations: [...others, main] } });
  });
  await page.route(`**/api/workstations/${wsId}/ai-runtimes`, async (route) => {
    const real: Json = await (await route.fetch()).json();
    const tiles = (real.tiles as Json[]).map((t) =>
      t.id === tileId
        ? {
            ...t,
            installed: true,
            runnerTooOld: false,
            accounts: [
              {
                key: 'main',
                main: true,
                kind: 'login',
                state: removed ? 'none' : 'ok',
                usage: 'ok',
                canPromote: false,
                ...(removed ? {} : { email: 'me@example.test' }),
              },
            ],
          }
        : t,
    );
    await route.fulfill({ json: { ...real, online: true, tiles, mainAccountAgents: AGENTS } });
  });
  await page.route(`**/api/workstations/${wsId}/integrations/remove`, async (route) => {
    removeBodies.push(route.request().postDataJSON());
    removed = true;
    await route.fulfill({
      status: 202,
      json: { id: '00000000-0000-4000-8000-000000000900', state: 'pending', queued: true },
    });
  });
  await page.route('**/integrations/requests/**', (route) =>
    route.fulfill({ json: { id: '00000000-0000-4000-8000-000000000900', state: 'done' } }),
  );
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Disc Box', paths.runnerHome('disc-box'));
  const list = (await (await api.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    name: string;
  }>;
  wsId = list.find((w) => w.name === 'Disc Box')?.id as string;
  expect(wsId).toBeTruthy();
  const now = (await (await api.post('/api/test/clock', { data: { advanceMs: 0 } })).json()).now as string;
  await q('UPDATE workstations SET connected=true, last_seen_at=$2::timestamptz WHERE id=$1', [wsId, now]);
});
test.afterAll(async () => {
  await pool.end();
});
test.afterEach(async () => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const [service, kind, name, mine, other] of [
  ['chatgpt', 'codex', 'ChatGPT', 'Ada Codex', 'Linus Gemini'],
  ['gemini', 'gemini', 'Gemini', 'Linus Gemini', 'Ada Codex'],
] as const) {
  test(`${service}: Disconnect asks first and names the agents; Cancel sends nothing; confirming signs out and the row shows not connected`, async () => {
    signOut = { from: 'page' };
    await stage(kind);
    await page.goto('/settings/ai');
    const row = page.getByTestId(`ai-${wsId}-${service}`);
    await expect(row).toHaveAttribute('data-state', 'connected');
    await page.getByTestId(`ai-${wsId}-${service}-toggle`).click();
    await expect(page.getByTestId(`ai-signout-${kind}-main`)).toHaveCount(0);

    await page.getByTestId(`ai-disconnect-${kind}-main`).click();
    const agents = page.getByTestId('ai-disconnect-agents');
    await expect(agents).toContainText(mine);
    await expect(agents).not.toContainText(other);
    await page.getByRole('button', { name: 'Cancel' }).click();
    expect(removeBodies).toHaveLength(0);
    await expect(row).toHaveAttribute('data-state', 'connected');

    await page.getByTestId(`ai-disconnect-${kind}-main`).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByText(`Main ${name} account disconnected`)).toBeVisible();
    expect(removeBodies).toHaveLength(1);
    expect(removeBodies[0]).toMatchObject({ kind, instance: '' });
    await expect(row).toHaveAttribute('data-state', 'not_connected');
  });
}

test('the person’s own sign-in: no Disconnect, the reason and one step instead, nothing is requested', async () => {
  signOut = {
    from: 'terminal',
    reason:
      'This ChatGPT sign-in is also your own command line sign-in on this computer, so Guildwise does not remove it.',
    step: 'Run `codex logout` in a terminal on this computer.',
  };
  await stage('codex');
  await page.goto('/settings/ai');
  await expect(page.getByTestId(`ai-${wsId}-chatgpt`)).toHaveAttribute('data-state', 'connected');
  await page.getByTestId(`ai-${wsId}-chatgpt-toggle`).click();
  const note = page.getByTestId('ai-signout-codex-main');
  await expect(note).toContainText('also your own command line sign-in');
  await expect(note.locator('code')).toHaveText('codex logout');
  await expect(page.getByTestId('ai-disconnect-codex-main')).toHaveCount(0);
  expect(removeBodies).toHaveLength(0);
  await expect(page.locator('body')).not.toContainText(/\/home\/|auth\.json/);
});
