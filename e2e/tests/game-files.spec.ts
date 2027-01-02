import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import {
  EXAMPLE_GAME,
  type GameFile,
  gameZip,
  MP3,
  PNG,
} from '../../packages/shared/test/helpers/game-fixtures.ts';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import {
  ADMIN,
  BASE_URL,
  DATABASE_URL,
  E2E_DIR,
  IN_AGENT_SESSION,
  paths,
  ROOT,
  runEmail,
  shotPath,
} from '../support/env.ts';
import {
  addRepoRoot,
  killRunner,
  ownerSetupBeforeStart,
  pairRunner,
  startRunner,
} from '../support/runner.ts';

// Adding files to a web-game project later (APP-4 card 4, section 5, screen S5): the Game files part of the project page,
// Add files with its two choices, the list of what is new, changed and taken out before anything is sent, Cancel, the same
// files twice, and what Send leaves behind. No word of git on these screens.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('game-files');
const PERSON = { email: runEmail('gamefiles'), name: 'E2E Game Files', password: 'gamefiles-password-12345' };
const GIT_WORDS = /\b(git|repository|commit|branch|merge|conflict|push)\b/i;
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

let api: APIRequestContext;
let page: Page;
let projectId = '';
let projectKey = '';

const zipOf = (name: string, files: GameFile[]) => ({
  name,
  mimeType: 'application/zip',
  buffer: Buffer.from(gameZip(files)),
});
const same = (paths_: string[]): GameFile[] => EXAMPLE_GAME.filter((f) => paths_.includes(f.path));
const without = (drop: string[]): GameFile[] => EXAMPLE_GAME.filter((f) => !drop.includes(f.path));
/** The example game with a new game.js, no moo.mp3 and a new level2.png. */
const NEWER: GameFile[] = [
  ...without(['game.js', 'sounds/moo.mp3']),
  { path: 'game.js', bytes: text("localStorage.setItem('best', '5');") },
  { path: 'level2.png', bytes: PNG() },
];

async function expectNoGitWords(p: Page, where: string) {
  const visible = await p.locator('body').innerText();
  expect(
    visible.match(GIT_WORDS)?.[0] ?? null,
    `${where}: visible text says a git word\n${visible}`,
  ).toBeNull();
}
async function shot(p: Page, name: string) {
  await p.screenshot({ path: shotPath(`${name}.png`), fullPage: true });
  await test.info().attach(name, { path: shotPath(`${name}.png`), contentType: 'image/png' });
}
const versions = async () =>
  q<{ n: number; kind: string; state: string }>(
    'SELECT n, kind, state FROM game_file_versions WHERE project_id=$1 ORDER BY n',
    [projectId],
  );
const cardCount = async () =>
  Number(
    (await q<{ n: string }>('SELECT count(*) n FROM cards WHERE project_id=$1', [projectId]))[0]?.n ?? 0,
  );

