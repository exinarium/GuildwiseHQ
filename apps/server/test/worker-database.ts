// Runs in the worker before every test file: each vitest worker has a database of its own, <base>_w<VITEST_POOL_ID>, cloned
// from the run's migrated database (the template). No two workers that run at the same time share a pool id, so no two
// ever write to the same database. The global setup drops the worker databases at the end of the run, and leftovers of a
// killed run at the start of the next one.
import {
  createRunDatabase,
  RUN_MARK,
  withAdmin,
  workerDatabaseName,
  workerDatabaseUrl,
} from './helpers/run-database.ts';

/** Serializes the clones of all workers of all runs on the test server (each takes well under a second). */
const CLONE_LOCK = 504_000_001;
const MEMO = Symbol.for('aom.test.workerDatabase');

type Memo = { url: string };

async function ensureWorkerDatabase(baseUrl: string, poolId: string): Promise<void> {
  const base = new URL(baseUrl).pathname.replace(/^\//, '');
  const name = workerDatabaseName(base, poolId);
  const url = workerDatabaseUrl(baseUrl, poolId);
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
        // This process has not connected yet, and no other worker running now has this pool id: a connection left on the
        // database belongs to the previous file's process, which may still be shutting down (an isolated file gets a
        // fresh process). End it, so its late writes cannot deadlock or dirty this file's data.
        const ended = await c.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [name],
        );
        if (ended.rowCount) how = `reused, ended ${ended.rowCount} connection(s) of the previous process`;
        return;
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
  if (how.startsWith('created and migrated')) {
    const { migrate } = await import('../src/db/migrate.ts');
    await migrate(url);
  }
  process.stdout.write(`worker ${poolId} uses database ${name} (${how})\n`);
}

const baseUrl = process.env.AOM_TEST_BASE_DB_URL;
if (!baseUrl)
  throw new Error('AOM_TEST_BASE_DB_URL is not set: run the server tests through vitest.config.ts');
const poolId = process.env.VITEST_POOL_ID ?? '1';
const g = globalThis as unknown as Record<symbol, Memo | undefined>;
const memo = g[MEMO];
if (memo) {
  process.env.DATABASE_URL = memo.url;
} else {
  await ensureWorkerDatabase(baseUrl, poolId);
  const url = workerDatabaseUrl(baseUrl, poolId);
  g[MEMO] = { url };
  process.env.DATABASE_URL = url;
}
