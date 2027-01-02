import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, E2E_DIR, paths, ROOT, runEmail } from '../support/env.ts';
import { addRepoRoot, killRunner, pairRunner, startRunner } from '../support/runner.ts';

// Bring in existing code (2.0 B6): from /new the user picks a repository instead of writing a sentence. The runner reads
// it on the user's computer (read-only) and the same plan screen opens with Built with and the tools filled in from what
// was found. Three sample clones on the computer (Next.js, Django, a made-up build), an unreachable address and an
// offline computer.
test.describe.configure({ mode: 'serial' });

const BRINGER = {
  email: runEmail('bringer'),
  name: 'E2E Bringer',
  password: 'bringer-password-12345',
};
const HOME = paths.runnerHome('bring-in');
const ROOTS = join(E2E_DIR, 'bring-in-repos');
const FALLBACK = 'the DevOps engineer';
/** The DevOps engineer of the computer under test (its own name), or the fallback words when it has none. */
let devops = FALLBACK;
const devopsStart = () => devops.charAt(0).toUpperCase() + devops.slice(1);
const NOT_RECOGNISED = () =>
  `${devopsStart()} did not recognise what this is built with. Nothing is guessed: choose it yourself, or start and let the team find out.`;
const COMPUTER = 'Bring Box';

let api: APIRequestContext;
let page: Page;
let orgId: string;
let wsId: string;

const H = () => ({ 'x-aom-org': orgId });

function makeRepo(name: string, files: Record<string, string>): string {
  const dir = join(ROOTS, name);
  rmSync(dir, { recursive: true, force: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@e2e.test', ...args], {
      cwd: dir,
      stdio: 'pipe',
    });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return dir;
}
const treeOf = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
};
const status = (dir: string) =>
  execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' });

const REPOS = {
  next: {
    name: 'shop-next',
    files: {
      'package.json': JSON.stringify(
        {
          name: 'shop-next',
          private: true,
          scripts: { dev: 'next dev' },
          dependencies: { next: '16.0.0', react: '19.0.0', 'react-dom': '19.0.0' },
        },
        null,
        2,
      ),
      'next.config.mjs': 'export default {};\n',
      'src/app/page.tsx': 'export default function Page() { return <h1>Shop</h1>; }\n',
    },
  },
  django: {
    name: 'notes-django',
    files: {
      'manage.py': '#!/usr/bin/env python\nimport os, sys\n',
      'requirements.txt': 'Django==5.2.1\ngunicorn==23.0.0\n',
      'notes/settings.py': 'INSTALLED_APPS = []\n',
    },
  },
  unknown: {
    name: 'mystery-build',
    files: {
      'Buildfile.zork': 'target all: zork compile src\n',
      'src/main.zork': 'print "hello"\n',
      'README.md': '# Mystery\n',
    },
  },
} as const;
const dirs: Record<keyof typeof REPOS, string> = { next: '', django: '', unknown: '' };
const trees: Record<string, string[]> = {};

const connected = (want: boolean) =>
  waitFor(
    want ? 'runner connected' : 'runner gone',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w.find((x) => x.id === wsId || !wsId)?.connected === want,
    30_000,
  );
const draftRows = async () =>
  Number(
    (
      await q<{ n: string }>(
        "SELECT count(*) n FROM project_plan_drafts WHERE org_id=$1 AND state <> 'started'",
        [orgId],
      )
    )[0]?.n,
  );
const discard = async () => {
  await page.getByTestId('plan-discard').first().click();
  await expect.poll(draftRows).toBe(0);
};
const openSection = async (id: string) => {
  await page.getByTestId(`plan-toggle-${id}`).click();
  await expect(page.getByTestId(`plan-toggle-${id}`)).toHaveAttribute('aria-expanded', 'true');
};
const closeSection = async (id: string) => {
  await page.getByTestId(`plan-toggle-${id}`).click();
  await expect(page.getByTestId(`plan-toggle-${id}`)).toHaveAttribute('aria-expanded', 'false');
};
const toPicker = async () => {
  await page.goto('/new');
  await expect(page.getByTestId('plan-describe')).toBeVisible();
  await page.getByTestId('plan-tile-existing-code').click();
  await expect(page.getByTestId('bring-picker')).toBeVisible();
};
const planCommands = async () =>
  Number(
    (
      await q<{ n: string }>(
        "SELECT count(*) n FROM runner_commands WHERE workstation_id=$1 AND type LIKE 'project.plan%'",
        [wsId],
      )
    )[0]?.n,
  );
