import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, E2E_DIR, RECIPER } from '../support/env.ts';
import { addRepoRoot, killRunner, pairRunner, startScriptedCiRunner } from '../support/runner.ts';

// A deploy recipe written by hand (delivery/recipe.yaml + deploy-uat.sh, no setup.json): the Environments page shows a card per
// environment with the script text, the version hash, Dry run, Approve this version and Deploy. Real server, real runner,
// real local git origin; the script only writes a ledger file.

test.describe.configure({ mode: 'serial' });

const DIR = join(E2E_DIR, 'recipe-script');
const ROOT = join(DIR, 'repos');
const ORIGIN = join(DIR, 'origin', 'app.git');
const WORK = join(DIR, 'work', 'app');
const LEDGER = join(DIR, 'ledger.log');
const HOME = join(E2E_DIR, 'runner-recipe-script');
const KEY = 'RCS';

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=Shop', '-c', 'user.email=shop@e2e.test', ...a], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

const SCRIPT = `#!/bin/sh
set -e
echo "deploy-uat.sh dryrun=\${AOM_DEPLOY_DRY_RUN:-0} env=$AOM_DEPLOY_ENV"
if [ "\${AOM_DEPLOY_DRY_RUN:-0}" = "1" ]; then
  echo "dry run: nothing changed"
  exit 0
fi
echo "$AOM_DEPLOY_ENV $AOM_DEPLOY_COMMIT" >> "${LEDGER}"
`;
const LONG_LINE = `# ${'a-very-long-comment-line-that-must-scroll-inside-the-viewer-'.repeat(8)}\n`;
const recipe = (envs: string[]) =>
  `version: 1\nenvironments:\n${envs
    .map(
      (e) => `  - name: ${e}
    target: rcs-local
    repo: app
    script: scripts/deploy-uat.sh
    trigger: on_request
    timeoutSec: 120
    releasedBy: auto
    gate: none
`,
    )
    .join('')}`;

let api: APIRequestContext;
let page: Page;
let projectId = '';
let delivery = '';
let hash1 = '';

/**
 * Waits until the card shows the script text. When the files read did not come (the server's clock may be pinned ahead of the
 * database clock, which empties a read at once), the person presses Load again, as the card says.
 */
async function scriptShown(p: Page, text: string): Promise<void> {
  const script = p.getByTestId('recipe-script-text-uat');
  for (let i = 0; i < 6; i++) {
    try {
      await expect(script).toContainText(text, { timeout: 15_000 });
      return;
    } catch {
      const again = p.getByTestId('recipe-files-error-uat').getByRole('button', { name: 'Load again' });
      if (await again.isVisible()) await again.click();
    }
  }
  await expect(script).toContainText(text, { timeout: 15_000 });
}

const observed = async (not?: string) =>
  (
    await waitFor(
      'the recipe is observed',
      () =>
        q<{ present: boolean; observed_hash: string | null }>(
          'SELECT present, observed_hash FROM delivery_recipes WHERE project_id=$1',
          [projectId],
        ),
      (r) => !!r[0]?.present && !!r[0]?.observed_hash && r[0].observed_hash !== not,
      60_000,
    )
  )[0]?.observed_hash as string;