async function openAdd(choice: 'replace' | 'add') {
  await page.goto(`/p/${projectKey}`);
  await expect(page.getByTestId('game-files')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('game-files-add').click();
  await expect(page.getByTestId('add-game-files')).toBeVisible();
  await page.getByTestId(`gf-kind-${choice}`).check();
  await page.getByTestId('gf-next').click();
}
async function pick(files: GameFile[]) {
  await page.getByTestId('game-file-input').setInputFiles(zipOf('files.zip', files));
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, PERSON);
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(PERSON.email, PERSON.password);
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Game Files Box', HOME);
  const root = `${E2E_DIR}/repos-game-files`;
  mkdirSync(root, { recursive: true });
  addRepoRoot(root, HOME);
  if (!IN_AGENT_SESSION) ownerSetupBeforeStart(HOME, { setupDone: true });
  startRunner({}, HOME);
  await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  const agents = (await (await api.get('/api/agents')).json()).agents as any[];
  const ada = agents.find((a) => a.roleKey === 'ceo' || a.isCeo || a.role === 'ceo');
  expect(ada, 'the organization has its CEO').toBeTruthy();
  const res = await api.patch(`/api/agents/${ada.id}`, { data: { runtime: 'mock', model: 'mock' } });
  expect(res.ok(), await res.text()).toBeTruthy();
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

test('start a project from the example game: its Game files part lists the first upload', async () => {
  await page.goto('/new');
  await page.getByTestId('plan-tile-web-game').click();
  await page.getByTestId('game-file-input').setInputFiles(zipOf('farm-memory.zip', EXAMPLE_GAME));
  await expect(page.getByTestId('game-summary')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('upload-text').fill('A memory game with farm animals.');
  await page.getByTestId('upload-draft').click();
  await expect(page.getByTestId('upload-plan')).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('upload-plan-age').locator('input[type=radio]').first().click();
  await page.getByTestId('plan-start').click();
  await expect(page).toHaveURL(/\/new\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  const jobId = page.url().split('/new/')[1] as string;
  await expect
    .poll(
      async () =>
        (
          await q<{ state: string }>("SELECT state FROM bootstrap_steps WHERE job_id=$1 AND step='commit'", [
            jobId,
          ])
        )[0]?.state,
      { timeout: 100_000, intervals: [2_000] },
    )
    .toBe('done');
  const [row] = await q<{ id: string; key: string }>(
    'SELECT p.id, p.key FROM bootstrap_jobs j JOIN projects p ON p.id=j.project_id WHERE j.id=$1',
    [jobId],
  );
  projectId = row!.id;
  projectKey = row!.key;
  await expect.poll(async () => (await versions()).length, { timeout: 30_000 }).toBe(1);

  await page.goto(`/p/${projectKey}`);
  const part = page.getByTestId('game-files');
  await expect(part).toBeVisible({ timeout: 30_000 });
  await expect(part.getByRole('heading', { name: 'Game files' })).toBeVisible();
  const rows = part.getByTestId('game-files-version');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('First upload');
  await expect(rows.first()).toContainText(`${EXAMPLE_GAME.length} files`);
  await expect(rows.first()).toContainText('E2E Game Files');
  await expect(part.getByTestId('game-files-state').first()).toHaveText(/Added/);
  await expect(part.getByTestId('game-files-add')).toBeEnabled();
  await expectNoGitWords(page, 'Game files part');
  await shot(page, 'game-files-part');
});

test('a project that was not started from files has no Game files part', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const res = await admin.get('/api/projects');
  const list = ((await res.json()).projects ?? []) as { id: string; key: string }[];
  expect(list.length, 'the admin has a project').toBeGreaterThan(0);
  const other = list[0]!;
  const ctx = await page
    .context()
    .browser()!
    .newContext({ storageState: await admin.storageState() });
  const p = await ctx.newPage();
  await p.goto(`/p/${other.key}`);
  await expect(p.getByRole('heading').first()).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('game-files')).toHaveCount(0);
  await ctx.close();
});

test('Add files offers exactly two choices; Cancel leaves the project unchanged', async () => {
  const cards = await cardCount();
  await page.goto(`/p/${projectKey}`);
  await page.getByTestId('game-files-add').click();
  const kinds = page.getByTestId('gf-kind').locator('input[type=radio]');
  await expect(kinds).toHaveCount(2);
  await expect(page.getByTestId('gf-kind-replace')).toBeVisible();
  await expect(page.getByTestId('gf-kind-add')).toBeVisible();
  await expect(page.getByTestId('gf-next')).toBeDisabled();
  await expect(page.getByTestId('add-game-files')).toContainText('A newer version of the whole game');
  await expect(page.getByTestId('add-game-files')).toContainText('Extra pictures and sounds');
  await expectNoGitWords(page, 'S5 choice');
  await shot(page, 'game-files-S5-choice');
  await page.getByTestId('gf-kind-replace').check();
  await page.getByTestId('gf-next').click();
  await pick(NEWER);
  await expect(page.getByTestId('gf-send')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('gf-cancel').click();
  await expect(page.getByTestId('add-game-files')).toHaveCount(0);
  expect(await versions()).toHaveLength(1);
  expect(await cardCount()).toBe(cards);
});

test('extra pictures and sounds: new and changed, no taken-out list, nothing removed', async () => {
  await openAdd('add');
  await pick([
    { path: 'images/cow.png', bytes: new Uint8Array([...PNG(), 1, 2, 3]) },
    { path: 'images/sheep.png', bytes: PNG() },
    { path: 'sounds/baa.mp3', bytes: MP3() },
  ]);
  await expect(page.getByTestId('gf-send')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('gf-new')).toContainText('New (2)');
  await expect(page.getByTestId('gf-changed')).toContainText('Changed (1)');
  await expect(page.getByTestId('gf-changed')).toContainText('images/cow.png');
  await expect(page.getByTestId('gf-removed')).toHaveCount(0);
  await expectNoGitWords(page, 'S5 extra files');
  await shot(page, 'game-files-S5-extra-files');
  await page.getByTestId('gf-cancel').click();
  expect(await versions()).toHaveLength(1);
});

test('a newer version of the whole game: new, changed and taken out are listed before anything is sent', async () => {
  await openAdd('replace');
  await pick(NEWER);
  await expect(page.getByTestId('gf-send')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('gf-new')).toContainText('New (1)');
  await expect(page.getByTestId('gf-new')).toContainText('level2.png');
  await expect(page.getByTestId('gf-changed')).toContainText('game.js');
  await expect(page.getByTestId('gf-removed')).toContainText('Taken out (1)');
  await expect(page.getByTestId('gf-removed')).toContainText('sounds/moo.mp3');
  await expectNoGitWords(page, 'S5 newer version');
  await shot(page, 'game-files-S5-newer-version');
  // nothing is sent before Send
  expect(await versions()).toHaveLength(1);
  await page.getByTestId('gf-cancel').click();
});

test('the same files as last time: "Nothing new", no upload and no card', async () => {
  const cards = await cardCount();
  await openAdd('replace');
  await pick(EXAMPLE_GAME);
  await expect(page.getByTestId('gf-nothing')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('gf-nothing')).toContainText('Nothing new');
  await expect(page.getByTestId('gf-send')).toHaveCount(0);
  await shot(page, 'game-files-S5-nothing-new');
  await page.getByTestId('gf-close').click();
  expect(await versions()).toHaveLength(1);
  expect(await cardCount()).toBe(cards);
});

test('Send: a new upload appears in the Game files part with a card, and Add files waits', async () => {
  const cards = await cardCount();
  await openAdd('replace');
  await pick(NEWER);
  await page.getByTestId('gf-send').click({ timeout: 30_000 });
  await expect(page.getByTestId('gf-sent')).toBeVisible({ timeout: 30_000 });
  await expectNoGitWords(page, 'S5 sent');
  await page
    .getByTestId('gf-close')
    .first()
    .click()
    .catch(() => {});
  const v = await versions();
  expect(v.map((x) => x.kind)).toEqual(['first', 'replace']);
  expect(await cardCount()).toBe(cards + 1);
  await page.goto(`/p/${projectKey}`);
  const rows = page.getByTestId('game-files').getByTestId('game-files-version');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('A newer version of the whole game');
  await expect(rows.first()).toContainText(`${NEWER.length} files`);
  await expect(rows.nth(1)).toContainText('First upload');
  await expect(rows.first().getByTestId('game-files-state')).toHaveText(
    /Being added|Added|Could not be added/,
  );
  await expectNoGitWords(page, 'Game files part after Send');
  await shot(page, 'game-files-part-after-send');
});
