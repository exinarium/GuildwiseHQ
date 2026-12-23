import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from '../src/db/migrate.ts';
import {
  ANY_WORKER_PATTERN,
  createRunDatabase,
  dropMarkedDatabases,
  dropRunDatabase,
  quoteIdent,
  RUN_MARK,
  STALE_MS,
  sweepStaleRunDatabases,
  sweepStaleWorkerDatabases,
  withAdmin,
  workerPattern,
} from './helpers/run-database.ts';

const ROOT_PREFIX = 'aom-vt-server-';
const VARS = ['TMPDIR', 'TMP', 'TEMP', 'AOM_AGENT_TMP_ROOT'] as const;

const removeTree = (dir: string): void => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  } catch {
    /* busy: a later run's stale sweep tries again */
  }
};

function sweepStaleRoots(base: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  const uid = process.getuid?.();
  for (const name of names) {
    if (!name.startsWith(ROOT_PREFIX)) continue;
    const dir = join(base, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (Date.now() - st.mtimeMs < STALE_MS) continue;
    } catch {
      continue;
    }
    removeTree(dir);
  }
}

/**
 * Creates the test database when it does not exist yet (42P04: it does). A run with AOM_TEST_RUN_ID that created its own
 * database marks it with a comment and first drops marked databases older than STALE_MS (left by killed runs). A database
 * created by hand, and the default aom_test_core (or aom_test), are never marked, so never dropped. Returns true when this run created and
 * marked the database (and so drops it at teardown).
 */
async function ensureDatabase(url: string, name: string, perRun: boolean): Promise<boolean> {
  return withAdmin(url, async (c) => {
    if (perRun) {
      await sweepStaleRunDatabases(c, { pattern: /^aom_test_[a-z0-9]+$/, keep: name });
      return createRunDatabase(c, name, { replaceMarked: false });
    }
    try {
      await c.query(`CREATE DATABASE ${quoteIdent(name)}`);
    } catch (err) {
      if ((err as { code?: string }).code !== '42P04') throw err;
    }
    return false;
  });
}

/**
 * The run database is the template the workers clone theirs from (test/worker-database.ts). Before the workers start: drop
 * this base's worker databases left by a killed run (any age: only one run per base at a time), and those of other bases
 * that are marked, older than WORKER_STALE_MS and have nobody connected.
 */
async function prepareWorkerDatabases(url: string, base: string): Promise<void> {
  const { dropped, swept } = await withAdmin(url, async (c) => ({
    dropped: await dropMarkedDatabases(c, workerPattern(base)),
    swept: await sweepStaleWorkerDatabases(c, {
      pattern: ANY_WORKER_PATTERN,
      keepPrefix: `${base}_w`,
    }),
  }));
  if (dropped.length) log(`dropped worker databases left by an earlier run: ${dropped.join(', ')}`);
  if (swept.length) log(`dropped stale worker databases of other runs: ${swept.join(', ')}`);
  const workers = process.env.AOM_TEST_WORKERS?.trim() || 'default';
  log(
    `test databases: template ${base}, one per worker ${base}_w1..w<N>, one per isolated file ${base}_w<N>p<pid> (AOM_TEST_WORKERS=${workers})`,
  );
}

async function dropWorkerDatabases(url: string, base: string): Promise<void> {
  try {
    const started = Date.now();
    const dropped = await withAdmin(url, (c) => dropMarkedDatabases(c, workerPattern(base)));
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    log(`dropped worker databases in ${secs} s: ${dropped.join(', ') || 'none'}`);
  } catch {
    /* the next run on this base, or the stale sweep, removes them */
  }
}

/** True while a process with this id runs (EPERM: it runs, but belongs to someone else). */
function alive(id: number): boolean {
  try {
    process.kill(id, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM';
  }
}

/**
 * Every 15 s during the run, drops this run's worker databases whose process has ended (an isolated file's process, a
 * recycled worker), so a run holds about one per live worker instead of one per isolated file until the teardown. An
 * ended process holds no connection, so no running file loses data. Errors are ignored: the teardown drops the rest.
 */
function sweepEndedWorkers(url: string, base: string): () => Promise<void> {
  const re = new RegExp(`^${base}_w\\d{1,3}p(\\d{1,10})$`);
  let busy: Promise<void> | null = null;
  const sweep = async (): Promise<void> => {
    await withAdmin(url, async (c) => {
      const rows = await c.query<{ datname: string; d: string | null }>(
        `SELECT datname, shobj_description(oid, 'pg_database') AS d FROM pg_database`,
      );
      for (const r of rows.rows) {
        const owner = Number(re.exec(r.datname)?.[1]);
        if (!owner || alive(owner) || !r.d?.startsWith(RUN_MARK)) continue;
        await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(r.datname)} WITH (FORCE)`).catch(() => undefined);
      }
    }).catch(() => undefined);
  };
  const timer = setInterval(() => {
    busy ??= sweep().finally(() => {
      busy = null;
    });
  }, 15_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await busy;
  };
}

const log = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

export default async function setup() {
  const url = process.env.DATABASE_URL ?? '';
  const m = /\/(aom_test(?:_[a-z0-9]+)?)$/.exec(url);
  if (!m) throw new Error(`refusing to run tests against ${url}`);
  const dbName = m[1] as string;
  const runId = process.env.AOM_TEST_RUN_ID;
  const perRun = !!runId && dbName === `aom_test_${runId}`;
  // Without a run id (a developer, the regression run) a failure here is left to migrate(), which names it.
  const created = perRun
    ? await ensureDatabase(url, dbName, true)
    : await ensureDatabase(url, dbName, false).catch(() => false);
  await migrate(url);
  await prepareWorkerDatabases(url, dbName);
  const stopSweep = sweepEndedWorkers(url, dbName);

  // One temp root per run: the test workers (forked after this) inherit TMPDIR, so every tmpdir() dir a test makes lands
  // here and goes at the end of the run, also when tests fail or the run is interrupted. AOM_AGENT_TMP_ROOT does the same
  // for the agent temp dirs of the runners the simulation tests start (they would go to /tmp otherwise).
  const base = tmpdir();
  const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  sweepStaleRoots(base);
  const root = mkdtempSync(join(base, ROOT_PREFIX));
  for (const k of VARS) process.env[k] = root;
  // vitest exits on SIGINT/SIGTERM with process.exit() and skips the teardown below
  const onExit = () => removeTree(root);
  process.once('exit', onExit);
  return async () => {
    await stopSweep();
    process.off('exit', onExit);
    removeTree(root);
    // A killed run (SIGTERM, a timeout) skips this: its marked databases go with a later run's sweep.
    await dropWorkerDatabases(url, dbName);
    if (created) await dropRunDatabase(url, dbName);
    for (const k of VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}
