// Runs in the worker before every test file: each vitest worker has a database of its own, cloned from the run's migrated
// database (the template). A shared worker (isolate: false, one long-lived process per pool id) uses <base>_w<VITEST_POOL_ID>.
// A worker that runs a single file (the isolated and sequential projects set AOM_TEST_DB_PER_PROCESS=1) uses
// <base>_w<VITEST_POOL_ID>p<pid>: the pool hands a pool id to the next file's process before the last one has gone (and
// two such processes were seen with the same pool id at once), so only the process id keeps their data apart. The global
// setup drops all of them at the end of the run, and leftovers of a killed run at the start of the next one.
import {
  createRunDatabase,
  quoteIdent,
  RUN_MARK,
  withAdmin,
  workerDatabaseName,
  workerDatabaseUrl,
} from './helpers/run-database.ts';

/** Serializes the clones of all workers of all runs on the test server (each takes well under a second). */
const CLONE_LOCK = 504_000_001;
const MEMO = Symbol.for('aom.test.workerDatabase');

type Memo = { url: string };

async function ensureWorkerDatabase(
  baseUrl: string,
  poolId: string,
  pid: number | undefined,
): Promise<string> {
  const base = new URL(baseUrl).pathname.replace(/^\//, '');
  const name = workerDatabaseName(base, poolId, pid);
  const url = workerDatabaseUrl(baseUrl, poolId, pid);
  let how = 'reused';
  await withAdmin(baseUrl, async (c) => {
    await c.query('SELECT pg_advisory_lock($1)', [CLONE_LOCK]);
    try {
      const exists = await c.query<{ d: string | null }>(
        `SELECT shobj_description(oid, 'pg_database') AS d FROM pg_database WHERE datname = $1`,
        [name],
      );
      if (exists.rowCount) {
        // Only this run's own clone is reused (the global setup dropped older marked ones); never one made by hand.
        if (!exists.rows[0]?.d?.startsWith(RUN_MARK)) {
          throw new Error(
            `database ${name} exists and was not created by the test harness: drop it by hand or pick another test database`,
          );
        }
        if (pid === undefined) return;
        // A per-process database that exists already belongs to an ended process whose id was given out again: start clean.
        await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
      }
      for (let attempt = 0; ; attempt++) {
        try {
          await createRunDatabase(c, name, { replaceMarked: false, template: base });
          how = 'created from template';
          return;
        } catch (err) {
          // 55006: someone is connected to the template database
          if ((err as { code?: string }).code !== '55006') throw err;
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          await createRunDatabase(c, name, { replaceMarked: false });
          how = 'created and migrated (the template was in use)';
          return;
        }
      }
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [CLONE_LOCK]).catch(() => undefined);
    }
  });
  // Migrated after the clone lock is released, on the worker's own database only: the other workers never wait for it,
  // and migrate()'s own advisory lock is per database.
  if (how !== 'reused' && how !== 'created from template') {
    const { migrate } = await import('../src/db/migrate.ts');
    await migrate(url);
  }
  process.stdout.write(`worker ${poolId} uses database ${name} (${how})\n`);
  return url;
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
 * Drops the per-process databases of this run whose process has ended (isolated files that ran before), so a run keeps
 * about one per worker instead of one per isolated file until the teardown. A process that has ended holds no connection,
 * so nothing that runs loses its data. Errors are ignored: the teardown drops whatever is left.
 */
async function dropEndedProcessDatabases(baseUrl: string, own: number): Promise<void> {
  const base = new URL(baseUrl).pathname.replace(/^\//, '');
  const re = new RegExp(`^${base}_w\\d{1,3}p(\\d{1,10})$`);
  await withAdmin(baseUrl, async (c) => {
    const rows = await c.query<{ datname: string; d: string | null }>(
      `SELECT datname, shobj_description(oid, 'pg_database') AS d FROM pg_database WHERE datname LIKE $1`,
      [`${base}\\_w%p%`],
    );
    for (const r of rows.rows) {
      const m = re.exec(r.datname);
      const owner = Number(m?.[1]);
      if (!m || owner === own || alive(owner) || !r.d?.startsWith(RUN_MARK)) continue;
      await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(r.datname)} WITH (FORCE)`).catch(() => undefined);
    }
  }).catch(() => undefined);
}

const baseUrl = process.env.AOM_TEST_BASE_DB_URL;
if (!baseUrl)
  throw new Error('AOM_TEST_BASE_DB_URL is not set: run the server tests through vitest.config.ts');
const poolId = process.env.VITEST_POOL_ID ?? '1';
const pid = process.env.AOM_TEST_DB_PER_PROCESS === '1' ? process.pid : undefined;
const g = globalThis as unknown as Record<symbol, Memo | undefined>;
const memo = g[MEMO];
if (memo) {
  process.env.DATABASE_URL = memo.url;
} else {
  const url = await ensureWorkerDatabase(baseUrl, poolId, pid);
  if (pid !== undefined) await dropEndedProcessDatabases(baseUrl, pid);
  g[MEMO] = { url };
  process.env.DATABASE_URL = url;
}
