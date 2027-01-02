import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { EXAMPLE_GAME, type GameFile, gameZip } from '../../packages/shared/test/helpers/game-fixtures.ts';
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

// Starting a project from an uploaded web game (APP-4 card 2, screens S3 and S4): drop a zip, pass the start block of S3
// ("Draft the plan"), the plan of S4 (kept on this computer by default, an age), Start, and end on the new project with
// its first card. No screen of the flow says git, repository, commit, branch or push. Two games: the choice comes first.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('game-upload-start');
const PERSON = {
  email: runEmail('gamestart'),
  name: 'E2E Game Starter',
  password: 'gamestart-password-12345',
};
const GIT_WORDS = /\b(git|repository|commit|branch|push)\b/i;

let api: APIRequestContext;
let page: Page;
let orgId: string;

const zipOf = (name: string, files: GameFile[]) => ({
  name,
  mimeType: 'application/zip',
  buffer: Buffer.from(gameZip(files)),
});

const page_ = (title: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1></body></html>`;
const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const TWO_GAMES: GameFile[] = [
  { path: 'cows/index.html', bytes: text(page_('Cow Game')) },
  { path: 'pigs/index.html', bytes: text(page_('Pig Game')) },
];

/** No visible word of git on this screen (the words list of the person-facing texts). */
async function expectNoGitWords(p: Page, where: string) {
  const visible = await p.locator('body').innerText();
  expect(
    visible.match(GIT_WORDS)?.[0] ?? null,
    `${where}: visible text says a git word\n${visible}`,
  ).toBeNull();
}

async function drop(p: Page, file: ReturnType<typeof zipOf>) {
  await p.goto('/new');
  await p.getByTestId('plan-tile-web-game').click();
  await expect(p.getByTestId('game-drop')).toBeVisible();
  await expectNoGitWords(p, 'S2');
  await p.getByTestId('game-file-input').setInputFiles(file);
  await expect(p.getByTestId('game-summary')).toBeVisible({ timeout: 30_000 });
}

const counts = async () => {
  const one = async (sql: string) => Number((await q<{ n: string }>(sql, [orgId]))[0]?.n ?? 0);
  return {
    projects: await one('SELECT count(*) n FROM projects WHERE org_id=$1'),
    cards: await one('SELECT count(*) n FROM cards WHERE org_id=$1'),
  };
};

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
  pairRunner(BASE_URL, code, 'Game Box', HOME);
  const root = `${E2E_DIR}/repos-game-upload-start`;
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
  orgId = (await (await api.get('/api/org')).json()).id as string;
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

test('two games: the choice comes before anything is created, and "one app" drafts one plan', async () => {
  await drop(page, zipOf('two-games.zip', TWO_GAMES));
  const start = page.getByTestId('upload-start');
  await expect(start).toBeVisible();
  const shape = page.getByTestId('upload-shape');
  await expect(shape).toBeVisible();
  await expect(page.getByTestId('upload-shape-per_game')).toBeVisible();
  await expect(page.getByTestId('upload-shape-one_app')).toBeVisible();
  // nothing is sent before a choice
  await expect(page.getByTestId('upload-draft')).toBeDisabled();
  expect(await counts()).toEqual({ projects: 0, cards: 0 });
  await expectNoGitWords(page, 'S3 with two games');
  await page.getByTestId('upload-shape-per_game').check();
  await expect(page.getByTestId('upload-per-game-note')).toBeVisible();
  await expect(page.getByTestId('upload-draft')).toBeEnabled();
  await expectNoGitWords(page, 'S3 per game');
  await shape.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shotPath('game-upload-start-two-games-choice.png'), fullPage: true });
  await test.info().attach('game-upload-start-two-games-choice', {
    path: shotPath('game-upload-start-two-games-choice.png'),
    contentType: 'image/png',
  });
  // one app: one plan, still nothing created
  await page.getByTestId('upload-shape-one_app').check();
  await expect(page.getByTestId('upload-per-game-note')).toHaveCount(0);
  await page.getByTestId('upload-draft').click();
  await expect(page.getByTestId('upload-plan')).toBeVisible({ timeout: 60_000 });
  await expectNoGitWords(page, 'S4 one app');
  expect(await counts()).toEqual({ projects: 0, cards: 0 });
  await page.getByTestId('plan-discard').first().click();
  await expect.poll(async () => (await counts()).projects).toBe(0);
});

test('drop the example zip, pass S3 and S4 (kept on this computer), end on the new project with its first card', async () => {
  await drop(page, zipOf('farm-memory.zip', EXAMPLE_GAME));
  const start = page.getByTestId('upload-start');
  await expect(start).toBeVisible();
  // a single game gives no several-games choice
  await expect(page.getByTestId('upload-shape')).toHaveCount(0);
  await expectNoGitWords(page, 'S3');
  await start.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shotPath('game-upload-start-S3.png'), fullPage: true });
  await test.info().attach('game-upload-start-S3', {
    path: shotPath('game-upload-start-S3.png'),
    contentType: 'image/png',
  });
  await page.getByTestId('upload-text').fill('A memory game for my four year old, with farm animals.');
  await page.getByTestId('upload-draft').click();

  // S4: the plan
  await expect(page.getByTestId('upload-plan')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('upload-kept-local')).toBeChecked();
  await expect(page.getByTestId('upload-kept-new')).not.toBeChecked();
  // Start waits for an age
  await expect(page.getByTestId('plan-start')).toBeDisabled();
  const ages = page.getByTestId('upload-plan-age').locator('input[type=radio]');
  expect(await ages.count()).toBeGreaterThan(0);
  await ages.first().click();
  await expect(ages.first()).toBeChecked();
  await expect(page.getByTestId('plan-start')).toBeEnabled();
  await expect(page.getByTestId('upload-plan-cards').getByRole('listitem')).not.toHaveCount(0);
  await expectNoGitWords(page, 'S4');
  await page.getByTestId('upload-plan').scrollIntoViewIfNeeded();
  await page.screenshot({ path: shotPath('game-upload-start-S4.png'), fullPage: true });
  await test.info().attach('game-upload-start-S4', {
    path: shotPath('game-upload-start-S4.png'),
    contentType: 'image/png',
  });

  await page.getByTestId('plan-start').click();
  await expect(page).toHaveURL(/\/new\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  const jobId = page.url().split('/new/')[1] as string;
  await expectNoGitWords(page, 'setup page');

  // the setup finishes: the game is kept on this computer and the first card is made
  // the job ends done, or stops at a step; the crew step needs the write limit of the agent tool, which some computers
  // (a sandboxed test shift) cannot give: that is the computer, not the game flow (reported in the annotations)
  const steps = async () =>
    q<{ step: string; state: string; error_code: string | null; error_facts: { httpCode?: string } | null }>(
      'SELECT step, state, error_code, error_facts FROM bootstrap_steps WHERE job_id=$1 ORDER BY position',
      [jobId],
    );
  const settled = async () => {
    const [j] = await q<{ state: string }>('SELECT state FROM bootstrap_jobs WHERE id=$1', [jobId]);
    const failed = (await steps()).find((x) => x.error_code);
    return j?.state === 'done' || failed ? `${j?.state}:${failed?.step ?? ''}` : 'running';
  };
  await expect.poll(settled, { timeout: 100_000, intervals: [2_000] }).not.toBe('running');
  const all = await steps();
  const stuck = all.find((x) => x.error_code);
  const hireLimit = stuck?.step === 'crew' && stuck.error_facts?.httpCode === 'write_limit_not_working';
  if (stuck && !hireLimit) throw new Error(`setup stopped: ${JSON.stringify(stuck)}`);
  for (const k of ['project', 'repository', 'commit'])
    expect(all.find((x) => x.step === k)?.state, k).toBe('done');
  const [row] = await q<{ project_id: string; spec: { firstCards: { title: string }[] } }>(
    'SELECT p.id project_id, j.spec FROM bootstrap_jobs j JOIN projects p ON p.id=j.project_id WHERE j.id=$1',
    [jobId],
  );
  // Ada drafted the first card from the summary
  expect(row?.spec.firstCards.map((c) => c.title)).toContain('Put the game in an app shell');
  const repos = await q<{ remote_url: string; local_workstation_id: string | null }>(
    'SELECT remote_url, local_workstation_id FROM project_repos WHERE project_id=$1',
    [row!.project_id],
  );
  expect(repos).toHaveLength(1);
  expect(repos[0]?.local_workstation_id, 'kept on this computer').toBeTruthy();
  // the first commit holds exactly the accepted files under game/, all as normal files
  const gitDir = repos[0]!.remote_url.replace(/^file:\/\//, '');
  const tree = execFileSync('git', ['--git-dir', gitDir, 'ls-tree', '-r', 'main'], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((l) => /^(\d+) (\w+) (\w+)\t(.*)$/.exec(l)!)
    .map((m) => ({ mode: m[1], type: m[2], path: m[4] ?? '' }));
  expect(tree.every((t) => t.mode === '100644' && t.type === 'blob')).toBe(true);
  expect(
    tree
      .filter((t) => t.path.startsWith('game/'))
      .map((t) => t.path.slice(5))
      .sort(),
  ).toEqual(EXAMPLE_GAME.map((f) => f.path).sort());
  expect(tree.filter((t) => !t.path.startsWith('game/')).map((t) => t.path)).toEqual(['README.md']);
  const log = execFileSync('git', ['--git-dir', gitDir, 'log', '--format=%B', 'main'], { encoding: 'utf8' });
  expect(log).toContain(`Bootstrap-Job: ${jobId}`);
  // the upload is marked as used by the project
  const used = await q<{ project_id: string }>('SELECT project_id FROM game_uploads WHERE project_id=$1', [
    row!.project_id,
  ]);
  expect(used).toHaveLength(1);

  if (hireLimit) {
    test.info().annotations.push({
      type: 'not checked',
      description:
        'the crew step was refused by this computer (write_limit_not_working, no private space in a test shift), so the first card of the project was not made here',
    });
    return;
  }
  expect(stuck).toBeUndefined();
  expect((await counts()).cards).toBeGreaterThanOrEqual(1);
  const [card] = await q<{ ref: string }>(
    'SELECT ref FROM cards WHERE project_id=$1 ORDER BY created_at LIMIT 1',
    [row!.project_id],
  );
  expect(card?.ref, 'the project has its first card').toBeTruthy();

  await page.reload();
  await expect(page.getByTestId('setup-ready')).toBeVisible({ timeout: 30_000 });
  await expectNoGitWords(page, 'ready page');
  await page.screenshot({ path: shotPath('game-upload-start-ready.png'), fullPage: true });
  await test.info().attach('game-upload-start-ready', {
    path: shotPath('game-upload-start-ready.png'),
    contentType: 'image/png',
  });
  await page.goto(`/cards/${card!.ref}`);
  await expect(page.getByRole('heading', { name: /./ }).first()).toBeVisible();
  await expect(page.locator('body')).toContainText('Put the game in an app shell');
});
