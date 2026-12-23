// Runs in the worker before every test file: each vitest worker process has a database of its own,
// <base>_w<VITEST_POOL_ID>p<pid>, cloned from the run's migrated database (the template). The process id, not the pool id,
// keeps workers apart: vitest 4.1 was seen giving one pool id to two live workers. A shared worker (isolate: false) keeps
// its database for all its files; an isolated file's process has one for that file. The global setup drops the
// databases of ended processes during the run, the rest at the end, and leftovers of a killed run at the next start.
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

async function ensureWorkerDatabase(baseUrl: string, poolId: string, pid: number): Promise<string> {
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

const baseUrl = process.env.AOM_TEST_BASE_DB_URL;
if (!baseUrl)
  throw new Error('AOM_TEST_BASE_DB_URL is not set: run the server tests through vitest.config.ts');
const poolId = process.env.VITEST_POOL_ID ?? '1';
// Always per process: vitest 4.1 was seen giving one pool id to two live workers (isolated ones, and shared ones once a
// sequential group ran first), so the pool id alone does not keep two workers apart.
const pid = process.pid;
const g = globalThis as unknown as Record<symbol, Memo | undefined>;
const memo = g[MEMO];
if (memo) {
  process.env.DATABASE_URL = memo.url;
} else {
  const url = await ensureWorkerDatabase(baseUrl, poolId, pid);
  g[MEMO] = { url };
  process.env.DATABASE_URL = url;
}