const lastInspection = async () =>
  (
    await q<Record<string, any>>(
      'SELECT * FROM repo_inspections WHERE org_id=$1 ORDER BY created_at DESC LIMIT 1',
      [orgId],
    )
  )[0];

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, BRINGER);
  api = await apiAs(BRINGER.email, BRINGER.password);
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
  orgId = (await (await api.get('/api/org')).json()).id as string;
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, COMPUTER, HOME);
  startRunner({}, HOME);
  await connected(true);
  wsId = ((await (await api.get('/api/workstations')).json()).workstations as any[])[0].id;
  const agents = ((await (await api.get('/api/agents')).json()).agents ?? []) as {
    isDevops?: boolean;
    status?: string;
    workstationId?: string;
    name?: string;
  }[];
  devops =
    agents.find((a) => a.isDevops && a.status === 'active' && a.workstationId === wsId)?.name?.trim() ||
    FALLBACK;
});
test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

test('empty state: "I already have code" sits beside the sentence and opens the picker; nothing to list yet', async () => {
  await page.goto('/new');
  await expect(page.getByRole('heading', { name: 'What do you want to build?' })).toBeVisible();
  const tile = page.getByTestId('plan-tile-existing-code');
  await expect(tile).toHaveText('I already have code');
  await tile.click();
  await expect(page.getByTestId('bring-picker')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Which repository?' })).toBeVisible();
  await expect(page.getByText(`${devopsStart()} reads it on ${COMPUTER}.`, { exact: false })).toBeVisible();
  await expect(page.getByTestId('bring-empty')).toHaveText(
    'No repositories to show yet. Paste the address of one, or connect your code first.',
  );
  await expect(page.getByTestId('bring-read')).toBeDisabled();
  // Back returns to the sentence screen
  await page.getByTestId('bring-back').click();
  await expect(page.getByTestId('plan-describe')).toBeVisible();
  expect(await draftRows()).toBe(0);
});

test('the computer lists its clones: three sample repositories', async () => {
  dirs.next = makeRepo(REPOS.next.name, REPOS.next.files);
  dirs.django = makeRepo(REPOS.django.name, REPOS.django.files);
  dirs.unknown = makeRepo(REPOS.unknown.name, REPOS.unknown.files);
  for (const k of Object.keys(dirs)) trees[k] = treeOf(dirs[k as keyof typeof dirs]);
  killRunner('SIGTERM', HOME);
  await connected(false);
  addRepoRoot(ROOTS, HOME);
  startRunner({}, HOME);
  await connected(true);
  await expect
    .poll(
      async () =>
        ((await (await api.get('/api/workstation-repos', { headers: H() })).json()) as any[])
          .map((r) => r.name)
          .sort(),
      { timeout: 30_000 },
    )
    .toEqual(['mystery-build', 'notes-django', 'shop-next']);
  await toPicker();
  await expect(page.getByTestId('bring-local')).toContainText(`On ${COMPUTER}`);
  for (const r of ['shop-next', 'notes-django', 'mystery-build'])
    await expect(page.getByTestId(`bring-local-${r}`)).toBeVisible();
});

test('a Next.js clone gives the plan screen with Built with Next.js / Node.js and its tools marked', async () => {
  await toPicker();
  await page.getByTestId('bring-local-shop-next').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-heading')).toContainText('shop-next');
  // the same six sections as a plan from one sentence
  for (const id of ['built', 'code', 'team', 'tools', 'runs', 'cards'])
    await expect(page.getByTestId(`plan-section-${id}`)).toBeVisible();
  await expect(page.getByTestId('plan-start')).toBeVisible();
  await expect(page.getByTestId('plan-summary-built')).toContainText('Next.js');
  await openSection('built');
  await expect(page.getByTestId('plan-found')).toHaveText('Found in your repository: Node.js');
  await expect(page.getByTestId('plan-built-nextjs')).toBeChecked();
  await closeSection('built');

  const insp = await lastInspection();
  expect(insp?.state).toBe('done');
  expect(insp?.source_kind).toBe('local');
  expect(insp?.result.recognised).toBe(true);
  expect(insp?.result.starter?.id).toBe('nextjs');
  expect(((insp?.result.stacks ?? []) as any[]).map((s) => s.id)).toContain('node');
  const tools = insp?.result.tools as Array<{ id: string; state: string }>;
  expect(tools.map((t) => t.id)).toContain('node');

  await openSection('tools');
  for (const t of tools)
    await expect(page.getByTestId(`plan-tool-state-${t.id}`)).toHaveText(
      t.state === 'present' ? 'Installed' : 'Not installed',
    );
  await closeSection('tools');
  const [row] = await q<{ plan: any; source: any }>(
    "SELECT plan, source FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
    [orgId],
  );
  expect(row?.source).toEqual({ kind: 'repository', inspectionId: insp?.id });
  expect(row?.plan.builtWith.chosen).toBe('nextjs');
  expect(row?.plan.inspection.stacks).toEqual([{ id: 'node', name: 'Node.js' }]);
  // no sentence was typed, and Ada (the model) was never asked
  expect(await planCommands()).toBe(0);
  await discard();
});

test('a Django clone gives Built with Django / Python and its tools marked', async () => {
  await toPicker();
  await page.getByTestId('bring-local-notes-django').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-summary-built')).toContainText('Django');
  await openSection('built');
  await expect(page.getByTestId('plan-found')).toHaveText('Found in your repository: Python');
  await expect(page.getByTestId('plan-built-django')).toBeChecked();
  await closeSection('built');
  const insp = await lastInspection();
  expect(insp?.result.starter?.id).toBe('django');
  const tools = insp?.result.tools as Array<{ id: string; state: string }>;
  expect(tools.map((t) => t.id)).toEqual(expect.arrayContaining(['python', 'python-venv']));
  await openSection('tools');
  for (const t of tools)
    await expect(page.getByTestId(`plan-tool-state-${t.id}`)).toHaveText(
      t.state === 'present' ? 'Installed' : 'Not installed',
    );
  await closeSection('tools');
  expect(await planCommands()).toBe(0);
  await discard();
});

test('an unknown stack says plainly it was not recognised; Built with is empty; choosing Django saves and the project starts', async () => {
  await toPicker();
  await page.getByTestId('bring-local-mystery-build').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-summary-built')).toHaveText(NOT_RECOGNISED());
  await openSection('built');
  await expect(page.getByTestId('plan-not-recognised')).toHaveText(NOT_RECOGNISED());
  await expect(page.getByTestId('plan-found')).toHaveCount(0);
  // nothing guessed: no pick and no alternatives to choose from
  await expect(page.locator('input[name="plan-built-with"]')).toHaveCount(0);
  const insp = await lastInspection();
  expect(insp?.result.recognised).toBe(false);
  expect(insp?.result.starter).toBeNull();
  expect(((insp?.result.stacks ?? []) as any[]).filter((s) => s.role === 'runtime')).toEqual([]);
  const [row] = await q<{ plan: any }>(
    "SELECT plan FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
    [orgId],
  );
  expect(row?.plan.builtWith).toEqual({ pick: null, alternatives: [], chosen: '' });

  // "choose it yourself": Django under "I know what I want" is saved and the section closes
  await page.getByText('I know what I want').click();
  const puts: number[] = [];
  page.on('response', (r) => {
    if (r.url().endsWith('/api/project-plan') && r.request().method() === 'PUT') puts.push(r.status());
  });
  await page.getByTestId('plan-built-any').selectOption('django');
  await closeSection('built');
  await expect(page.getByTestId('plan-section-error')).toHaveCount(0);
  await expect.poll(() => puts.length).toBeGreaterThanOrEqual(1);
  expect(puts.every((s) => s === 200)).toBe(true);
  await expect
    .poll(
      async () =>
        (
          await q<{ c: string }>(
            "SELECT plan->'builtWith'->>'chosen' AS c FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
            [orgId],
          )
        )[0]?.c,
    )
    .toBe('django');
  await expect(page.getByTestId('plan-summary-built')).toContainText('Django');
  const [saved] = await q<{ plan: any }>(
    "SELECT plan FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
    [orgId],
  );
  expect(((saved?.plan.tools ?? []) as any[]).map((t) => t.id)).toEqual(
    expect.arrayContaining(['python', 'python-uv']),
  );
  await openSection('code');
  await page.getByTestId('plan-key').fill('MYST');
  await closeSection('code');
  await page.getByTestId('plan-start').click();
  await expect(page).toHaveURL(/\/new\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  expect(
    Number(
      (await q<{ n: string }>("SELECT count(*) n FROM projects WHERE org_id=$1 AND key='MYST'", [orgId]))[0]
        ?.n,
    ),
  ).toBe(1);
});

test('reading changed nothing in the repositories and installed nothing', async () => {
  for (const k of Object.keys(dirs) as (keyof typeof dirs)[]) {
    expect(status(dirs[k]), k).toBe('');
    expect(treeOf(dirs[k]), k).toEqual(trees[k]);
  }
  // no temporary clone is left in the runner's own folder
  const tmp = join(HOME, 'inspect');
  expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([]);
});

test('a projection rebuild keeps the inspections and an open plan from a repository', async () => {
  await toPicker();
  await page.getByTestId('bring-local-notes-django').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-summary-built')).toContainText('Django');
  const inspections = () =>
    q<Record<string, any>>('SELECT * FROM repo_inspections WHERE org_id=$1 ORDER BY id', [orgId]);
  const openDraft = async () =>
    (
      await q<{ plan: any; source: any; state: string }>(
        "SELECT plan, source, state FROM project_plan_drafts WHERE org_id=$1 AND state <> 'started'",
        [orgId],
      )
    )[0];
  await expect.poll(async () => (await openDraft())?.state).toBe('ready');
  const before = await inspections();
  const draftBefore = await openDraft();
  expect(before.length).toBeGreaterThanOrEqual(4);
  expect(draftBefore?.source?.kind).toBe('repository');

  const out = execFileSync('pnpm', ['--filter', '@aom/server', 'run', 'projections:rebuild'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL },
    encoding: 'utf8',
    stdio: 'pipe',
  });
  expect(out).toMatch(/replayed \d+ events/);

  expect(await inspections()).toEqual(before);
  const draftAfter = await openDraft();
  expect(draftAfter?.source).toEqual(draftBefore?.source);
  expect(draftAfter?.plan).toEqual(draftBefore?.plan);
  await page.reload();
  await expect(page.getByTestId('plan-view')).toBeVisible();
  await expect(page.getByTestId('plan-heading')).toContainText('notes-django');
  await expect(page.getByTestId('plan-summary-built')).toContainText('Django');
  await discard();
});

test('an unreachable address shows the failed state; Try again reads again; Back returns to the picker', async () => {
  await toPicker();
  await page.getByTestId('bring-address').fill('https://127.0.0.1:9/nobody/gone-repo.git');
  await page.getByTestId('bring-read').click();
  const failed = page.getByTestId('bring-failed');
  await expect(failed).toBeVisible({ timeout: 90_000 });
  await expect(failed.getByRole('heading')).toHaveText(`${devopsStart()} could not read gone-repo`);
  const failure = await failed.getAttribute('data-failure');
  expect(['not_found', 'clone_failed', 'no_access']).toContain(failure);
  const first = await lastInspection();
  expect(first?.state).toBe('failed');
  expect(first?.source_kind).toBe('git');
  await page.getByTestId('bring-retry').click();
  await expect.poll(async () => (await lastInspection())?.id, { timeout: 30_000 }).not.toBe(first?.id);
  await expect(page.getByTestId('bring-failed')).toBeVisible({ timeout: 90_000 });
  await page.getByTestId('bring-failed-back').click();
  await expect(page.getByTestId('bring-picker')).toBeVisible();
  expect(await draftRows()).toBe(0);
  // no temporary clone is left behind
  const tmp = join(HOME, 'inspect');
  expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([]);
});

test('computer offline shows the failed state at once; Try again opens the plan once it is back', async () => {
  killRunner('SIGTERM', HOME);
  await connected(false);
  await toPicker();
  await page.getByTestId('bring-local-shop-next').click();
  const failed = page.getByTestId('bring-failed');
  await expect(failed).toBeVisible({ timeout: 30_000 });
  await expect(failed).toHaveAttribute('data-failure', 'offline');
  await expect(
    page.getByText(
      `${COMPUTER} is offline. ${devopsStart()} reads the repository there, so it has to be on.`,
    ),
  ).toBeVisible();
  await expect(page.getByTestId('bring-failed-back')).toBeVisible();
  startRunner({}, HOME);
  await connected(true);
  await page.getByTestId('bring-retry').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-summary-built')).toContainText('Next.js');
  await discard();
});

test('waiting state: while the computer reads, "The DevOps engineer is reading" shows its steps; the plan opens when it answers', async () => {
  await toPicker();
  // hold the computer for a moment (paused, still connected) so the request stays pending
  killRunner('SIGSTOP', HOME);
  try {
    await page.getByTestId('bring-local-notes-django').click();
    const waiting = page.getByTestId('bring-waiting');
    await expect(waiting).toBeVisible({ timeout: 15_000 });
    await expect(waiting.getByRole('heading')).toHaveText(`${devopsStart()} is reading notes-django`);
    await expect(waiting.getByText('Work out what it is built with')).toBeVisible();
    await expect(waiting.getByText(`Check which tools are on ${COMPUTER}`)).toBeVisible();
    expect((await lastInspection())?.state).toBe('pending');
  } finally {
    killRunner('SIGCONT', HOME);
  }
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-summary-built')).toContainText('Django');
  await discard();
});

test('a refused plan open (a plan is already open) is shown once with Try again and Back, never re-sent', async () => {
  // a done inspection to open a plan from, made through the API with the key the computer reported
  const listed = (await (await api.get('/api/workstation-repos', { headers: H() })).json()) as any[];
  const localKey = listed.find((r) => r.name === 'notes-django')?.localKey as string;
  expect(localKey).toBeTruthy();
  const made = await api.post('/api/repo-inspections', {
    headers: H(),
    data: { workstationId: wsId, source: { kind: 'local', localKey } },
  });
  expect(made.status(), await made.text()).toBe(201);
  const id = (await made.json()).id as string;
  await expect
    .poll(async () => (await (await api.get(`/api/repo-inspections/${id}`, { headers: H() })).json()).state, {
      timeout: 60_000,
    })
    .toBe('done');

  await toPicker();
  // meanwhile a plan is opened elsewhere (another tab): this page still thinks there is none
  const other = await api.post('/api/project-plan', {
    headers: H(),
    data: { source: { kind: 'repository', inspectionId: id } },
  });
  expect(other.status(), await other.text()).toBe(201);

  const opens: number[] = [];
  page.on('response', (r) => {
    if (r.url().endsWith('/api/project-plan') && r.request().method() === 'POST') opens.push(r.status());
  });
  await page.getByTestId('bring-local-shop-next').click();
  await expect(page.getByTestId('bring-open-failed')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('bring-open-failed').getByRole('alert').first()).toBeVisible();
  // nothing is re-sent on its own
  await page.waitForTimeout(5_000);
  expect(opens).toEqual([409]);
  await expect(page.getByTestId('bring-open-back')).toBeVisible();
  await page.getByTestId('bring-open-back').click();
  await expect(page.getByTestId('bring-picker')).toBeVisible();
  expect(opens).toHaveLength(1);
  // the other plan is untouched
  expect(await draftRows()).toBe(1);
  await page.goto('/new');
  await expect(page.getByTestId('plan-view')).toBeVisible();
  await discard();
});

test('no sign-in reaches the server: an address with a password and an extra token field are refused; nothing stored', async () => {
  const before = Number(
    (await q<{ n: string }>('SELECT count(*) n FROM repo_inspections WHERE org_id=$1', [orgId]))[0]?.n,
  );
  const withPassword = await api.post('/api/repo-inspections', {
    headers: H(),
    data: {
      workstationId: wsId,
      source: { kind: 'git', url: 'https://someone:hunter2secret@example.com/team/app.git' },
    },
  });
  expect(withPassword.status()).toBe(400);
  const withToken = await api.post('/api/repo-inspections', {
    headers: H(),
    data: {
      workstationId: wsId,
      source: { kind: 'git', url: 'https://example.com/team/app.git' },
      token: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    },
  });
  expect(withToken.status()).toBe(400);
  const tokenInSource = await api.post('/api/repo-inspections', {
    headers: H(),
    data: {
      workstationId: wsId,
      source: { kind: 'git', url: 'https://example.com/team/app.git', token: 'ghp_abcdefghijklmnopqrstu' },
    },
  });
  expect(tokenInSource.status()).toBe(400);
  const after = Number(
    (await q<{ n: string }>('SELECT count(*) n FROM repo_inspections WHERE org_id=$1', [orgId]))[0]?.n,
  );
  expect(after).toBe(before);

  // stored records: no sign-in, token or key; the address as typed is gone from the command queue once answered
  const stored = JSON.stringify(await q('SELECT * FROM repo_inspections WHERE org_id=$1', [orgId]));
  expect(stored).not.toMatch(/password|hunter2|token|ghp_|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY/i);
  const cmds = await q<{ payload: unknown; status: string }>(
    "SELECT payload, status FROM runner_commands WHERE workstation_id=$1 AND type='repo.inspect'",
    [wsId],
  );
  expect(cmds.length).toBeGreaterThan(0);
  for (const c of cmds) expect(c.payload).toEqual({});
  const drafts = JSON.stringify(await q('SELECT * FROM project_plan_drafts WHERE org_id=$1', [orgId]));
  expect(drafts).not.toMatch(/password|hunter2|token|ghp_|api[_-]?key/i);
  // Ada (the model) was never asked for any of it
  expect(await planCommands()).toBe(0);
});

test("docs: the help article and the what's-new entry describe bringing in existing code", async () => {
  await page.goto('/help/bring-in-existing-code');
  await expect(page.getByRole('heading', { name: 'Bring in existing code' }).first()).toBeVisible();
  await expect(page.getByText('I already have code').first()).toBeVisible();
  await expect(
    // help articles always say "the DevOps engineer", whatever the computer's engineer is called
    page.getByText('the DevOps engineer did not recognise what this is built with', { exact: false }).first(),
  ).toBeVisible();
  await expect(page.getByText('Try again').first()).toBeVisible();
  // the article names only the two ways the picker offers: a clone on the computer or a pasted address
  await expect(
    page.getByText('You can pick a repository in two ways: a clone that is already on your computer', {
      exact: false,
    }),
  ).toBeVisible();
  await expect(page.getByText('one of your repositories on GitHub', { exact: false })).toHaveCount(0);
  await page.goto('/help');
  await page.getByTestId('help-open-whats-new').click();
  const list = page.getByTestId('whats-new-list');
  await expect(list).toContainText('Bring in existing code');
  await expect(list).toContainText('A stack it does not know is said to be unknown; nothing is guessed.');
});

test('Edit on a plan from a repository redrafts and keeps the repository as the source', async () => {
  await toPicker();
  await page.getByTestId('bring-local-shop-next').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-redraft')).toBeVisible();
  await expect(page.getByTestId('plan-view')).toContainText('Read from shop-next');
  const before = await planCommands();
  await page.getByTestId('plan-redraft').click();
  await page.getByTestId('plan-tile-existing-code').click();
  await page.getByTestId('bring-local-shop-next').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  const [row] = await q<{ source: any }>(
    "SELECT source FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
    [orgId],
  );
  expect(row?.source.kind).toBe('repository');
  expect(await planCommands()).toBe(before);
  await discard();
});
