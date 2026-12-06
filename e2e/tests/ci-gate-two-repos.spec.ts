import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, type Browser, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { answerKey, receivedCiRuns, type ScriptedAnswer, setCiAnswers } from '../support/ci-script.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, CIGATE, E2E_DIR } from '../support/env.ts';
import { addRepoRoot, pairRunner, startScriptedCiRunner } from '../support/runner.ts';

// The automatic CI gate (`checksPassed: ci`) end to end for a project with two repositories: a hosting repository that pins
// a core repository as a git submodule. UAT requires passing CI on every repository going into it; preview requires nothing.
//
// The workstation is the product's own runner host with one deliberate difference: its `ci.run` answers come from a script the
// spec writes before each merge (e2e/support/ci-script-host.ts), and every `ci.run` it receives is logged. The commit probe
// (submodule pins), the vault, the approved CI checks, the recipe and the deploy checkout are the real thing, on real local
// git origins. No network, no real CI execution, no model.
//
// A "merge" = push a core commit, then the hosting commit that pins it, then ask for the UAT deploy of the branch tip (what
// the merge trigger does; the environments are on_request so every deploy here is one the spec asked for).

const DIR = join(E2E_DIR, 'ci-gate');
const ROOT = join(DIR, 'repos'); // the runner's clones: only the runner touches them
const WORK = join(DIR, 'work'); // the spec's own clones: commits are made here
const ORIGINS = join(DIR, 'origin');
const hostingOrigin = join(ORIGINS, 'hosting.git');
const coreOrigin = join(ORIGINS, 'core.git');
const workHosting = join(WORK, 'hosting');
const workCore = join(WORK, 'core');
const SCRIPT = join(DIR, 'script');
const LEDGER = join(DIR, 'deployed.log');
const HOME = join(E2E_DIR, 'runner-ci-gate');
const KEY = 'CIG';

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=Shop', '-c', 'user.email=shop@e2e.test', ...a], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
const s7 = (sha: string) => sha.slice(0, 7);

const CORE_LINT_LOG = ['app.ts 3:1 useConst: use const instead of let', 'Found 1 error.'];
const CORE_TEST_LOG = ['FAIL cart totals', 'Tests 1 failed'];

let api: APIRequestContext;
let projectId = '';
let workstationId = '';
const ids: Record<string, string> = {};

const passJobs = (...names: string[]): ScriptedAnswer => ({
  jobs: names.map((name) => ({ name, status: 'passed' as const, logTail: ['ok'] })),
});
const coreFails = (
  job: 'Lint' | 'Unit tests',
  step: string,
  command: string,
  log: string[],
): ScriptedAnswer => ({
  jobs: [
    job === 'Lint'
      ? { name: 'Lint', status: 'failed', failingStep: { index: 0, name: step, command }, logTail: log }
      : { name: 'Lint', status: 'passed', logTail: ['ok'] },
    job === 'Unit tests'
      ? { name: 'Unit tests', status: 'failed', failingStep: { index: 0, name: step, command }, logTail: log }
      : { name: 'Unit tests', status: 'passed', logTail: ['ok'] },
  ],
});

/** Push a core commit and the hosting commit that pins it; the answers of both are written before anything is pushed. */
function merge(o: {
  label: string;
  core?: ScriptedAnswer;
  hosting: ScriptedAnswer;
  corePin: string | null;
}): { core: string | null; hosting: string } {
  let core: string | null = null;
  if (o.core) {
    writeFileSync(join(workCore, 'README.md'), `# core\n${o.label}\n`);
    git(workCore, 'add', '-A');
    git(workCore, 'commit', '-m', `Core: ${o.label}`);
    core = git(workCore, 'rev-parse', 'HEAD');
  }
  const pin = core ?? o.corePin;
  if (!pin) throw new Error('a hosting commit needs a core pin');
  // the answers first: the commits are known before they are pushed
  writeFileSync(join(workHosting, 'app.txt'), `${o.label}\n`);
  writeFileSync(
    join(workHosting, '.gitmodules'),
    `[submodule "core"]\n\tpath = core\n\turl = ${coreOrigin}\n`,
  );
  git(workHosting, 'update-index', '--add', '--cacheinfo', `160000,${pin},core`);
  git(workHosting, 'add', '.gitmodules', 'app.txt');
  git(workHosting, 'commit', '-m', `Hosting: ${o.label}`);
  const hosting = git(workHosting, 'rev-parse', 'HEAD');
  const add: Record<string, ScriptedAnswer> = { [answerKey('hosting', hosting)]: o.hosting };
  if (core && o.core) add[answerKey('core', core)] = o.core;
  setCiAnswers(SCRIPT, add);
  if (core) git(workCore, 'push', 'origin', 'main');
  git(workHosting, 'push', 'origin', 'main');
  return { core, hosting };
}

