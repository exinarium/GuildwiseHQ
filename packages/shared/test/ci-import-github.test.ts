import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type CiImportResult,
  type CiSourceFile,
  fitJobName,
  githubActionsImporter,
  importCi,
  validateCiDefinition,
} from '../src/delivery/index.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'ci-import');
const fixture = (name: string): CiSourceFile => ({
  path: `.github/workflows/${name}`,
  text: readFileSync(join(FIX, name), 'utf8'),
});
const wf = (text: string, name = 'ci.yml'): CiSourceFile => ({ path: `.github/workflows/${name}`, text });

/** Import and check what every import must hold. */
function run(...files: CiSourceFile[]): CiImportResult {
  const r = importCi('github-actions', files, { repo: 'acme/web', strict: true });
  expect(r.totals.importedSteps + r.totals.listedSteps).toBe(r.totals.workflowSteps);
  expect(r.items.filter((i) => i.countsStep).length).toBe(r.totals.listedSteps);
  if (r.definition) expect(validateCiDefinition(r.definition).ok).toBe(true);
  for (const i of r.items) expect(i.file).toMatch(/^\.github\/workflows\//);
  return r;
}

const job = (r: CiImportResult, name: string) => {
  const j = r.definition?.jobs.find((x) => x.name === name);
  if (!j) throw new Error(`no job ${name} in ${r.definition?.jobs.map((x) => x.name).join(', ')}`);
  return j;
};

describe('GitHub Actions import: real workflows', () => {
  it("proposes this repository's ci.yml with its Postgres service and steps in order", () => {
    const r = run(fixture('ci.yml'));
    expect(r.definition?.jobs.map((j) => j.name)).toEqual([
      'Core imports nothing from the hosted extension',
      'Dependency audit',
      'Typecheck and lint',
      'Shared and web tests',
      'Runner tests',
      'Server tests (Postgres 18)',
    ]);
    const server = job(r, 'Server tests (Postgres 18)');
    expect(server.services).toEqual([
      { kind: 'postgres', version: '18', database: 'aom_test', urlEnv: 'AOM_TEST_DB_URL' },
    ]);
    expect(server.env).toBeUndefined();
    expect(server.timeoutMin).toBe(90);
    expect(server.steps.map((s) => s.name)).toEqual(['Install dependencies', 'Server tests']);
    // mailpit is listed, the URL variable is explained.
    expect(
      r.items.some((i) => i.kind === 'service' && i.job === 'server' && i.detail.includes('mailpit')),
    ).toBe(true);
    expect(r.items.some((i) => i.kind === 'service_setting' && i.detail.includes('AOM_TEST_DB_URL'))).toBe(
      true,
    );
    // The runner job: the sudo step is listed, and so is the step whose variable has a name the runner manages (AOM_*).
    const runner = job(r, 'Runner tests');
    expect(runner.steps.map((s) => s.name)).toEqual(['Install dependencies']);
    expect(r.items.find((i) => i.kind === 'reserved_env')).toMatchObject({
      job: 'runner',
      step: 'Runner tests',
      countsStep: true,
      decision: 'needs_decision',
    });
    const sudo = r.items.find((i) => i.kind === 'sudo');
    expect(sudo).toMatchObject({ job: 'runner', step: 'Install the sandbox tools', countsStep: true });
    // Checkout and setup actions are skipped, not decisions.
    const uses = r.items.filter((i) => i.kind === 'uses');
    expect(uses.length).toBe(16);
    expect(uses.every((i) => i.decision === 'skipped' && i.countsStep)).toBe(true);
    expect(r.totals).toEqual({ workflowSteps: 29, importedSteps: 11, listedSteps: 18 });
  });

  it('codeql: no job proposed, the matrix entry and actions listed', () => {
    const r = run(fixture('codeql.yml'));
    expect(r.definition).toBeNull();
    expect(r.items.filter((i) => i.kind === 'uses').length).toBe(3);
    const matrix = r.items.filter((i) => i.kind === 'matrix');
    expect(matrix.map((i) => i.detail)).toEqual([
      'language: javascript-typescript is not proposed (only the first combination is)',
    ]);
    expect(r.items.filter((i) => i.kind === 'uses' && i.decision === 'needs_decision').length).toBe(2);
    expect(r.items.some((i) => i.kind === 'no_run_steps')).toBe(true);
  });

  it('dco: a step env with GitHub expressions is not imported, and the pull_request-only trigger is noted', () => {
    const r = run(fixture('dco.yml'));
    expect(r.definition).toBeNull();
    const exprs = r.items.filter(
      (i) => i.kind === 'expression' && i.step === 'Check each commit for a Signed-off-by line',
    );
    expect(exprs.length).toBe(3);
    expect(exprs.filter((i) => i.countsStep).length).toBe(1);
    expect(r.files[0]?.triggers).toEqual(['pull_request']);
    expect(r.items.some((i) => i.kind === 'trigger')).toBe(false);
  });

  it('a hosting repository: lint, typecheck, tests with Postgres and an image build', () => {
    const r = run(fixture('hosting.yml'));
    expect(r.definition?.jobs.map((j) => j.name)).toEqual([
      'Lint',
      'Typecheck',
      'Tests (Postgres)',
      'Image build',
    ]);
    const test = job(r, 'Tests (Postgres)');
    expect(test.services).toEqual([
      { kind: 'postgres', version: '17', database: 'cloud_test', urlEnv: 'CLOUD_TEST_DB_URL' },
    ]);
    expect(test.env).toEqual({ NODE_ENV: 'test' });
    expect(test.steps).toEqual([{ name: 'Tests', workdir: 'apps/cloud', run: 'pnpm test' }]);
    expect(job(r, 'Typecheck').steps.map((s) => s.name)).toEqual(['Typecheck']);
    expect(r.items.find((i) => i.kind === 'github_file')?.detail).toContain('$GITHUB_OUTPUT');
    expect(r.items.find((i) => i.step === 'Show the core commit')?.kind).toBe('expression');
    const build = r.items.find((i) => i.step === 'Build and push');
    expect(build).toMatchObject({ kind: 'uses', decision: 'needs_decision' });
    expect(build?.detail).toContain('secrets.NPM_TOKEN');
    expect(build?.detail).not.toContain('npm=');
    expect(r.items.some((i) => i.kind === 'service' && i.detail.includes('mailpit'))).toBe(true);
  });

  it('several files together keep the count and the path order', () => {
    const r = run(fixture('dco.yml'), fixture('ci.yml'), fixture('codeql.yml'));
    expect(r.files.map((f) => f.path)).toEqual([
      '.github/workflows/ci.yml',
      '.github/workflows/codeql.yml',
      '.github/workflows/dco.yml',
    ]);
    expect(r.totals.workflowSteps).toBe(29 + 3 + 2);
  });
});

describe('GitHub Actions import: mapping rules', () => {
  it('defaults.run working directories (job wins over workflow) and step folders', () => {
    const r = run(
      wf(`on: push
defaults:
  run:
    working-directory: ./web
jobs:
  a:
    steps:
      - run: pnpm test
      - run: make
        working-directory: ./api/
      - run: echo here
        working-directory: web
  b:
    defaults:
      run:
        working-directory: server
    steps:
      - name: t
        run: go test
        working-directory: .
`),
    );
    const a = job(r, 'a');
    expect(a.workdir).toBe('web');
    expect(a.steps.map((s) => [s.name, s.workdir])).toEqual([
      ['Run pnpm test', undefined],
      ['Run make', 'api'],
      ['Run echo here', undefined],
    ]);
    expect(job(r, 'b').workdir).toBe('server');
    expect(job(r, 'b').steps[0]?.workdir).toBeUndefined();
  });

  it('a step folder with .. or an expression is not imported', () => {
    const r = run(
      wf(`on: push
jobs:
  a:
    steps:
      - run: ls
        working-directory: ../other
      - run: ls
        working-directory: \${{ inputs.dir }}
      - run: ok
`),
    );
    expect(job(r, 'a').steps.length).toBe(1);
    expect(r.items.filter((i) => i.countsStep && i.kind === 'expression').length).toBe(2);
  });

  it('a Windows folder or an empty command lists that one step and keeps the rest of the proposal', () => {
    const r = run(
      wf(`on: push
jobs:
  a:
    steps:
      - run: dir
        working-directory: C:\\work
      - run: ls
        working-directory: 'src\\app'
      - run: ""
      - name: Blank
        run: "   "
      - run: ok
  b:
    defaults:
      run:
        working-directory: D:/x
    steps:
      - run: ok
`),
    );
    expect(r.definition).not.toBeNull();
    expect(job(r, 'a').steps.map((s) => s.run)).toEqual(['ok']);
    expect(r.items.filter((i) => i.countsStep && i.kind === 'expression').map((i) => i.stepIndex)).toEqual([
      0, 1,
    ]);
    expect(
      r.items.filter((i) => i.countsStep && i.kind === 'invalid_step').map((i) => [i.stepIndex, i.decision]),
    ).toEqual([
      [2, 'skipped'],
      [3, 'skipped'],
    ]);
    expect(job(r, 'b').workdir).toBeUndefined();
    expect(r.items.some((i) => i.job === 'b' && i.kind === 'expression' && !i.countsStep)).toBe(true);
  });

  it('a Postgres URL in a variable the test Postgres cannot fill is left out and listed', () => {
    const r = run(
      wf(`on: push
jobs:
  a:
    services:
      db:
        image: postgres:16
    env:
      db_url: postgres://u:p@localhost:5432/app
    steps:
      - run: pnpm test
  b:
    services:
      db:
        image: postgres:16
    env:
      app_db: postgresql://u:p@127.0.0.1/app
      TEST_DB_URL: postgres://u:p@db:5432/app
    steps:
      - run: pnpm test
`),
    );
    expect(r.definition).not.toBeNull();
    expect(job(r, 'a').services[0]?.urlEnv).toBe('DATABASE_URL');
    expect(job(r, 'a').env).toBeUndefined();
    expect(r.items.some((i) => i.job === 'a' && i.kind === 'service' && i.detail.includes('db_url'))).toBe(
      true,
    );
    expect(job(r, 'b').services[0]?.urlEnv).toBe('TEST_DB_URL');
    expect(job(r, 'b').env).toBeUndefined();
    expect(r.items.some((i) => i.job === 'b' && i.detail.includes('app_db'))).toBe(true);
  });

  it('matrix with include and exclude: the first combination is proposed, every other one listed', () => {
    const r = run(
      wf(`on: push
jobs:
  t:
    name: Node \${{ matrix.node }} on \${{ matrix.os }}
    strategy:
      matrix:
        node: [20, 22]
        os: [linux, mac]
        exclude:
          - node: 20
            os: mac
        include:
          - node: 22
            os: linux
            extra: yes
          - node: 24
            os: linux
    steps:
      - run: nvm use \${{ matrix.node }}
`),
    );
    const t = r.definition?.jobs[0];
    expect(t?.name).toBe('Node 20 on linux');
    expect(t?.steps[0]?.run).toContain('nvm use 20');
    const m = r.items.filter((i) => i.kind === 'matrix').map((i) => i.detail);
    expect(m).toEqual([
      'node: 22, os: linux, extra: yes is not proposed (only the first combination is)',
      'node: 22, os: mac is not proposed (only the first combination is)',
      'node: 24, os: linux is not proposed (only the first combination is)',
    ]);
  });

  it('a matrix given as an expression blocks steps that use matrix values', () => {
    const r = run(
      wf(`on: push
jobs:
  t:
    strategy:
      matrix: \${{ fromJSON(needs.setup.outputs.m) }}
    steps:
      - run: echo \${{ matrix.x }}
      - run: echo plain
`),
    );
    expect(r.items.some((i) => i.kind === 'matrix' && i.detail.includes('expression'))).toBe(true);
    expect(r.definition?.jobs[0]?.steps.map((s) => s.run)).toEqual(['echo plain']);
  });

  it('secrets and vars in run, job env and step env are listed by name, never by value', () => {
    const r = run(
      wf(`on: push
env:
  TOKEN: \${{ secrets.NPM_TOKEN }}
  REGION: \${{ vars.REGION }}
  PLAIN: "1"
jobs:
  a:
    env:
      MODE: ci
      PLAIN: "2"
    steps:
      - run: npm publish --token \${{ secrets.PUBLISH }}
      - run: echo \${{ vars.TARGET }}
      - env:
          KEY: \${{ secrets.API }}
        run: ./deploy
      - env:
          LEVEL: debug
        run: echo \${{ env.LEVEL }} \${{ env.MODE }}
`),
    );
    const a = job(r, 'a');
    expect(a.env).toEqual({ MODE: 'ci', PLAIN: '2' });
    expect(a.steps).toEqual([
      { name: 'Run echo ${LEVEL} ${MODE}', env: { LEVEL: 'debug' }, run: 'echo ${LEVEL} ${MODE}' },
    ]);
    const kinds = r.items.map((i) => [i.kind, i.countsStep]);
    expect(kinds).toContainEqual(['secret_ref', false]);
    expect(kinds).toContainEqual(['vars_ref', false]);
    expect(r.items.filter((i) => i.countsStep).map((i) => i.kind)).toEqual([
      'secret_ref',
      'vars_ref',
      'secret_ref',
    ]);
    expect(r.items.find((i) => i.stepIndex === 0)?.detail).toContain('secrets.PUBLISH');
  });

  it('step and job if, needs ordering, continue-on-error, container and runs-on are noted', () => {
    const r = run(
      wf(`on: push
jobs:
  deploy:
    needs: [build]
    if: github.ref == 'refs/heads/main'
    runs-on: windows-latest
    container: node:22
    continue-on-error: true
    steps:
      - run: ./deploy
        if: success()
        timeout-minutes: 3
  build:
    steps:
      - run: make
`),
    );
    expect(r.definition?.jobs.map((j) => j.name)).toEqual(['build', 'deploy']);
    const kinds = new Set(r.items.map((i) => i.kind));
    for (const k of ['needs', 'if', 'runs_on', 'container', 'continue_on_error', 'timeout'] as const)
      expect(kinds.has(k)).toBe(true);
    expect(r.items.every((i) => !i.countsStep)).toBe(true);
  });

  it('a non-bash shell blocks, a bash default does not', () => {
    const r = run(
      wf(`on: push
defaults:
  run:
    shell: pwsh
jobs:
  a:
    steps:
      - run: Get-ChildItem
      - run: ls
        shell: bash
`),
    );
    expect(job(r, 'a').steps.map((s) => s.run)).toEqual(['ls']);
    expect(r.items.find((i) => i.kind === 'shell')?.countsStep).toBe(true);
  });

  it('two files with the same job name get unique names', () => {
    const r = run(
      wf('on: push\njobs:\n  test:\n    steps:\n      - run: a\n', 'a.yml'),
      wf('on: push\njobs:\n  test:\n    steps:\n      - run: b\n', 'b.yml'),
      wf('on: push\njobs:\n  Test:\n    steps:\n      - run: c\n', 'b.yaml'),
    );
    expect(r.definition?.jobs.map((j) => j.name)).toEqual(['test', 'Test (b)', 'test (b) 2']);
  });

  it('a reusable workflow is listed and counts no step', () => {
    const r = run(wf('on: push\njobs:\n  call:\n    uses: org/repo/.github/workflows/ci.yml@main\n'));
    expect(r.definition).toBeNull();
    expect(r.items[0]).toMatchObject({ kind: 'reusable_workflow', countsStep: false });
    expect(r.totals.workflowSteps).toBe(0);
  });

  it('more than 20 jobs and more than 50 steps are listed one step at a time', () => {
    const many = Array.from({ length: 22 }, (_, i) => `  j${i}:\n    steps:\n      - run: echo ${i}\n`).join(
      '',
    );
    const r1 = run(wf(`on: push\njobs:\n${many}`));
    expect(r1.definition?.jobs.length).toBe(20);
    expect(r1.items.filter((i) => i.kind === 'job_limit').length).toBe(2);
    const steps = Array.from({ length: 53 }, (_, i) => `      - run: echo ${i}\n`).join('');
    const r2 = run(wf(`on: push\njobs:\n  big:\n    steps:\n${steps}`));
    expect(r2.definition?.jobs[0]?.steps.length).toBe(50);
    expect(r2.items.filter((i) => i.kind === 'step_limit').length).toBe(3);
  });

  it('malformed YAML gives a clear error with the line, and other files still import', () => {
    const r = run(
      wf('on: push\njobs:\n  a:\n    steps:\n      - run: x\n  a:\n    steps: []\n', 'bad.yml'),
      fixture('hosting.yml'),
    );
    const bad = r.files.find((f) => f.path.endsWith('bad.yml'));
    expect(bad?.error).toMatch(/^bad\.yml line 6, column 3: /);
    expect(r.items.find((i) => i.kind === 'parse_error')?.countsStep).toBe(false);
    expect(r.definition?.jobs.length).toBe(4);
  });

  it('a file without jobs is not a workflow', () => {
    const r = run(wf('name: x\non: push\n'));
    expect(r.files[0]?.error).toContain('there is no jobs: section');
    expect(r.definition).toBeNull();
  });

  it('YAML 1.2: on stays a key, and a non-CI trigger is noted', () => {
    const r = run(
      wf(
        'on:\n  schedule:\n    - cron: "0 0 * * *"\n  workflow_dispatch:\njobs:\n  a:\n    steps:\n      - run: x\n',
      ),
    );
    expect(r.files[0]?.triggers).toEqual(['schedule', 'workflow_dispatch']);
    expect(r.items.find((i) => i.kind === 'trigger')?.detail).toContain('schedule, workflow_dispatch');
  });

  it('a variable the runner manages (LD_PRELOAD, BASH_ENV) is listed, never proposed', () => {
    const r = run(
      wf(`on: push
env:
  LD_LIBRARY_PATH: ./lib
jobs:
  test:
    runs-on: ubuntu-latest
    env:
      LD_PRELOAD: ./x.so
      NODE_ENV: test
    steps:
      - name: Build
        run: make
      - name: Test
        env:
          BASH_ENV: ./evil.sh
        run: make test
`),
    );
    const t = job(r, 'test');
    expect(t.env).toEqual({ NODE_ENV: 'test' });
    expect(t.steps.map((s) => s.name)).toEqual(['Build']);
    const reserved = r.items.filter((i) => i.kind === 'reserved_env');
    expect(reserved.map((i) => [i.step, i.countsStep, i.detail.split(' ')[1]])).toEqual([
      [null, false, 'LD_LIBRARY_PATH'],
      [null, false, 'LD_PRELOAD'],
      ['Test', true, 'BASH_ENV'],
    ]);
    expect(reserved.every((i) => i.decision === 'needs_decision')).toBe(true);
    expect(r.totals).toEqual({ workflowSteps: 2, importedSteps: 1, listedSteps: 1 });
  });

  it('a Postgres URL in an AOM_* variable becomes the test Postgres URL, a loader name does not', () => {
    const r = run(
      wf(`on: push
jobs:
  a:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
    env:
      AOM_TEST_DB_URL: postgres://u:p@localhost:5432/test
    steps:
      - run: pnpm test
  b:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
    env:
      LD_PRELOAD: postgres://u:p@localhost:5432/test
    steps:
      - run: pnpm test
`),
    );
    expect(job(r, 'a').services[0]?.urlEnv).toBe('AOM_TEST_DB_URL');
    const b = job(r, 'b');
    expect(b.services[0]?.urlEnv).toBe('DATABASE_URL');
    expect(b.env).toBeUndefined();
    expect(r.items.some((i) => i.job === 'b' && i.detail.includes('LD_PRELOAD'))).toBe(true);
  });

  it('a secret-looking value is never imported nor shown', () => {
    const r = run(
      wf(`on: push
jobs:
  a:
    env:
      GH: ghp_abcdefghijklmnopqrstuvwxyz0123456789
    steps:
      - run: curl -H "token ghp_abcdefghijklmnopqrstuvwxyz0123456789" x
      - run: ok
`),
    );
    expect(JSON.stringify(r)).not.toContain('ghp_');
    expect(r.items.filter((i) => i.kind === 'secret_value').length).toBe(2);
  });

  it('Postgres versions: latest, an old tag and a database name GWP cannot use', () => {
    const r = run(
      wf(`on: push
jobs:
  a:
    services:
      pg:
        image: postgres:latest
    steps: [{ run: x }]
  b:
    services:
      pg:
        image: docker.io/library/postgres:13
        env:
          POSTGRES_DB: My-Db
    env:
      DATABASE_URL: postgres://u:p@pg:5432/db
    steps: [{ run: x }]
  c:
    services:
      pg: { image: postgres }
      pg2: { image: postgres:16 }
    steps: [{ run: x }]
`),
    );
    expect(job(r, 'a').services[0]).toMatchObject({
      version: '18',
      database: 'postgres',
      urlEnv: 'DATABASE_URL',
    });
    expect(job(r, 'b').services[0]).toMatchObject({
      version: '14',
      database: 'test',
      urlEnv: 'DATABASE_URL',
    });
    expect(job(r, 'b').env).toBeUndefined();
    expect(
      r.items.some((i) => i.job === 'b' && i.kind === 'service' && i.detail.includes('check the version')),
    ).toBe(true);
    expect(r.items.some((i) => i.job === 'c' && i.detail.includes('second Postgres'))).toBe(true);
  });

  it('a step with both uses and run is invalid', () => {
    const r = run(
      wf('on: push\njobs:\n  a:\n    steps:\n      - uses: x/y@1\n        run: z\n      - run: ok\n'),
    );
    expect(r.items[0]).toMatchObject({ kind: 'invalid_step', countsStep: true });
  });

  it('job names are made to fit the rule', () => {
    expect(fitJobName('Analyze (${{ matrix.language }})')).toBe('Analyze ( matrix.language )');
    expect(fitJobName('  -- build/test ✓')).toBe('build test');
    expect(fitJobName('***')).toBe('');
  });

  it('the importer names what the workstation reads', () => {
    expect(githubActionsImporter.sourceSpec).toEqual({
      dirs: [{ path: '.github/workflows', extensions: ['.yml', '.yaml'] }],
      files: [],
    });
  });
});
