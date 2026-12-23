// Shared by the server test global setup and the E2E harness. Keep it erasable-only TypeScript (no enums, namespaces or
// parameter properties: e2e loads it with Node's type stripping) and import only pg and node built-ins.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import pg from 'pg';

/** The comment that marks a database a test run created for itself: only these are ever swept. */
export const RUN_MARK = 'aom-test-run ';
/** A marked database this old belongs to a run that was killed before its teardown. */
export const STALE_MS = 12 * 3600_000;
export const RUN_ID_RE = /^[a-z0-9]{1,40}$/;
const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** The same server's maintenance database, for CREATE and DROP DATABASE. */
export function adminUrl(url: string): string {
  const u = new URL(url);
  u.pathname = '/postgres';
  return u.toString();
}

export async function withAdmin<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl(url) });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => undefined);
  }
}

/** The E2E run's database: aom_e2e_<run id>, else aom_e2e_w<12 hex of the worktree path>. */
export function e2eDatabaseName(o: { runId?: string | undefined; root: string }): {
  name: string;
  source: 'run id' | 'worktree';
} {
  if (o.runId && RUN_ID_RE.test(o.runId)) return { name: `aom_e2e_${o.runId}`, source: 'run id' };
  const h = createHash('sha256').update(o.root).digest('hex').slice(0, 12);
  return { name: `aom_e2e_w${h}`, source: 'worktree' };
}

/** Pure: the marked databases the sweep drops (name matches, not ours, marker time valid and older than staleMs). */
export function staleRunDatabases(
  rows: ReadonlyArray<{ datname: string; description: string }>,
  o: { pattern: RegExp; keep: string; now: number; staleMs?: number },
): string[] {
  const staleMs = o.staleMs ?? STALE_MS;
  const out: string[] = [];
  for (const row of rows) {
    if (!row.description.startsWith(RUN_MARK)) continue;
    if (!o.pattern.test(row.datname) || row.datname === o.keep) continue;
    const at = Date.parse(row.description.slice(RUN_MARK.length));
    if (Number.isNaN(at) || o.now - at < staleMs) continue;
    out.push(row.datname);
  }
  return out;
}