const deployRun = async (env: string) => {
  const res = await api.post(`/api/projects/${projectId}/delivery/deploy`, { data: { env } });
  expect(res.status(), await res.text()).toBeLessThan(300);
  return (await res.json()) as { runs: Array<{ runId: string; status: string }> };
};
const runRow = async (id: string) =>
  (
    await q<{ id: string; status: string; commit: string | null; ci_state: string | null; ci: unknown }>(
      'SELECT id, status, commit, ci_state, ci FROM deploy_runs WHERE id=$1',
      [id],
    )
  )[0];
const deployExecs = (runId: string) =>
  q<{ id: string; payload: { commit?: string } }>(
    `SELECT id, payload FROM runner_commands WHERE type='deploy.exec' AND payload->>'runId'=$1`,
    [runId],
  );
const ciItems = () =>
  q<{ id: string; status: string; title: string; data: any }>(
    `SELECT id, status, title, data FROM desk_items WHERE subject_key=$1 ORDER BY created_at`,
    [`ci_blocked:${projectId}:uat`],
  );
const resolvedNote = async (deskItemId: string) =>
  (
    await q<{ note: string | null }>(
      `SELECT payload->>'note' AS note FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`,
      [deskItemId],
    )
  )[0]?.note;
const ciRunRows = () =>
  q<{ repo_name: string; commit: string; status: string; trigger: string }>(
    'SELECT repo_name, commit, status, trigger FROM ci_runs WHERE project_id=$1 ORDER BY requested_at',
    [projectId],
  );
const deployed = () => (existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean) : []);
const received = () => receivedCiRuns(SCRIPT).map((r) => `${r.repo}@${r.commit}`);
const sorted = (a: string[]) => [...a].sort();

const ciRepo = async (name: string) =>
  ((await (await api.get(`/api/projects/${projectId}/ci-checks`)).json()).repos as any[]).find(
    (r) => r.repoName === name,
  );

