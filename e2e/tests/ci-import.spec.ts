import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, type Browser, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, CIIMPORTER, E2E_DIR } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// Import CI checks from a repository's GitHub Actions workflows: the workstation reads .github/workflows at the head of the
// working branch (read-only), the server proposes jobs and steps and lists everything it cannot map, nothing is stored until
// the Owner saves, and a saved import waits for the Owner's approval. One user, one mock runner, two local origins: `shop`
// (two workflow files) and `plain` (no .github folder). No GitHub is contacted.
//
// The API part runs against the real server, runner and git, and needs no browser. The review screen part needs one.

const DIR = join(E2E_DIR, 'ci-import');
const ROOT = join(DIR, 'repos');
const ORIGINS = join(DIR, 'origin');
const shopOrigin = join(ORIGINS, 'shop.git');
const plainOrigin = join(ORIGINS, 'plain.git');
const shopClone = join(ROOT, 'shop');
const plainClone = join(ROOT, 'plain');
const HOME = join(E2E_DIR, 'runner-ci-import');
/** Never sent to the browser: the proposal carries jobs, steps and items, not the text of the workflow files. */
const RAW_MARKER = 'raw-text-marker-5c1e';

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=Shop', '-c', 'user.email=shop@e2e.test', ...a], {
    cwd,
    encoding: 'utf8',
  }).trim();

const CI_YML = `# ${RAW_MARKER}
name: CI
on:
  push:
    branches: [main]
  pull_request:
env:
  LD_LIBRARY_PATH: /opt/preload
jobs:
  lint:
    name: Lint
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - name: Install
        run: pnpm install --frozen-lockfile
      - name: Lint
        run: pnpm lint
  typecheck:
    name: Typecheck
    runs-on: ubuntu-latest
    needs: lint
    defaults:
      run:
        working-directory: app
    env:
      LD_PRELOAD: ./x.so
      NODE_ENV: test
    steps:
      - uses: actions/checkout@v4
      - name: Typecheck
        run: pnpm typecheck
      - name: Generated types
        working-directory: app/types
        env:
          GEN_MODE: strict
        run: pnpm gen --check
      - name: Shell profile
        env:
          BASH_ENV: ./profile.sh
        run: echo profile
  test:
    name: Tests
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: [20, 22]
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_USER: shop
          POSTGRES_PASSWORD: shop
          POSTGRES_DB: shop_test
        ports: ['5432:5432']
      mailpit:
        image: axllent/mailpit
    env:
      TEST_DB_URL: postgres://shop:shop@localhost:5432/shop_test
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
      - name: Unit tests on node \${{ matrix.node }}
        run: pnpm test
      - name: Publish coverage
        if: github.ref == 'refs/heads/main'
        run: pnpm coverage
      - name: Upload
        run: |
          curl -H "Authorization: \${{ secrets.COVERAGE_TOKEN }}" https://coverage.invalid
      - name: Region
        run: echo \${{ vars.REGION }}
`;

const IMAGE_YML = `name: Image
on:
  push:
    tags: ['v*']
jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/build-push-action@v6
        with:
          push: false
      - name: Smoke
        run: docker run --rm shop:latest node -v
`;

interface Item {
  decision: 'skipped' | 'needs_decision';
  kind: string;
  file: string;
  job: string | null;
  step: string | null;
  stepIndex: number | null;
  detail: string;
  countsStep: boolean;
}
interface Proposal {
  status: 'proposal' | 'no_workflows' | 'unreadable';
  message: string | null;
  branch: string;
  repoName: string;
  commit: { sha: string; shortSha: string };
  definition: { version: 1; repo: string; jobs: any[] } | null;
  items: Item[];
  files: Array<{ path: string; error?: string }>;
  skippedFiles: unknown[];
  totals: { workflowSteps: number; importedSteps: number; listedSteps: number };
  existing: { sha256: string; status: string } | null;
  changes: string[];
}

let api: APIRequestContext;
let workstationId: string;