/** Drops the stale marked databases (errors ignored). Returns the names it tried to drop. */
export async function sweepStaleRunDatabases(
  c: pg.Client,
  o: { pattern: RegExp; keep: string; staleMs?: number },
): Promise<string[]> {
  const rows = await c.query<{ datname: string; description: string }>(
    `SELECT d.datname, s.description FROM pg_database d JOIN pg_shdescription s ON s.objoid = d.oid
       WHERE s.classoid = 'pg_database'::regclass AND s.description LIKE $1`,
    [`${RUN_MARK}%`],
  );
  const names = staleRunDatabases(rows.rows, { ...o, now: Date.now() });
  for (const n of names) {
    await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(n)} WITH (FORCE)`).catch(() => undefined);
  }
  return names;
}

/**
 * CREATE DATABASE + marker comment. When it exists (42P04): with replaceMarked, a marked one (our own leftover) is dropped
 * and created again and an unmarked one makes this throw (never dropped); without replaceMarked it is left as it is and
 * false is returned. Returns true when this call created and marked the database.
 */
export async function createRunDatabase(
  c: pg.Client,
  name: string,
  o: { replaceMarked: boolean; template?: string },
): Promise<boolean> {
  if (!NAME_RE.test(name))
    throw new Error(`refusing a database name that is not a plain identifier: ${name}`);
  if (o.template !== undefined && !NAME_RE.test(o.template))
    throw new Error(`refusing a template name that is not a plain identifier: ${o.template}`);
  const from = o.template === undefined ? '' : ` TEMPLATE ${quoteIdent(o.template)}`;
  const create = () => c.query(`CREATE DATABASE ${quoteIdent(name)}${from}`);
  try {
    await create();
  } catch (err) {
    if ((err as { code?: string }).code !== '42P04') throw err;
    if (!o.replaceMarked) return false;
    const r = await c.query<{ d: string | null }>(
      `SELECT shobj_description(oid, 'pg_database') AS d FROM pg_database WHERE datname = $1`,
      [name],
    );
    if (!r.rows[0]?.d?.startsWith(RUN_MARK)) {
      throw new Error(
        `database ${name} exists and was not created by the test harness: drop it by hand or pin another database with AOM_E2E_DB`,
      );
    }
    await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
    await create();
  }
  await c.query(`COMMENT ON DATABASE ${quoteIdent(name)} IS '${RUN_MARK}${new Date().toISOString()}'`);
  return true;
}

/** A marked worker database this old, with nobody connected, belongs to a run that was killed. */
export const WORKER_STALE_MS = 2 * 3600_000;

/**
 * The database of one vitest worker process: <base>_w<pool id>p<pid>. test/worker-database.ts always passes the pid: vitest
 * 4.1 can give one pool id to two live processes (shared or isolated), so only the process id makes it private. Without a
 * pid the name is <base>_w<pool id>.
 */
export function workerDatabaseName(base: string, poolId: string, pid?: number): string {
  if (!/^\d{1,3}$/.test(poolId)) throw new Error(`not a vitest pool id: ${poolId}`);
  if (pid !== undefined && !(Number.isInteger(pid) && pid > 0 && pid < 1e10))
    throw new Error(`not a process id: ${pid}`);
  const name = pid === undefined ? `${base}_w${poolId}` : `${base}_w${poolId}p${pid}`;
  if (!NAME_RE.test(name))
    throw new Error(`refusing a database name that is not a plain identifier: ${name}`);
  return name;
}

/** The base test URL with the database replaced by the worker's own (host, user and options stay). */
export function workerDatabaseUrl(baseUrl: string, poolId: string, pid?: number): string {
  const u = new URL(baseUrl);
  u.pathname = `/${workerDatabaseName(u.pathname.replace(/^\//, ''), poolId, pid)}`;
  return u.toString();
}

/** Escapes a database name for a regular expression (names are plain identifiers, so only safety). */
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The worker databases of one base: <base>_w1 … <base>_w999, and the per-process ones <base>_w<N>p<pid>. */
export const workerPattern = (base: string): RegExp =>
  new RegExp(`^${escapeRe(base)}_w\\d{1,3}(p\\d{1,10})?$`);

/** The worker databases of any base (for the sweep of other runs' leftovers). */
export const ANY_WORKER_PATTERN = /^aom_test(_[a-z0-9]+)?_w\d{1,3}(p\d{1,10})?$/;

async function databaseMarks(c: pg.Client): Promise<{ datname: string; description: string | null }[]> {
  const r = await c.query<{ datname: string; description: string | null }>(
    `SELECT datname, shobj_description(oid, 'pg_database') AS description FROM pg_database`,
  );
  return r.rows;
}

/**
 * Drops every marked database whose name matches (any age), WITH (FORCE). An unmarked one with such a name was made by
 * hand: this throws and drops nothing. Returns the dropped names.
 */
export async function dropMarkedDatabases(c: pg.Client, pattern: RegExp): Promise<string[]> {
  const rows = (await databaseMarks(c)).filter((r) => pattern.test(r.datname));
  const unmarked = rows.filter((r) => !r.description?.startsWith(RUN_MARK)).map((r) => r.datname);
  if (unmarked.length) {
    throw new Error(
      `database ${unmarked.join(', ')} was not created by the test harness: drop it by hand or pick another test database`,
    );
  }
  const out: string[] = [];
  for (const r of rows) {
    await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(r.datname)} WITH (FORCE)`);
    out.push(r.datname);
  }
  return out;
}

/**
 * Drops marked worker databases of other runs: name matches, not starting with keepPrefix, marker older than staleMs and
 * no session connected (a long but live run keeps its databases). Errors ignored. Returns the names it tried to drop.
 */
export async function sweepStaleWorkerDatabases(
  c: pg.Client,
  o: { pattern: RegExp; keepPrefix: string; staleMs?: number },
): Promise<string[]> {
  const rows = await c.query<{ datname: string; description: string }>(
    `SELECT d.datname, s.description FROM pg_database d JOIN pg_shdescription s ON s.objoid = d.oid
       WHERE s.classoid = 'pg_database'::regclass AND s.description LIKE $1
         AND NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname)`,
    [`${RUN_MARK}%`],
  );
  const names = staleRunDatabases(
    rows.rows.filter((r) => !r.datname.startsWith(o.keepPrefix)),
    { pattern: o.pattern, keep: '', now: Date.now(), staleMs: o.staleMs ?? WORKER_STALE_MS },
  );
  for (const n of names) {
    await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(n)} WITH (FORCE)`).catch(() => undefined);
  }
  return names;
}

/** Teardown: DROP DATABASE IF EXISTS … WITH (FORCE); errors swallowed (a later sweep removes it). */
export async function dropRunDatabase(url: string, name: string): Promise<void> {
  try {
    await withAdmin(url, (c) => c.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`));
  } catch {
    /* a later run's stale sweep removes it */
  }
}

/** A free loopback port, picked synchronously through a child process (NODE_OPTIONS cleared). */
export function freeLoopbackPortSync(): number {
  const code =
    "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close()})";
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const out = execFileSync(process.execPath, ['-e', code], {
        env: { ...process.env, NODE_OPTIONS: '' },
        encoding: 'utf8',
        timeout: 10_000,
      });
      const port = Number(out.trim());
      if (Number.isInteger(port) && port > 0) return port;
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`could not pick a free port (pin one with AOM_E2E_PORT): ${String(last)}`);
}