test.beforeAll(async ({ browser }) => {
  rmSync(DIR, { recursive: true, force: true });
  for (const d of [ROOT, join(DIR, 'origin'), join(DIR, 'work')]) mkdirSync(d, { recursive: true });
  git(DIR, 'init', '--bare', '-b', 'main', ORIGIN);
  git(join(DIR, 'work'), 'clone', ORIGIN, WORK);
  git(WORK, 'checkout', '-b', 'main');
  writeFileSync(join(WORK, 'app.txt'), 'v1\n');
  git(WORK, 'add', '-A');
  git(WORK, 'commit', '-m', 'v1');
  git(WORK, 'push', '-u', 'origin', 'main');
  git(DIR, 'clone', ORIGIN, join(ROOT, 'app'));

  await inviteAndAccept(await apiAs(ADMIN.email, ADMIN.password), RECIPER);
  api = await apiAs(RECIPER.email, RECIPER.password);
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Recipe Box', HOME);
  addRepoRoot(ROOT, HOME);
  mkdirSync(join(DIR, 'script'), { recursive: true });
  // the product's runner host with deploys approved (a tester shift cannot write the local approval of a plain test runner)
  startScriptedCiRunner({ AOM_MOCK_STEP_MS: '100', AOM_E2E_CI_SCRIPT: join(DIR, 'script') }, HOME);
  await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    60_000,
  );
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

test('setup: a project whose vault delivery/ holds recipe.yaml and deploy-uat.sh, no setup.json', async () => {
  const proj = await api.post('/api/projects', { data: { key: KEY, name: 'Recipe script' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id as string;
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'app', remoteUrl: ORIGIN, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  const vault = await waitFor(
    'the project vault on the workstation',
    () =>
      q<{ local_path: string }>(
        `SELECT wv.local_path FROM workstation_vaults wv JOIN vaults v ON v.id = wv.vault_id WHERE v.project_id=$1`,
        [projectId],
      ),
    (r) => r.length === 1,
    60_000,
  );
  delivery = join(vault[0]?.local_path as string, 'projects', KEY.toLowerCase(), 'delivery');
  mkdirSync(join(delivery, 'scripts'), { recursive: true });
  writeFileSync(join(delivery, 'recipe.yaml'), recipe(['uat', 'preview']));
  writeFileSync(join(delivery, 'scripts', 'deploy-uat.sh'), SCRIPT + LONG_LINE);
  chmodSync(join(delivery, 'scripts', 'deploy-uat.sh'), 0o755);
  const target = await api.post(`/api/projects/${projectId}/deploy-targets`, {
    data: { name: 'rcs-local', kind: 'local_docker', appUrl: 'http://127.0.0.1:9' },
  });
  expect(target.status(), await target.text()).toBe(201);
  const inspect = await api.post(`/api/projects/${projectId}/delivery/inspect`);
  expect(inspect.status(), await inspect.text()).toBe(202);
  hash1 = await observed();
  const rows = await q<{ setup: unknown }>('SELECT setup FROM delivery_recipes WHERE project_id=$1', [
    projectId,
  ]);
  expect(rows[0]?.setup ?? null).toBeNull();
});

test('Owner: one card per environment, the script text and the version hash; Deploy is off until approved', async () => {
  await page.goto(`/p/${KEY}/environments`);
  for (const n of ['uat', 'preview']) await expect(page.getByTestId(`recipe-env-card-${n}`)).toBeVisible();
  const uat = page.getByTestId('recipe-env-card-uat');
  await scriptShown(page, 'AOM_DEPLOY_DRY_RUN');
  await expect(uat.getByTestId('recipe-hash-uat')).toContainText(hash1);
  await expect(uat.getByTestId('recipe-approval-uat')).toContainText(/not approved/i);
  await expect(uat.getByTestId('recipe-approve-uat')).toBeEnabled();
  await expect(uat.getByTestId('recipe-deploy-uat')).toBeDisabled();
});

test('Dry run runs the script with AOM_DEPLOY_DRY_RUN=1, shows the log, and records no deployment', async () => {
  const uat = page.getByTestId('recipe-env-card-uat');
  await uat.getByTestId('recipe-dry-run-uat').click();
  const log = uat.getByTestId('recipe-dry-run-log-uat');
  await expect(log).toContainText('dryrun=1', { timeout: 60_000 });
  await expect(uat.getByTestId('recipe-dry-run-result-uat')).toContainText(/succeeded/i);
  expect(existsSync(LEDGER)).toBe(false);
});

test('Approve this version binds to the displayed hash, with no dry run needed and no reload', async () => {
  const uat = page.getByTestId('recipe-env-card-uat');
  await uat.getByTestId('recipe-approve-uat').click();
  await page.getByTestId('recipe-approve-confirm-uat').click();
  await expect(uat.getByTestId('recipe-approval-uat')).toContainText(/approved/i, { timeout: 30_000 });
  await expect(uat.getByTestId('recipe-approval-uat')).not.toContainText(/not approved/i);
  const rows = await q<{ status: string; approved_hash: string | null }>(
    'SELECT status, approved_hash FROM delivery_recipes WHERE project_id=$1',
    [projectId],
  );
  expect(rows[0]?.status).toBe('approved');
  expect(rows[0]?.approved_hash).toBe(hash1);
  const mode = await api.put(`/api/projects/${projectId}/delivery/mode`, { data: { mode: 'recipe' } });
  expect(mode.status(), await mode.text()).toBe(200);
});

test('Deploy starts a real run of the approved version', async () => {
  const uat = page.getByTestId('recipe-env-card-uat');
  await expect(uat.getByTestId('recipe-deploy-uat')).toBeEnabled();
  await uat.getByTestId('recipe-deploy-uat').click();
  await waitFor(
    'the ledger is written by a real deploy',
    async () => (existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8') : ''),
    (s) => s.startsWith('uat '),
    90_000,
  );
  const runs = await q<{ status: string }>(
    'SELECT status FROM deploy_runs WHERE project_id=$1 ORDER BY created_at',
    [projectId],
  );
  expect(runs.some((r) => r.status === 'succeeded' || r.status === 'running' || r.status === 'queued')).toBe(
    true,
  );
});

test('a recipe changed in the vault after the page loaded is refused with a reason and the card shows the new version', async () => {
  await page.goto(`/p/${KEY}/environments`);
  const uat = page.getByTestId('recipe-env-card-uat');
  await scriptShown(page, 'AOM_DEPLOY_DRY_RUN');
  writeFileSync(join(delivery, 'scripts', 'deploy-uat.sh'), `${SCRIPT}${LONG_LINE}# changed\n`);
  const insp = await api.post(`/api/projects/${projectId}/delivery/inspect`);
  expect(insp.status()).toBe(202);
  const hash2 = await observed(hash1);
  expect(hash2).not.toBe(hash1);
  // the page still shows hash1; whichever way the page learns of it, Approve never approves another hash than shown
  const stale = await api.post(`/api/projects/${projectId}/delivery/approve`, { data: { hash: hash1 } });
  expect(stale.status()).toBe(409);
  await page.goto(`/p/${KEY}/environments`);
  await expect(page.getByTestId('recipe-hash-uat')).toContainText(hash2, { timeout: 60_000 });
  await scriptShown(page, '# changed');
  await expect(page.getByTestId('recipe-approval-uat')).toContainText(/differs|not approved|changed/i);
});

test('at 375px: cards, long script lines and the actions work with no sideways page scroll', async ({
  browser,
}) => {
  const ctx = await browser.newContext({
    storageState: await api.storageState(),
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
  });
  const p = await ctx.newPage();
  await p.goto(`/p/${KEY}/environments`);
  const uat = p.getByTestId('recipe-env-card-uat');
  await scriptShown(p, 'very-long-comment');
  for (const id of ['recipe-dry-run-uat', 'recipe-approve-uat']) {
    await uat.getByTestId(id).scrollIntoViewIfNeeded();
    const box = await uat.getByTestId(id).boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 375, id).toBe(true);
    expect(box && box.height >= 40, id).toBe(true);
  }
  expect(
    await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
  ).toBe(true);
  await ctx.close();
});
