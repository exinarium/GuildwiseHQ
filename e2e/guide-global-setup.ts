import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createRunDatabase,
  dropRunDatabase,
  quoteIdent,
  sweepStaleRunDatabases,
  withAdmin,
} from '../apps/server/test/helpers/run-database.ts';
import {
  ADMIN,
  BASE_URL,
  DATABASE_URL,
  DB_NAME,
  DB_PINNED,
  DB_SOURCE,
  E2E_DIR,
  MAIL_TAG,
  PG_ADMIN_URL,
  PORT,
  PORT_PINNED,
  paths,
  SMTP_URL,
} from './support/env.ts';
import { requireFreshBuild } from './support/fresh-build.ts';
import { SUPER_DEMO } from './support/guide.ts';
import { deleteMailFor } from './support/mail.ts';
import { killAllRunners, removeRunnerPolicyDirs } from './support/runner.ts';
import { seedE2eAccounts } from './support/seed.ts';

/**
 * Global setup of the `guide` project only (`AOM_E2E_GUIDE=1`, see playwright.config.ts): the same stack as
 * global-setup.ts (database, toy origin, admin, server) with two switches for the screenshot workflow.
 *   AOM_GUIDE_KEEP=1   leave the server and the runners running after the run (detached), so the seeded demo world
 *                      survives and the screenshots can be taken again without seeding.
 *   AOM_GUIDE_REUSE=1  if the server of a kept run is healthy, reuse it (no reset, no new server).
 * Without the switches it behaves like the default setup: fresh database, everything stopped at the end.
 */
function sh(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts });
}

async function prepareDb(): Promise<void> {
  if (DB_PINNED) {
    await withAdmin(PG_ADMIN_URL, async (c) => {
      await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(DB_NAME)} WITH (FORCE)`);
      await c.query(`CREATE DATABASE ${quoteIdent(DB_NAME)}`);
    });
    return;
  }
  await withAdmin(PG_ADMIN_URL, async (c) => {
    await sweepStaleRunDatabases(c, { pattern: /^aom_e2e_[a-z0-9]+$/, keep: DB_NAME });
    await createRunDatabase(c, DB_NAME, { replaceMarked: true });
  });
}

const dropOwn = async (): Promise<void> => {
  if (!DB_PINNED) await dropRunDatabase(PG_ADMIN_URL, DB_NAME);
};

function makeToyRepo(): void {
  mkdirSync(join(E2E_DIR, 'origin'), { recursive: true });
  mkdirSync(paths.repoRoot, { recursive: true });
  sh('git', ['init', '--bare', '-b', 'main', paths.origin]);
  const g = (...a: string[]) =>
    sh('git', ['-C', paths.toyClone, '-c', 'user.name=Toy', '-c', 'user.email=toy@demo.local', ...a]);
  sh('git', ['clone', paths.origin, paths.toyClone]);
  g('checkout', '-b', 'main');
  writeFileSync(join(paths.toyClone, 'README.md'), '# Web\n\nThe demo web application.\n');
  writeFileSync(join(paths.toyClone, 'index.js'), "console.log('web');\n");
  g('add', '.');
  g('commit', '-m', 'Initial commit');
  g('push', '-u', 'origin', 'main');
}

async function healthy(): Promise<boolean> {
  try {
    return (await fetch(`${BASE_URL}/api/health`)).ok;
  } catch {
    return false;
  }
}

async function waitHealthy(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await healthy()) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`server did not become healthy; see ${paths.serverLog}`);
}

export default async function globalSetup(): Promise<(() => Promise<void>) | undefined> {
  requireFreshBuild();
  const keep = process.env.AOM_GUIDE_KEEP === '1';
  if ((keep || process.env.AOM_GUIDE_REUSE === '1') && !(DB_PINNED && PORT_PINNED))
    throw new Error('AOM_GUIDE_KEEP/AOM_GUIDE_REUSE need a pinned stack: set AOM_E2E_DB and AOM_E2E_PORT');
  process.env.AOM_E2E_DIR = E2E_DIR;
  if (process.env.AOM_GUIDE_REUSE === '1' && (await healthy())) {
    console.log(`guide: reusing the server on ${BASE_URL}`);
    return undefined;
  }
  rmSync(E2E_DIR, { recursive: true, force: true });
  mkdirSync(E2E_DIR, { recursive: true });

  await prepareDb();
  console.log(`e2e stack: database ${DB_NAME} (${DB_SOURCE}), server ${BASE_URL}, mail tag ${MAIL_TAG}`);
  let server: ChildProcess | undefined;
  try {
    makeToyRepo();
    // display addresses (shown in screenshots, so untagged): origin scope, only mail that links to this run's BASE_URL
    await Promise.all(
      [
        'pieter@demo.local',
        'maya@demo.local',
        'sam@demo.local',
        'lee@demo.local',
        'jo@demo.local',
        'noor@demo.local',
        'ari@demo.local',
        'platform@demo.local',
        'northwind@demo.local',
        'support@example.com',
      ].map(deleteMailFor),
    );

    // Commits need an identity (backlog #65): the demo workstation owner, so no machine's own git config is read.
    const gitConfig = join(E2E_DIR, 'gitconfig');
    writeFileSync(gitConfig, '[user]\n\tname = Pieter Demo\n\temail = pieter@demo.local\n');
    process.env.GIT_CONFIG_GLOBAL = gitConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    const env = {
      ...process.env,
      DATABASE_URL,
      AOM_PORT: String(PORT),
      AOM_HOST: '127.0.0.1',
      AOM_PUBLIC_ORIGIN: BASE_URL,
      AOM_SMTP_URL: SMTP_URL,
      AOM_SERVE_WEB: 'true',
      AOM_WEB_DIST: paths.webDist,
      AOM_RATE_LIMIT: 'false',
      AOM_TEST_CLOCK: 'true',
      // "Confirm it's you" and the super-admin idle limit (R4, R5): a day, so stored sessions (storageState) and the clock
      // jumps of /api/test/clock stay fresh; production refuses values above 600 and 1800 at boot
      AOM_STEP_UP_WINDOW_SEC: '86400',
      AOM_SUPER_ADMIN_IDLE_SEC: '86400',
      AOM_ALLOW_LOCAL_REMOTES: 'true',
      AOM_MOCK_UI: 'true',
      // The existing e2e flows were written for the code workflow; new projects default to lean team in production.
      AOM_DEFAULT_WORKFLOW: 'code',
      AOM_TOUR_AUTOSTART: 'false',
      LOG_LEVEL: 'info',
    };
    await seedE2eAccounts(
      [
        { email: ADMIN.email, name: ADMIN.name, password: ADMIN.password, role: 'owner' },
        { email: SUPER_DEMO.email, name: SUPER_DEMO.name, password: SUPER_DEMO.password, role: 'platform' },
      ],
      { env },
    );

    const log = openSync(paths.serverLog, 'a');
    const srv = spawn('node', [paths.server], {
      env,
      stdio: ['ignore', log, log],
      detached: keep,
    });
    server = srv;
    closeSync(log);
    if (keep) srv.unref();
    await waitHealthy();
    writeFileSync(paths.pids, JSON.stringify({ server: srv.pid }));

    if (keep) return undefined;
    return async () => {
      killAllRunners('SIGTERM');
      removeRunnerPolicyDirs();
      srv.kill('SIGTERM');
      await dropOwn();
    };
  } catch (e) {
    server?.kill('SIGTERM');
    await dropOwn();
    throw e;
  }
}