/** The folder that holds `ci/` of the project vault on the workstation (the vault's `delivery/`). */
function findDeliveryDir(root: string): string | null {
  const walk = (d: string, depth: number): string | null => {
    if (depth > 4) return null;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (!statSync(p).isDirectory() || name === '.git') continue;
      if (name === 'delivery' && existsSync(join(p, 'ci'))) return p;
      const hit = walk(p, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return walk(root, 0);
}

const openPage = async (browser: Browser, path: string): Promise<Page> => {
  const ctx = await browser.newContext({
    storageState: await api.storageState(),
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  await page.goto(path);
  return page;
};

test.beforeAll(async () => {
  const known = await q('SELECT id FROM users WHERE email=$1', [CIGATE.email]);
  if (known.length) {
    api = await apiAs(CIGATE.email, CIGATE.password);
    projectId = (await q<{ id: string }>('SELECT id FROM projects WHERE key=$1', [KEY]))[0]?.id ?? '';
    return;
  }
  rmSync(DIR, { recursive: true, force: true });
  rmSync(HOME, { recursive: true, force: true });
  for (const d of [ORIGINS, ROOT, WORK, SCRIPT]) mkdirSync(d, { recursive: true });
  // origins and the spec's working clones; C0 and X0 (hosting pins C0) so the branches exist
  for (const [origin, work] of [
    [hostingOrigin, workHosting],
    [coreOrigin, workCore],
  ] as const) {
    git(DIR, 'init', '--bare', '-b', 'main', origin);
    git(DIR, 'clone', origin, work);
    git(work, 'checkout', '-b', 'main');
  }
  writeFileSync(join(workCore, 'README.md'), '# core\nC0\n');
  git(workCore, 'add', '-A');
  git(workCore, 'commit', '-m', 'Core: C0');
  git(workCore, 'push', '-u', 'origin', 'main');
  const c0 = git(workCore, 'rev-parse', 'HEAD');
  writeFileSync(join(workHosting, 'app.txt'), 'X0\n');
  writeFileSync(
    join(workHosting, '.gitmodules'),
    `[submodule "core"]\n\tpath = core\n\turl = ${coreOrigin}\n`,
  );
  git(workHosting, 'update-index', '--add', '--cacheinfo', `160000,${c0},core`);
  git(workHosting, 'add', '.gitmodules', 'app.txt');
  git(workHosting, 'commit', '-m', 'Hosting: X0');
  git(workHosting, 'push', '-u', 'origin', 'main');
  // the runner's clones (never committed in)
  git(DIR, 'clone', hostingOrigin, join(ROOT, 'hosting'));
  git(DIR, 'clone', coreOrigin, join(ROOT, 'core'));

  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, CIGATE);
  api = await apiAs(CIGATE.email, CIGATE.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'CI Gate Box', HOME);
  addRepoRoot(ROOT, HOME);
  startScriptedCiRunner({ AOM_MOCK_STEP_MS: '100', AOM_E2E_CI_SCRIPT: SCRIPT }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    60_000,
  );
  workstationId = ws[0].id;
  await waitFor(
    'the ci-run and submodule probe capabilities',
    () =>
      q<{ capabilities: string[] }>(
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [workstationId],
      ),
    (r) =>
      !!r[0]?.capabilities.includes('ci-run:1') && !!r[0]?.capabilities.includes('deploy-commit-probe:2'),
    60_000,
  );
});

test.afterAll(async () => {
  await pool.end();
});

test.describe('CI gate: a two-repository project, UAT blocked then resumed', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(180_000);
  let x1: string;
  let c1: string;
  let run1: string;
  let c2: string;
  let x2: string;
  let run2: string;
  let itemId: string;
  let c3: string;
  let x3: string;
  let run3: string;
  let afterS1: string[];
  let afterS4: string[];

  test('setup: project CIG with hosting (pinning core) and core, approved CI checks, UAT gated on CI, preview not', async () => {
    const proj = await api.post('/api/projects', { data: { key: KEY, name: 'CI gate two repositories' } });
    expect(proj.status(), await proj.text()).toBe(201);
    projectId = (await proj.json()).project.id as string;
    for (const [name, remoteUrl] of [
      ['hosting', hostingOrigin],
      ['core', coreOrigin],
    ] as const) {
      const add = await api.post(`/api/projects/${projectId}/repos`, {
        data: { name, remoteUrl, workingBranch: 'main' },
      });
      expect(add.status(), await add.text()).toBe(201);
      ids[name] = ((await add.json()).repos as Array<{ id: string; name: string }>).find(
        (r) => r.name === name,
      )?.id as string;
    }
    await waitFor(
      'the project vault',
      () => q('SELECT id FROM vaults WHERE project_id=$1', [projectId]),
      (r) => r.length === 1,
      30_000,
    );
    await waitFor(
      'the workstation holds both repositories',
      () =>
        q('SELECT project_repo_id FROM workstation_repos WHERE project_repo_id = ANY($1::uuid[])', [
          Object.values(ids),
        ]),
      (r) => r.length === 2,
      30_000,
    );

    // approved CI checks, both repositories (the commands never run: only the names matter)
    const defs = {
      core: {
        version: 1,
        repo: 'core',
        jobs: [
          { name: 'Lint', services: [], secrets: [], steps: [{ name: 'Biome', run: 'pnpm lint' }] },
          { name: 'Unit tests', services: [], secrets: [], steps: [{ name: 'Vitest', run: 'pnpm test' }] },
        ],
      },
      hosting: {
        version: 1,
        repo: 'hosting',
        jobs: [{ name: 'Build', services: [], secrets: [], steps: [{ name: 'Compile', run: 'pnpm build' }] }],
      },
    };
    for (const name of ['core', 'hosting'] as const) {
      const save = await api.put(`/api/projects/${projectId}/ci-checks/${ids[name]}`, {
        data: { definition: defs[name], baseSha256: null },
      });
      expect(save.status(), await save.text()).toBe(202);
      const repo = await waitFor(
        `the CI checks of ${name} are written`,
        () => ciRepo(name),
        (r) => !r.pendingWrite && !!r.observedSha256,
        60_000,
      );
      expect(repo.lastWriteError).toBeNull();
      const ok = await api.post(`/api/projects/${projectId}/ci-checks/${ids[name]}/approve`, {
        data: { sha256: repo.observedSha256 },
      });
      expect(ok.status(), await ok.text()).toBe(200);
      expect(await ciRepo(name)).toMatchObject({ status: 'approved', covered: true });
    }

    // the recipe (hand-written): UAT waits for CI, preview has no gate; both on request, released automatically
    const vaultRow = await q<{ local_path: string }>(
      `SELECT wv.local_path FROM workstation_vaults wv JOIN vaults v ON v.id = wv.vault_id WHERE v.project_id=$1`,
      [projectId],
    );
    const delivery = findDeliveryDir(vaultRow[0]?.local_path as string);
    expect(delivery, 'the delivery folder of the project vault').not.toBeNull();
    mkdirSync(join(delivery as string, 'scripts'), { recursive: true });
    const env = (name: string, gate: string) => `  - name: ${name}
    target: cig-local
    repo: hosting
    script: scripts/deploy.sh
    trigger: on_request
    timeoutSec: 120
    releasedBy: auto
    gate: ${gate}
`;
    writeFileSync(
      join(delivery as string, 'recipe.yaml'),
      `version: 1\nenvironments:\n${env('uat', '{ requires: [{ checksPassed: ci, sameCommit: true }] }')}${env('preview', 'none')}`,
    );
    writeFileSync(
      join(delivery as string, 'scripts', 'deploy.sh'),
      `#!/bin/sh
set -e
core=$(git -C "$AOM_DEPLOY_CHECKOUT/core" rev-parse HEAD 2>/dev/null || echo none)
echo "$AOM_DEPLOY_ENV $AOM_DEPLOY_COMMIT $core" >> "${LEDGER}"
`,
    );
    chmodSync(join(delivery as string, 'scripts', 'deploy.sh'), 0o755);
    const target = await api.post(`/api/projects/${projectId}/deploy-targets`, {
      data: { name: 'cig-local', kind: 'local_docker', appUrl: 'http://127.0.0.1:9' },
    });
    expect(target.status(), await target.text()).toBe(201);
    const inspect = await api.post(`/api/projects/${projectId}/delivery/inspect`);
    expect(inspect.status(), await inspect.text()).toBe(202);
    const rec = await waitFor(
      'the recipe is observed',
      () =>
        q<{ present: boolean; observed_hash: string | null; status: string }>(
          'SELECT present, observed_hash, status FROM delivery_recipes WHERE project_id=$1',
          [projectId],
        ),
      (r) => !!r[0]?.present && !!r[0]?.observed_hash,
      60_000,
    );
    const approve = await api.post(`/api/projects/${projectId}/delivery/approve`, {
      data: { hash: rec[0]?.observed_hash },
    });
    expect(approve.status(), await approve.text()).toBe(200);
    // The Environments page draws a card per environment of the guided setup (`setup`), and a hand-written recipe has none.
    // Give the approved recipe a setup that lists both environments as hand-written (custom) ones, as deploy-move.spec does
    // for its recipe row; the runs still follow the recipe itself.
    const card = (name: string) => ({
      name,
      label: name,
      target: 'cig-local',
      mode: 'custom',
      hosting: 'this_computer',
      app: { composeFile: '/srv/cig/compose.yml', service: 'app', imageName: 'cig' },
      steps: [],
      trigger: ['on_request'],
      releasedBy: 'auto',
      gate: 'none',
    });
    await q('UPDATE delivery_recipes SET setup=$2::jsonb WHERE project_id=$1', [
      projectId,
      JSON.stringify({ version: 1, generator: 'setup-1.4', environments: [card('uat'), card('preview')] }),
    ]);
    const mode = await api.put(`/api/projects/${projectId}/delivery/mode`, { data: { mode: 'recipe' } });
    expect(mode.status(), await mode.text()).toBe(200);

    expect(deployed()).toEqual([]);
    expect(await ciRunRows()).toEqual([]);
  });

  test('1: a merge whose core CI job fails holds the UAT deploy in waiting_ci; it does not start', async () => {
    const m = merge({
      label: 'C1',
      core: coreFails('Lint', 'Biome', 'pnpm lint', CORE_LINT_LOG),
      hosting: passJobs('Build'),
      corePin: null,
    });
    c1 = m.core as string;
    x1 = m.hosting;
    const res = await deployRun('uat');
    expect(res.runs).toHaveLength(1);
    expect(res.runs[0]?.status).toBe('waiting_ci');
    run1 = res.runs[0]?.runId as string;

    await waitFor(
      'the held run shows failing CI and both CI runs finished',
      async () => ({ run: await runRow(run1), rows: await ciRunRows() }),
      (v) =>
        v.run?.ci_state === 'failing' && v.rows.length === 2 && v.rows.every((r) => r.status !== 'running'),
      90_000,
    );
    const run = await runRow(run1);
    expect(run?.status).toBe('waiting_ci');
    expect(run?.commit).toBe(x1);
    expect(await deployExecs(run1)).toHaveLength(0);
    expect(deployed()).toEqual([]);
    expect(sorted(received())).toEqual(sorted([`core@${c1}`, `hosting@${x1}`]));
    const rows = await ciRunRows();
    expect(rows.map((r) => `${r.repo_name}/${r.commit}/${r.status}/${r.trigger}`).sort()).toEqual(
      [`core/${c1}/failed/auto`, `hosting/${x1}/passed/auto`].sort(),
    );
    afterS1 = received();
  });

  test('2: the UAT environment card shows "Blocked: CI failing in core"', async ({ browser }) => {
    const page = await openPage(browser, `/p/${KEY}/environments`);
    const banner = page.getByTestId('env-card-uat').getByTestId('env-ci-uat');
    await expect(banner.getByText('Blocked: CI failing in core', { exact: true })).toBeVisible();
    await expect(banner.getByTestId('env-ci-repo-uat-core')).toContainText(s7(c1));
    await expect(banner.getByTestId('env-ci-repo-uat-core')).toContainText('failed');
    await page.context().close();
  });

  test('3: exactly one Desk item "is blocked: CI fails in core on <sha>" with job, failing step, log lines and the #ci-core link', async ({
    browser,
  }) => {
    const items = await ciItems();
    expect(items).toHaveLength(1);
    expect(items[0]?.status).toBe('open');
    expect(items[0]?.title).toContain(`is blocked: CI fails in core on ${s7(c1)}`);
    itemId = items[0]?.id as string;

    const page = await openPage(browser, '/desk');
    const articles = page.getByRole('article', { name: /is blocked: CI fails in core on/ });
    await expect(articles).toHaveCount(1);
    const item = articles.first();
    await expect(item).toContainText(`core on ${s7(c1)}`);
    await expect(item).toContainText('Lint');
    await expect(item).toContainText('Failing step: Biome');
    await expect(item).toContainText('pnpm lint');
    for (const line of CORE_LINT_LOG) await expect(item).toContainText(line);
    await expect(item).toContainText(`/p/${KEY}/environments#ci-core`);
    await page.context().close();
  });

  // The Desk list does not hand `data` of a CI-blocked item to the page, so the structured block (CiBlockedBlock) never renders:
  // the item shows its markdown as plain text, and the "#ci-core" link is text, not a link. Known product bug (backlog: CI gate
  // Desk item is plain text, no #ci-core link). When it is fixed this test passes unexpectedly: drop the marker.
  test('known failure: the Desk item shows its failing repository and job as a block with a real link to #ci-core', async ({
    browser,
  }) => {
    test.fail(true, 'Backlog: CI gate Desk item is plain text, with no #ci-core link');
    const page = await openPage(browser, '/desk');
    const item = page.getByRole('article', { name: /is blocked: CI fails in core on/ }).first();
    await expect(item.getByTestId('desk-ci-repo')).toContainText(s7(c1), { timeout: 5_000 });
    await expect(item.getByTestId('desk-ci-link')).toHaveAttribute(
      'href',
      new RegExp(`/p/${KEY}/environments#ci-core$`),
      { timeout: 5_000 },
    );
    await page.context().close();
  });

  test('4: a second failing core merge updates the same Desk item (new sha, job, step, log lines)', async ({
    browser,
  }) => {
    const m = merge({
      label: 'C2',
      core: coreFails('Unit tests', 'Vitest', 'pnpm test', CORE_TEST_LOG),
      hosting: passJobs('Build'),
      corePin: null,
    });
    c2 = m.core as string;
    x2 = m.hosting;
    const res = await deployRun('uat');
    expect(res.runs[0]?.status).toBe('waiting_ci');
    run2 = res.runs[0]?.runId as string;
    expect(run2).not.toBe(run1);

    await waitFor(
      'the second held run shows failing CI',
      async () => ({ run: await runRow(run2), rows: await ciRunRows() }),
      (v) =>
        v.run?.ci_state === 'failing' && v.rows.length === 4 && v.rows.every((r) => r.status !== 'running'),
      90_000,
    );
    expect((await runRow(run1))?.status).toBe('cancelled');
    expect((await runRow(run2))?.status).toBe('waiting_ci');
    expect((await runRow(run2))?.commit).toBe(x2);
    expect(await deployExecs(run2)).toHaveLength(0);
    expect(deployed()).toEqual([]);
    afterS4 = received();
    expect(sorted(afterS4.slice(afterS1.length))).toEqual(sorted([`core@${c2}`, `hosting@${x2}`]));

    const item = await waitFor(
      'the Desk item shows the second commit',
      ciItems,
      (r) => r.length === 1 && r[0]?.title.includes(`on ${s7(c2)}`) === true,
      60_000,
    );
    expect(item).toHaveLength(1);
    expect(item[0]?.id).toBe(itemId);
    expect(item[0]?.status).toBe('open');
    expect(item[0]?.title).not.toContain(s7(c1));

    const page = await openPage(browser, '/desk');
    const articles = page.getByRole('article', { name: /is blocked: CI fails in core on/ });
    await expect(articles).toHaveCount(1);
    const block = articles.first();
    await expect(block).toContainText(`core on ${s7(c2)}`);
    await expect(block).toContainText('Unit tests');
    await expect(block).toContainText('Failing step: Vitest');
    await expect(block).toContainText('pnpm test');
    for (const line of CORE_TEST_LOG) await expect(block).toContainText(line);
    await expect(block).not.toContainText(CORE_LINT_LOG[1] as string);
    await expect(block).not.toContainText(s7(c1));
    await page.context().close();
  });

  test('5: a fixing merge re-runs CI for the changed commits only, UAT deploys the same commit by itself and the item closes with "CI passes again"', async ({
    browser,
  }) => {
    const m = merge({
      label: 'C3',
      core: passJobs('Lint', 'Unit tests'),
      hosting: passJobs('Build'),
      corePin: null,
    });
    c3 = m.core as string;
    x3 = m.hosting;
    const res = await deployRun('uat');
    // held first, so the release that follows is the gate's own
    expect(res.runs[0]?.status).toBe('waiting_ci');
    run3 = res.runs[0]?.runId as string;

    await waitFor(
      'the held run is released and deployed by itself',
      () => runRow(run3),
      (r) => r?.status === 'succeeded',
      90_000,
    );
    const run = await runRow(run3);
    expect(run?.commit).toBe(x3);
    const execs = await deployExecs(run3);
    expect(execs).toHaveLength(1);
    expect(execs[0]?.payload.commit).toBe(x3);
    expect(deployed().filter((l) => l.startsWith('uat '))).toEqual([`uat ${x3} ${c3}`]);
    expect((await runRow(run2))?.status).toBe('cancelled');
    const later = await q<{ n: string }>(
      `SELECT count(*) AS n FROM deploy_runs WHERE project_id=$1 AND env='uat' AND created_at > (SELECT created_at FROM deploy_runs WHERE id=$2)`,
      [projectId, run3],
    );
    expect(Number(later[0]?.n)).toBe(0);

    // CI ran again only for what is new: core at the fix and hosting at the pin bump (a core fix is a new hosting commit
    // in a project that pins core). Nothing that already had a result ran a second time.
    expect(sorted(received().slice(afterS4.length))).toEqual(sorted([`core@${c3}`, `hosting@${x3}`]));
    expect(new Set(received()).size).toBe(received().length);

    // the item is closed, with the plain note
    await waitFor('the Desk item closes', ciItems, (r) => r.length === 1 && r[0]?.status !== 'open', 60_000);
    const items = await ciItems();
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe(itemId);
    expect(await resolvedNote(itemId)).toBe('CI passes again');
    const page = await openPage(browser, '/desk');
    await expect(page.getByRole('heading', { name: /Desk/i }).first()).toBeVisible();
    await expect(page.getByRole('article', { name: /is blocked: CI fails in core on/ })).toHaveCount(0);
    await page.context().close();
  });

  test('6: a deploy to the environment without CI goes through and writes no ci_runs row', async () => {
    const before = await ciRunRows();
    const recv = received();
    const m = merge({ label: 'X4', hosting: passJobs('Build'), corePin: c3 });
    const x4 = m.hosting;
    const res = await deployRun('preview');
    expect(res.runs[0]?.status).toBe('queued');
    const id = res.runs[0]?.runId as string;
    await waitFor(
      'the preview deploy succeeds',
      () => runRow(id),
      (r) => r?.status === 'succeeded',
      90_000,
    );
    const run = await runRow(id);
    expect(run?.commit).toBe(x4);
    expect(run?.ci).toBeNull();
    expect(deployed().filter((l) => l.startsWith('preview '))).toEqual([`preview ${x4} ${c3}`]);

    const after = await ciRunRows();
    expect(after).toEqual(before);
    expect(after.some((r) => r.commit === x4)).toBe(false);
    const listing = (await (await api.get(`/api/projects/${projectId}/ci-runs`)).json()) as unknown;
    expect(JSON.stringify(listing)).not.toContain(x4);
    expect(received()).toEqual(recv);
  });

  // The Desk title carries the environment's name ("uat"), never a label: the recipe has no label field. Known product bug,
  // kept as the card words it. When it is fixed this test passes unexpectedly: drop the marker.
  test('known failure: the Desk title reads "UAT is blocked: CI fails in core on <sha>" (backlog: CI gate Desk title uses the environment name, never its label)', async () => {
    test.fail(true, 'Backlog: CI gate Desk title uses the environment name, never its label');
    const rows = await ciItems();
    const item = rows[0];
    expect(item, 'the CI desk item').toBeDefined();
    const sha = s7(item?.data?.repos?.[0]?.commit as string);
    expect(item?.title).toContain(`UAT is blocked: CI fails in core on ${sha}`);
  });
});
