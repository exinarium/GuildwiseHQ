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
  BASE_URL,
  BIZORG,
  DATABASE_URL,
  DB_NAME,
  DB_PINNED,
  DB_SOURCE,
  E2E_DIR,
  MAIL_TAG,
  MEMBER,
  NEWORG,
  ORGMEM,
  PG_ADMIN_URL,
  PORT,
  paths,
  RANKMEM,
  ROOT,
  SCHEDULER,
  SMTP_URL,
} from './support/env.ts';
import { requireFreshBuild } from './support/fresh-build.ts';
import { useRunGitConfig } from './support/git-identity.ts';
import { deleteMailFor } from './support/mail.ts';
import { killAllRunners, killFakeServers, removeRunnerPolicyDirs } from './support/runner.ts';
import { defaultAccounts, seedE2eAccounts } from './support/seed.ts';
import { requireBindable } from './support/test-services.ts';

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
    sh('git', ['-C', paths.toyClone, '-c', 'user.name=Toy', '-c', 'user.email=toy@e2e.test', ...a]);
  sh('git', ['clone', paths.origin, paths.toyClone]);
  g('checkout', '-b', 'main');
  writeFileSync(join(paths.toyClone, 'README.md'), '# Toy\n\nA toy project for the AOM e2e suite.\n');
  writeFileSync(join(paths.toyClone, 'index.js'), "console.log('toy');\n");
  g('add', '.');
  g('commit', '-m', 'Initial commit');
  g('push', '-u', 'origin', 'main');
}

async function waitHealthy(
  timeoutMs = Number(process.env.AOM_E2E_HEALTH_TIMEOUT_MS) || 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE_URL}/api/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`server did not become healthy; see ${paths.serverLog}`);
}

/**
 * Pins the server's test clock to a fixed time of day, so the suite does not depend on when it runs. The daily floor
 * report fires once the manager's local clock passes 08:00, and specs advance the clock (core-loop by an hour and a
 * minute), so a run started shortly before 08:00 local would see a report appear mid-suite. The clock only moves
 * forward: to the next 10:00 UTC (12:00 in Johannesburg), which leaves hours of headroom either side for any zone.
 */