async function newProject(key: string, branch: string): Promise<{ id: string; shop: string; plain: string }> {
  const proj = await api.post('/api/projects', { data: { key, name: `CI import ${key}` } });
  expect(proj.status(), await proj.text()).toBe(201);
  const id = (await proj.json()).project.id as string;
  const ids: Record<string, string> = {};
  for (const [name, remoteUrl] of [
    ['shop', shopOrigin],
    ['plain', plainOrigin],
  ] as const) {
    const add = await api.post(`/api/projects/${id}/repos`, {
      data: { name, remoteUrl, workingBranch: branch },
    });
    expect(add.status(), await add.text()).toBe(201);
    ids[name] = ((await add.json()).repos as Array<{ id: string; name: string }>).find((r) => r.name === name)
      ?.id as string;
  }
  // the project's vault (a local folder on this workstation) and the two clones on the workstation
  await waitFor(
    `project ${key} has its vault`,
    () => q('SELECT id FROM vaults WHERE project_id=$1', [id]),
    (r) => r.length === 1,
    30_000,
  );
  await waitFor(
    `the workstation holds both repositories of ${key}`,
    () =>
      q('SELECT project_repo_id FROM workstation_repos WHERE project_repo_id = ANY($1::uuid[])', [
        Object.values(ids),
      ]),
    (r) => r.length === 2,
    30_000,
  );
  return { id, shop: ids.shop as string, plain: ids.plain as string };
}

const importCi = async (projectId: string, repoId: string) => {
  const res = await api.post(`/api/projects/${projectId}/ci-checks/${repoId}/import`, {
    data: { source: 'github-actions' },
  });
  return { status: res.status(), text: await res.text() };
};
const ciRepo = async (projectId: string, name: string) =>
  ((await (await api.get(`/api/projects/${projectId}/ci-checks`)).json()).repos as any[]).find(
    (r) => r.repoName === name,
  );
const ciCommands = () =>
  q<{ type: string }>(`SELECT type FROM runner_commands WHERE workstation_id=$1 AND type LIKE 'ci.%'`, [
    workstationId,
  ]);
const ciRows = (projectId: string) =>
  q<{ path: string; status: string; approved_sha256: string | null }>(
    'SELECT path, status, approved_sha256 FROM ci_definitions WHERE project_id=$1',
    [projectId],
  );

/** Origins, clones, user, workstation: once per run (a failed test restarts the worker, and this hook runs again). */
test.beforeAll(async () => {
  const known = await q('SELECT id FROM users WHERE email=$1', [CIIMPORTER.email]);
  if (known.length) {
    api = await apiAs(CIIMPORTER.email, CIIMPORTER.password);
    workstationId = (await (await api.get('/api/workstations')).json()).workstations[0].id;
    return;
  }
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(ORIGINS, { recursive: true });
  mkdirSync(ROOT, { recursive: true });
  for (const [origin, clone] of [
    [shopOrigin, shopClone],
    [plainOrigin, plainClone],
  ]) {
    git(DIR, 'init', '--bare', '-b', 'main', origin as string);
    git(DIR, 'clone', origin as string, clone as string);
    git(clone as string, 'checkout', '-b', 'main');
    writeFileSync(join(clone as string, 'README.md'), '# repo\n');
  }
  mkdirSync(join(shopClone, '.github/workflows'), { recursive: true });
  writeFileSync(join(shopClone, '.github/workflows/ci.yml'), CI_YML);
  writeFileSync(join(shopClone, '.github/workflows/image.yml'), IMAGE_YML);
  for (const clone of [shopClone, plainClone]) {
    git(clone, 'add', '-A');
    git(clone, 'commit', '-m', 'Initial commit');
    git(clone, 'push', '-u', 'origin', 'main');
    // the review screen project reads `ui`, which the API part never moves
    git(clone, 'push', 'origin', 'main:ui');
  }
  // the working tree of the clone differs from origin: the import reads origin/<branch>, never the checkout
  writeFileSync(join(shopClone, '.github/workflows/local-only.yml'), IMAGE_YML.replace('image:', 'local:'));

  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, CIIMPORTER);
  api = await apiAs(CIIMPORTER.email, CIIMPORTER.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'CI Box', HOME);
  addRepoRoot(ROOT, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '100' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  // the runner announced the import capability
  await waitFor(
    'the ci-import capability',
    () =>
      q<{ capabilities: string[] }>(
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [workstationId],
      ),
    (r) => !!r[0]?.capabilities.includes('ci-import:1'),
    30_000,
  );
});

