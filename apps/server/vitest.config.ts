import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { groupTestFiles, resolveWorkers } from './test/file-groups.ts';

// A handoff check gives each unit run an id (AOM_TEST_RUN_ID): that run gets a database of its own, aom_test_<id>, which
// test/global-setup.ts creates and drops, so concurrent runs never share test data. An explicit AOM_TEST_DB_URL still wins.
// Without a run id (and without AOM_TEST_DB_URL) the run makes a random one, so two runs at the same time never share a
// database: worker databases are named after the process id, and two sandboxes hand out the same small ids. That run
// database is marked and dropped at the end like any other run database. (The shared aom_test also holds the hosting
// extension's tables (support_*, billing_*, email_verifications), which reference users and organizations: a projection
// rebuild there would have to empty them, so the rebuild guard refuses.)
if (!process.env.AOM_TEST_DB_URL && !process.env.AOM_TEST_RUN_ID) {
  process.env.AOM_TEST_RUN_ID = `l${randomBytes(6).toString('hex')}`;
}
const RUN_ID = /^[a-z0-9]{1,40}$/.test(process.env.AOM_TEST_RUN_ID ?? '')
  ? process.env.AOM_TEST_RUN_ID
  : undefined;
const TEST_DB =
  process.env.AOM_TEST_DB_URL ??
  `postgres://aom:aom@127.0.0.1:5433/${RUN_ID ? `aom_test_${RUN_ID}` : 'aom_test_core'}`;
// globalSetup runs in the main process: tests must only ever touch the suite's own test database.
process.env.DATABASE_URL = TEST_DB;

// Files run in parallel. The run database above is migrated once and is only a template: each worker clones its own
// database from it, <run database>_w<pool id>p<pid> (test/worker-database.ts), so no two workers write to the same one.
// Most files share their worker's module graph (isolate: false: the app is imported once per worker, not once per file);
// files that patch modules or process state get a fresh worker each (test/file-groups.ts). AOM_TEST_WORKERS sets the
// worker count (default: half of the CPUs, 1 to 8); AOM_TEST_ISOLATE=1 runs every file in a fresh worker.
const groups = groupTestFiles(fileURLToPath(new URL('.', import.meta.url)), {
  isolateAll: process.env.AOM_TEST_ISOLATE === '1',
});

const shared = {
  // The shared CI runners are several times slower than a developer machine: the long multi-turn session tests
  // (a boardroom with several seats, intake batches) need more room there. Failures still fail, only later.
  testTimeout: process.env.CI ? 120_000 : 30_000,
  hookTimeout: process.env.CI ? 120_000 : 30_000,
  setupFiles: ['test/worker-database.ts'],
  env: {
    // Tests must only ever touch the suite's own test database: the worker setup file points DATABASE_URL at the
    // worker's copy of AOM_TEST_BASE_DB_URL.
    DATABASE_URL: TEST_DB,
    AOM_TEST_BASE_DB_URL: TEST_DB,
    AOM_PUBLIC_ORIGIN: 'http://aom.test',
    AOM_RATE_LIMIT: 'false',
    // Most suites script the mock runtime through card fields; the flag-off behaviour has its own test.
    AOM_MOCK_UI: 'true',
    // Suites written for the code workflow keep it as the default of a new project; the lean team suites keep code v6 active (createTestApp lean: true).
    AOM_DEFAULT_WORKFLOW: 'code',
    // Project graphs are a feature of their own tests: the other suites keep projects without an automatic local vault.
    AOM_PROJECT_GRAPHS: 'false',
    LOG_LEVEL: process.env.TEST_LOG ? 'info' : 'silent',
  },
};

// No extends: true here, it would run the root globalSetup once more per project. Shared and isolated files must not share
// a groupOrder: the pool drops a warm shared worker when an isolated file comes next. Each worker process gets a database
// of its own (<run database>_w<pool id>p<pid>, test/worker-database.ts): a pool id is not private to one process. The
// sequential files run first, one at a time, before this run's workers load the database server. Their groupOrder must not
// be 0: vitest 4.1 moves a project with isolate: true, maxWorkers: 1 and groupOrder 0 into a group of its own that runs
// last (groupSpecs in vitest/dist/chunks/cli-api).
const projects = [
  { name: 'server-sequential', files: groups.sequential, isolate: true, groupOrder: 1, maxWorkers: 1 },
  { name: 'server', files: groups.shared, isolate: false, groupOrder: 2 },
  { name: 'server-isolated', files: groups.isolated, isolate: true, groupOrder: 3 },
]
  .filter((p) => p.files.length > 0)
  .map(({ name, files, isolate, groupOrder, ...rest }) => ({
    test: {
      ...shared,
      ...rest,
      name,
      include: files,
      isolate,
      sequence: { groupOrder },
    },
  }));

export default defineConfig({
  test: {
    ...shared,
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    maxWorkers: resolveWorkers(process.env.AOM_TEST_WORKERS),
    projects,
  },
});