async function pinTestClock(): Promise<void> {
  const post = (advanceMs: number) =>
    fetch(`${BASE_URL}/api/test/clock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE_URL },
      body: JSON.stringify({ advanceMs }),
    });
  const now = new Date(((await (await post(0)).json()) as { now: string }).now);
  // Already in the safe part of the day (08:30 to 22:00 UTC)? Stay put. Jumping a day ahead from here would carry the
  // organizations created a moment ago across the next 08:00, and each would get a floor report mid-suite.
  const hour = now.getUTCHours() + now.getUTCMinutes() / 60;
  if (process.env.AOM_E2E_NO_PIN === '1' || (hour >= 8.5 && hour < 22)) return;
  const target = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 10, 0, 0);
  const next = target > now.getTime() ? target : target + 86_400_000;
  const r = await post(next - now.getTime());
  if (!r.ok) throw new Error(`could not pin the test clock: ${r.status}`);
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  requireBindable(PORT, 'E2E server');
  requireFreshBuild();
  // the specs call `pnpm --filter @aom/server ...`; with copied dependencies pnpm must not try to install first (workers inherit this)
  process.env.pnpm_config_verify_deps_before_run ??= 'false';
  // a tester shift's node prints an "EnvHttpProxyAgent is experimental" warning on every start; it must not end up in the
  // text the specs read back from the mock runner's tool output (which is cut at a fixed length)
  process.env.NODE_NO_WARNINGS ??= '1';
  process.env.AOM_E2E_DIR = E2E_DIR;
  // a fake web server a deploy spec of an earlier run left behind (it serves a folder in E2E_DIR)
  killFakeServers(E2E_DIR);
  rmSync(E2E_DIR, { recursive: true, force: true });
  mkdirSync(E2E_DIR, { recursive: true });
  // the temp dirs of the suite, its server and its runners live in E2E_DIR (deleted by the next run), not in /tmp;
  // workers and every process started from here inherit it
  const tmp = join(E2E_DIR, 'tmp');
  mkdirSync(tmp, { recursive: true });
  process.env.TMPDIR = tmp;
  process.env.TMP = tmp;
  process.env.TEMP = tmp;
  // commits need an identity on a computer without a global one: the run's own global git config (never ~/.gitconfig)
  useRunGitConfig();

  await prepareDb();
  console.log(`e2e stack: database ${DB_NAME} (${DB_SOURCE}), server ${BASE_URL}, mail tag ${MAIL_TAG}`);
  let server: ChildProcess | undefined;
  try {
    makeToyRepo();
    // only this run's own (tagged) addresses: with a fresh tag there is nothing yet; it matters when AOM_E2E_MAIL_TAG is pinned
    await Promise.all(
      [MEMBER, ORGMEM, NEWORG, BIZORG, RANKMEM, SCHEDULER].map((p) => deleteMailFor(p.email)),
    );

    const releaseDir = join(E2E_DIR, 'release');
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(
      join(releaseDir, 'aom-runner-0.1.0.tgz'),
      'not a real tarball: the e2e suite never installs it\n',
    );

    // the desktop app the Add workstation page offers: stand-in files and the manifest the server reads (never run)
    const desktopDir = join(E2E_DIR, 'desktop-release');
    mkdirSync(desktopDir, { recursive: true });
    const desktopFiles = {
      windows: 'Guildwise-0.2.0-setup.exe',
      macos: 'Guildwise-0.2.0.dmg',
      linux: 'Guildwise-0.2.0.AppImage',
    };
    for (const name of Object.values(desktopFiles)) writeFileSync(join(desktopDir, name), 'not a real app\n');
    writeFileSync(
      join(desktopDir, 'latest.json'),
      JSON.stringify({
        version: '0.2.0',
        files: Object.fromEntries(
          Object.entries(desktopFiles).map(([os, name]) => [os, { name, size: 15, sha256: 'a'.repeat(64) }]),
        ),
      }),
    );

    const env = {
      ...process.env,
      DATABASE_URL,
      AOM_DESKTOP_RELEASE_DIR: desktopDir,
      // the move spec names fixed DNS answers here (an informational check; the Owner may confirm without it)
      AOM_DNS_OVERRIDE_FILE: join(E2E_DIR, 'dns.json'),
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
      // ...and the lean team flow (code v6: cards wait in Planning for a planner or architect) is not registered, as in the server
      // suites (createTestApp without `lean`): the flows below are the classic ones, where the builder starts at once.
      // The help videos record the flow production runs, so their defaults set AOM_E2E_LEAN=1 (e2e/video/defaults.ts).
      AOM_NO_LEAN_TEAM: process.env.AOM_E2E_LEAN === '1' ? 'false' : 'true',
      // the first-login tour is off for every user (the tour spec switches it on for its own); it would cover the page under test
      AOM_TOUR_AUTOSTART: 'false',
      // phases: re-check a finalized pull request / pushed branch against the working branch every few seconds
      AOM_MERGE_CHECK_SECONDS: '4',
      // BA reporter: sweep for signals, expired holds and the daily report every few seconds
      AOM_REPORTER_SECONDS: '3',
      // repository hygiene runs only when a spec asks ("Run hygiene now"): the specs move the clock by days
      AOM_HYGIENE_SCHEDULE: 'false',
      // schedules: the webhook receivers of the specs listen on this machine
      AOM_WEBHOOK_ALLOW_PRIVATE: 'true',
      // public forms: every submission of the suite comes from 127.0.0.1, more than the default 5 at once
      AOM_FORMS_IP_SUBMIT_BURST: '50',
      AOM_FORMS_IP_SUBMITS_PER_HOUR: '500',
      // public forms: a low hourly start limit so "the hourly limit" spec needs a few submissions, not 32
      AOM_FORMS_STARTS_PER_FORM_PER_HOUR: '5',
      // the "Add a workstation" wizard serves a runner release: a stand-in file is enough, no spec downloads it
      AOM_RUNNER_RELEASE_DIR: releaseDir,
      LOG_LEVEL: 'info',
    };
    // idempotent: the server's own CLIs create only the accounts that are missing
    // (AOM_E2E_ADMIN_NAME / AOM_E2E_ADMIN_ORG rename the demo admin and organization for the getting-started video)
    // through the built CLIs (apps/server/dist): pnpm refuses to run in a worktree whose node_modules is a link
    await seedE2eAccounts(defaultAccounts(), { env, appDir: join(ROOT, 'apps') });

    const log = openSync(paths.serverLog, 'a');
    const srv = spawn('node', [paths.server], { env, stdio: ['ignore', log, log] });
    server = srv;
    closeSync(log);
    await waitHealthy();
    await pinTestClock();
    writeFileSync(paths.pids, JSON.stringify({ server: srv.pid }));

    return async () => {
      killAllRunners('SIGTERM');
      removeRunnerPolicyDirs();
      srv.kill('SIGTERM');
      if (process.env.AOM_JOURNEY_KEEP !== '1') killFakeServers(E2E_DIR);
      await dropOwn();
    };
  } catch (e) {
    server?.kill('SIGTERM');
    await dropOwn();
    throw e;
  }
}