test.afterAll(async () => {
  await pool.end();
});

// ------------------------------------------------------------------------------------------------ API, no browser
test.describe('CI import: the endpoint against the real server, runner and git', () => {
  test.describe.configure({ mode: 'serial' });
  let p: { id: string; shop: string; plain: string };
  let firstSha256: string;

  test('setup: project CIA with shop and plain on main', async () => {
    p = await newProject('CIA', 'main');
    expect(await ciRows(p.id)).toEqual([]);
  });

  test('AC5: a repository without .github/workflows gets a clear message with 200, not an error', async () => {
    const r = await importCi(p.id, p.plain);
    expect(r.status, r.text).toBe(200);
    const body = JSON.parse(r.text) as Proposal;
    const head = git(plainOrigin, 'rev-parse', 'main');
    expect(body.status).toBe('no_workflows');
    expect(body.message).toBe(
      `No GitHub Actions workflows found in .github/workflows of plain on main (${head.slice(0, 7)}).`,
    );
    expect(body.definition).toBeNull();
    expect(body.items).toEqual([]);
    expect(body.commit.sha).toBe(head);
  });

  test('AC1 + AC2: one job per workflow job with the same ordered steps and a test Postgres; everything else is listed and the counts add up', async () => {
    const r = await importCi(p.id, p.shop);
    expect(r.status, r.text).toBe(200);
    // the raw workflow text and the values of refused variables never reach the browser
    expect(r.text).not.toContain(RAW_MARKER);
    expect(r.text).not.toContain('./x.so');
    expect(r.text).not.toContain('/opt/preload');
    const body = JSON.parse(r.text) as Proposal;
    expect(body.status).toBe('proposal');
    expect(body.branch).toBe('main');
    expect(body.commit.sha).toBe(git(shopOrigin, 'rev-parse', 'main'));
    // origin/main is read, not the checkout (local-only.yml exists only in the clone's working tree)
    expect(body.files.map((f) => f.path)).toEqual([
      '.github/workflows/ci.yml',
      '.github/workflows/image.yml',
    ]);
    expect(body.existing).toBeNull();

    const def = body.definition;
    expect(def?.repo).toBe('shop');
    expect(def?.jobs.map((j) => j.name)).toEqual(['Lint', 'Typecheck', 'Tests', 'image']);
    const [lint, typecheck, tests, image] = def?.jobs ?? [];
    expect(lint.steps).toEqual([
      { name: 'Install', run: 'pnpm install --frozen-lockfile' },
      { name: 'Lint', run: 'pnpm lint' },
    ]);
    // defaults.run.working-directory, a step working-directory and literal env are kept; LD_* and BASH_ENV are not
    expect(typecheck.workdir).toBe('app');
    expect(typecheck.env).toEqual({ NODE_ENV: 'test' });
    expect(typecheck.steps).toEqual([
      { name: 'Typecheck', run: 'pnpm typecheck' },
      { name: 'Generated types', workdir: 'app/types', env: { GEN_MODE: 'strict' }, run: 'pnpm gen --check' },
    ]);
    // the Postgres service becomes the test Postgres; the URL variable is given by it and leaves env
    expect(tests.services).toEqual([
      { kind: 'postgres', version: '16', database: 'shop_test', urlEnv: 'TEST_DB_URL' },
    ]);
    expect(tests.env?.TEST_DB_URL).toBeUndefined();
    expect(tests.env?.LD_LIBRARY_PATH).toBeUndefined();
    // the first matrix combination is proposed
    expect(tests.steps).toEqual([
      { name: 'Unit tests on node 20', run: 'pnpm test' },
      { name: 'Publish coverage', run: 'pnpm coverage' },
    ]);
    expect(image.steps).toEqual([{ name: 'Smoke', run: 'docker run --rm shop:latest node -v' }]);

    // listed + imported = the steps in the workflows (4 + 4 + 6 + 3)
    expect(body.totals).toEqual({ workflowSteps: 17, importedSteps: 7, listedSteps: 10 });
    const imported = def?.jobs.reduce((n, j) => n + j.steps.length, 0);
    expect(imported).toBe(body.totals.importedSteps);
    expect(body.items.filter((i) => i.countsStep)).toHaveLength(body.totals.listedSteps);

    // every listed item names its workflow file and job; every listed step names its step
    for (const i of body.items) {
      expect(i.file, JSON.stringify(i)).toMatch(/^\.github\/workflows\/(ci|image)\.yml$/);
      expect(i.job, JSON.stringify(i)).not.toBeNull();
      if (i.countsStep) expect(i.step, JSON.stringify(i)).not.toBeNull();
      expect(['skipped', 'needs_decision']).toContain(i.decision);
    }
    const find = (pred: (i: Item) => boolean, what: string) => {
      const hit = body.items.filter(pred);
      expect(hit.length, `${what}: ${JSON.stringify(body.items, null, 1)}`).toBeGreaterThan(0);
      return hit;
    };
    // uses: steps (7): checkout and tool setup skipped, another action needs a decision
    const uses = find((i) => i.kind === 'uses', 'uses steps');
    expect(uses).toHaveLength(7);
    expect(uses.every((i) => i.countsStep)).toBe(true);
    expect(uses.filter((i) => i.decision === 'skipped')).toHaveLength(6);
    expect(
      find((i) => i.kind === 'uses' && i.decision === 'needs_decision', 'docker action')[0],
    ).toMatchObject({
      file: '.github/workflows/image.yml',
      job: 'image',
    });
    // the other matrix combination
    expect(find((i) => i.kind === 'matrix', 'matrix')[0]).toMatchObject({
      decision: 'needs_decision',
      file: '.github/workflows/ci.yml',
      job: 'test',
      countsStep: false,
    });
    expect(find((i) => i.kind === 'matrix', 'matrix')[0]?.detail).toContain('22');
    // secrets.* and vars.* references block their step
    expect(find((i) => i.kind === 'secret_ref', 'secret ref')[0]).toMatchObject({
      step: 'Upload',
      countsStep: true,
      decision: 'needs_decision',
    });
    expect(find((i) => i.kind === 'secret_ref', 'secret ref')[0]?.detail).toContain('secrets.COVERAGE_TOKEN');
    expect(find((i) => i.kind === 'vars_ref', 'vars ref')[0]).toMatchObject({
      step: 'Region',
      countsStep: true,
    });
    expect(find((i) => i.kind === 'vars_ref', 'vars ref')[0]?.detail).toContain('vars.REGION');
    // an unmapped service (mailpit)
    expect(find((i) => i.kind === 'service' && /mailpit/.test(i.detail), 'mailpit service')[0]).toMatchObject(
      { decision: 'needs_decision', job: 'test' },
    );
    // if: and needs:
    expect(find((i) => i.kind === 'if', 'step if')[0]).toMatchObject({
      step: 'Publish coverage',
      countsStep: false,
    });
    expect(find((i) => i.kind === 'needs', 'needs')[0]).toMatchObject({ job: 'typecheck' });
    // variables the runner manages: listed, never proposed (job/workflow level a note, step level blocks the step)
    expect(
      find((i) => i.kind === 'reserved_env' && i.detail.includes('LD_PRELOAD'), 'LD_PRELOAD')[0],
    ).toMatchObject({ decision: 'needs_decision', job: 'typecheck', countsStep: false });
    find((i) => i.kind === 'reserved_env' && i.detail.includes('LD_LIBRARY_PATH'), 'LD_LIBRARY_PATH');
    expect(
      find((i) => i.kind === 'reserved_env' && i.detail.includes('BASH_ENV'), 'BASH_ENV')[0],
    ).toMatchObject({
      job: 'typecheck',
      step: 'Shell profile',
      countsStep: true,
      decision: 'needs_decision',
    });
  });

  test('AC3: the import stores nothing: no CI checks row, no runner command, the repository is still not checked', async () => {
    expect(await ciRows(p.id)).toEqual([]);
    expect(await ciCommands()).toEqual([]);
    expect((await ciRepo(p.id, 'shop')).status).toBe('none');
    expect((await ciRepo(p.id, 'plain')).status).toBe('none');
  });

  test('AC3: saving the reviewed proposal leaves it awaiting approval, not approved', async () => {
    const proposal = JSON.parse((await importCi(p.id, p.shop)).text) as Proposal;
    const save = await api.put(`/api/projects/${p.id}/ci-checks/${p.shop}`, {
      data: {
        definition: proposal.definition,
        baseSha256: null,
        importedFrom: { source: 'github-actions', commit: proposal.commit.sha },
      },
    });
    expect(save.status(), await save.text()).toBe(202);
    const repo = await waitFor(
      'the CI checks of shop are written to the vault',
      () => ciRepo(p.id, 'shop'),
      (r) => !r.pendingWrite && !!r.observedSha256,
      60_000,
    );
    expect(repo.lastWriteError).toBeNull();
    expect(repo.status).toBe('awaiting_approval');
    expect(repo.covered).toBe(false);
    expect(repo.approvedSha256).toBeNull();
    expect(repo.definition.jobs.map((j: { name: string }) => j.name)).toEqual([
      'Lint',
      'Typecheck',
      'Tests',
      'image',
    ]);
    firstSha256 = repo.observedSha256;
    const rows = await ciRows(p.id);
    expect(rows).toEqual([{ path: 'ci/shop.yml', status: 'awaiting_approval', approved_sha256: null }]);
  });

  test('AC4: importing over an existing definition returns what changes; a stale base is refused; the confirmed save replaces it, still awaiting approval', async () => {
    // a new commit on the working branch adds a step
    git(shopClone, 'checkout', '--', '.');
    writeFileSync(
      join(shopClone, '.github/workflows/ci.yml'),
      CI_YML.replace(
        '      - name: Lint\n        run: pnpm lint\n',
        '      - name: Lint\n        run: pnpm lint\n      - name: Format\n        run: pnpm format:check\n',
      ),
    );
    git(shopClone, 'add', '.github/workflows/ci.yml');
    git(shopClone, 'commit', '-m', 'Check the format');
    git(shopClone, 'push', 'origin', 'main');

    const body = JSON.parse((await importCi(p.id, p.shop)).text) as Proposal;
    expect(body.commit.sha).toBe(git(shopOrigin, 'rev-parse', 'main'));
    expect(body.existing).toMatchObject({ sha256: firstSha256, status: 'awaiting_approval' });
    expect(body.totals).toEqual({ workflowSteps: 18, importedSteps: 8, listedSteps: 10 });
    expect(body.changes.length, JSON.stringify(body.changes)).toBeGreaterThan(0);
    expect(body.changes.join('\n')).toContain('Lint');
    // nothing was replaced by the import itself
    expect((await ciRepo(p.id, 'shop')).observedSha256).toBe(firstSha256);

    const stale = await api.put(`/api/projects/${p.id}/ci-checks/${p.shop}`, {
      data: { definition: body.definition, baseSha256: 'f'.repeat(64) },
    });
    expect(stale.status(), await stale.text()).toBe(409);
    expect(await stale.text()).toContain('ci_changed');

    const save = await api.put(`/api/projects/${p.id}/ci-checks/${p.shop}`, {
      data: {
        definition: body.definition,
        baseSha256: body.existing?.sha256,
        importedFrom: { source: 'github-actions', commit: body.commit.sha },
      },
    });
    expect(save.status(), await save.text()).toBe(202);
    const repo = await waitFor(
      'the replaced CI checks are written',
      () => ciRepo(p.id, 'shop'),
      (r) => !r.pendingWrite && r.observedSha256 !== firstSha256,
      60_000,
    );
    expect(repo.status).toBe('awaiting_approval');
    expect(repo.approvedSha256).toBeNull();
    expect(repo.definition.jobs[0].steps.map((s: { name: string }) => s.name)).toEqual([
      'Install',
      'Lint',
      'Format',
    ]);
  });

  test('QA: a job or step variable the runner manages (LD_PRELOAD, GIT_DIR, BASH_ENV) is refused when saved by hand', async () => {
    const before = (await ciRepo(p.id, 'shop')).observedSha256;
    const job = (extra: Record<string, unknown>) => ({
      name: 'build',
      services: [],
      secrets: [],
      steps: [{ name: 'Build', run: 'make' }],
      ...extra,
    });
    const cases: Array<[string, Record<string, unknown>]> = [
      ['LD_PRELOAD', { env: { LD_PRELOAD: './x.so' } }],
      ['GIT_DIR', { steps: [{ name: 'Build', run: 'make', env: { GIT_DIR: '/tmp/elsewhere' } }] }],
      ['BASH_ENV', { steps: [{ name: 'Build', run: 'make', env: { BASH_ENV: './profile.sh' } }] }],
    ];
    for (const [name, extra] of cases) {
      const res = await api.put(`/api/projects/${p.id}/ci-checks/${p.shop}`, {
        data: { definition: { version: 1, repo: 'shop', jobs: [job(extra)] }, baseSha256: before },
      });
      const text = await res.text();
      expect(res.status(), text).toBe(422);
      expect(text).toContain('ci_invalid');
      expect(text).toContain(`the variable ${name} is managed by the Guildwise app`);
    }
    expect((await ciRepo(p.id, 'shop')).observedSha256).toBe(before);
  });

  test('the Owner approves the imported CI checks: shop is checked, plain is not', async () => {
    const checks = await (await api.get(`/api/projects/${p.id}/ci-checks`)).json();
    expect(checks.canApprove).toBe(true);
    const repo = await ciRepo(p.id, 'shop');
    expect(repo.lint.filter((l: { level: string }) => l.level === 'error')).toEqual([]);
    const res = await api.post(`/api/projects/${p.id}/ci-checks/${p.shop}/approve`, {
      data: { sha256: repo.observedSha256 },
    });
    expect(res.status(), await res.text()).toBe(200);
    const after = await ciRepo(p.id, 'shop');
    expect(after).toMatchObject({ status: 'approved', covered: true, approvedSha256: repo.observedSha256 });
    expect((await ciRepo(p.id, 'plain')).status).toBe('none');
  });
});

// ------------------------------------------------------------------------------------------------ the review screen
test.describe('CI import: the review screen on the Environments page', () => {
  test.describe.configure({ mode: 'serial' });
  let p: { id: string; shop: string; plain: string };
  let page: Page;

  const openPage = async (browser: Browser) => {
    const ctx = await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    });
    return ctx.newPage();
  };
  const section = (name: string) => page.getByTestId(`ci-repo-${name}`);

  test('setup: project CIU with shop and plain on branch ui', async ({ browser }) => {
    p = await newProject('CIU', 'ui');
    page = await openPage(browser);
    await page.goto('/p/CIU/environments#ci-checks');
    await expect(page.getByTestId('ci-checks')).toBeVisible();
    await expect(page.getByTestId('ci-coverage')).toContainText('Not checked:');
    for (const name of ['shop', 'plain']) {
      await expect(section(name).getByTestId('ci-status')).toHaveText('Not checked');
      await expect(section(name).getByTestId('ci-import')).toHaveText('Import from GitHub Actions');
    }
  });

  test('AC5: plain has no workflows: an information message, no error', async () => {
    await section('plain').getByTestId('ci-import').click();
    await expect(section('plain').getByTestId('ci-import-none')).toContainText(
      'No GitHub Actions workflows found in .github/workflows of plain on ui',
    );
    await expect(section('plain').getByTestId('ci-error')).toHaveCount(0);
    await section('plain').getByRole('button', { name: 'Close' }).click();
    await expect(section('plain').getByTestId('ci-import-review')).toHaveCount(0);
  });

  test('AC1 + AC2: the review shows the counts, the needs-your-decision and skipped lists, and the editor seeded with the proposal', async () => {
    const shop = section('shop');
    await shop.getByTestId('ci-import').click();
    const review = shop.getByTestId('ci-import-review');
    await expect(review).toContainText('From GitHub Actions: ui at');
    await expect(review.getByTestId('ci-import-counts')).toHaveText(
      '7 steps imported, 10 listed below, of 17 steps in 2 workflow files',
    );
    await expect(review).toContainText('Needs your decision');
    await expect(review).toContainText('Skipped (');
    const items = review.getByTestId('ci-import-item');
    const decide = review.locator('[data-testid="ci-import-item"][data-decision="needs_decision"]');
    const skipped = review.locator('[data-testid="ci-import-item"][data-decision="skipped"]');
    await expect(decide.filter({ hasText: 'secrets.COVERAGE_TOKEN' })).toContainText(
      'ci.yml → test → Upload',
    );
    await expect(decide.filter({ hasText: 'secrets.COVERAGE_TOKEN' })).toContainText('not imported');
    await expect(decide.filter({ hasText: 'vars.REGION' })).toContainText('Region');
    await expect(decide.filter({ hasText: 'BASH_ENV' })).toContainText('ci.yml → typecheck → Shell profile');
    await expect(decide.filter({ hasText: 'LD_PRELOAD' })).toContainText('imported, check it');
    await expect(decide.filter({ hasText: 'LD_LIBRARY_PATH' }).first()).toBeVisible();
    await expect(decide.filter({ hasText: 'mailpit' })).toBeVisible();
    await expect(decide.filter({ hasText: '22' }).first()).toBeVisible();
    await expect(decide.filter({ hasText: 'docker/build-push-action' })).toContainText('image.yml → image');
    await expect(skipped.filter({ hasText: 'actions/checkout' }).first()).toContainText('not imported');
    expect(await items.count()).toBeGreaterThanOrEqual(10);
    // no existing CI checks: nothing to replace
    await expect(review.getByTestId('ci-import-changes')).toHaveCount(0);

    const jobs = review.getByTestId('ci-edit-job');
    await expect(jobs).toHaveCount(4);
    await expect(jobs.nth(0).getByLabel('Job name')).toHaveValue('Lint');
    await expect(jobs.nth(0).getByLabel('Step 1 command')).toHaveValue('pnpm install --frozen-lockfile');
    await expect(jobs.nth(0).getByLabel('Step 2 command')).toHaveValue('pnpm lint');
    await expect(jobs.nth(1).getByLabel('Working folder')).toHaveValue('app');
    await expect(jobs.nth(1).getByLabel('Variables (NAME=value, one per line)')).toHaveValue('NODE_ENV=test');
    await expect(jobs.nth(1).getByLabel('Step 2 folder')).toHaveValue('app/types');
    await expect(jobs.nth(1).getByLabel('Step 2 variables')).toHaveValue('GEN_MODE=strict');
    await expect(jobs.nth(2).getByLabel('Job name')).toHaveValue('Tests');
    await expect(jobs.nth(2).getByLabel('Postgres version')).toHaveValue('16');
    await expect(jobs.nth(2).getByLabel('Step 1 name')).toHaveValue('Unit tests on node 20');
    await expect(jobs.nth(3).getByLabel('Job name')).toHaveValue('image');
  });

  test('AC3: Cancel stores nothing; Save after an edit stores it awaiting the Owner approval', async () => {
    const shop = section('shop');
    await shop.getByTestId('ci-import-review').getByRole('button', { name: 'Cancel' }).click();
    await expect(shop.getByTestId('ci-import-review')).toHaveCount(0);
    await expect(shop.getByTestId('ci-status')).toHaveText('Not checked');
    expect(await ciRows(p.id)).toEqual([]);

    await shop.getByTestId('ci-import').click();
    const review = shop.getByTestId('ci-import-review');
    // the Owner edits the proposal: the image job is not CI
    await review.getByTestId('ci-edit-job').nth(3).getByRole('button', { name: 'Remove job' }).click();
    await expect(review.getByTestId('ci-edit-job')).toHaveCount(3);
    await review.getByTestId('ci-editor-save').click();
    await expect(shop.getByTestId('ci-import-review')).toHaveCount(0);
    await expect(shop.getByTestId('ci-status')).toHaveText("Waiting for the Owner's approval", {
      timeout: 60_000,
    });
    await expect(shop.getByTestId('ci-job')).toHaveCount(3);
    await expect(shop.getByTestId('ci-service')).toHaveText('Test Postgres 16');
    const rows = await waitFor(
      'the CI checks row',
      () => ciRows(p.id),
      (r) => r.length === 1,
    );
    expect(rows[0]).toMatchObject({ status: 'awaiting_approval', approved_sha256: null });
  });

  test('AC4: importing again over the saved CI checks shows what changes, and Save waits for the Replace confirmation', async () => {
    const shop = section('shop');
    await shop.getByTestId('ci-import').click();
    const review = shop.getByTestId('ci-import-review');
    const changes = review.getByTestId('ci-import-changes');
    await expect(changes).toContainText('What changes');
    await expect(changes).toContainText('image');
    await expect(review.getByTestId('ci-editor-save')).toBeDisabled();
    await review.getByTestId('ci-import-replace').check();
    await expect(review.getByTestId('ci-editor-save')).toBeEnabled();
    await review.getByTestId('ci-editor-save').click();
    await expect(shop.getByTestId('ci-import-review')).toHaveCount(0);
    await expect(shop.getByTestId('ci-job')).toHaveCount(4, { timeout: 60_000 });
    await expect(shop.getByTestId('ci-status')).toHaveText("Waiting for the Owner's approval");
  });

  test('QA: a job variable LD_PRELOAD typed by hand is refused with a clear message', async () => {
    const shop = section('shop');
    await shop.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = shop.getByTestId('ci-editor');
    await editor
      .getByTestId('ci-edit-job')
      .nth(0)
      .getByLabel('Variables (NAME=value, one per line)')
      .fill('LD_PRELOAD=./x.so');
    await editor.getByTestId('ci-editor-save').click();
    await expect(editor.getByTestId('ci-editor-problem')).toContainText(
      'the variable LD_PRELOAD is managed by the Guildwise app and cannot be set in CI checks',
    );
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await expect(shop.getByTestId('ci-status')).toHaveText("Waiting for the Owner's approval");
  });

  test('the Owner approves the imported CI checks: Approved, and the coverage line names shop', async () => {
    const shop = section('shop');
    await shop.getByRole('button', { name: 'Approve' }).click();
    await expect(shop.getByTestId('ci-status')).toHaveText('Approved');
    await expect(page.getByTestId('ci-coverage')).toContainText('Checked: shop.');
  });

  test('AC6: the help explains the import and the skipped list', async () => {
    await page.goto('/help/phases#ci-import');
    const heading = page.getByRole('heading', { name: 'Importing from GitHub Actions' });
    await expect(heading).toBeVisible();
    const main = page.getByTestId('help-article-body');
    await expect(main).toContainText('Nothing is dropped silently');
    await expect(main).toContainText('Skipped');
    await expect(main).toContainText('Needs your decision');
    await expect(main).toContainText('No GitHub Actions workflows found');
  });
});
