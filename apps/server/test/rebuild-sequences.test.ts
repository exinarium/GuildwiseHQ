import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../src/db/pool.ts';
import { ownedSequences, rebuildProjections, SAVED } from '../src/projections/rebuild.ts';
import { closeAdminPool, inRolledBackTransaction, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const savedTables = () => [...SAVED, ...w.t.app.ctx.store.extraSaved].map((s) => s.table);
const rebuild = () => rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);

interface Seq {
  table: string;
  column: string;
  sequence: string;
}

/** Independent discovery of the sequences of saved tables: pg_get_serial_sequence on every column (serial and identity). */
async function discover(db?: pg.PoolClient): Promise<Seq[]> {
  const sql = `SELECT table_name AS "table", column_name AS "column",
                      pg_get_serial_sequence(format('%I', table_name), column_name)::regclass::text AS sequence
                 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = ANY($1)
                  AND pg_get_serial_sequence(format('%I', table_name), column_name) IS NOT NULL
                ORDER BY 1, 2`;
  return db ? (await db.query<Seq>(sql, [savedTables()])).rows : q<Seq>(sql, [savedTables()]);
}

type Run = (sql: string, p?: unknown[]) => Promise<Array<Record<string, any>>>;
const viaPool: Run = (sql, p) => q(sql, p);
const viaClient =
  (db: pg.PoolClient): Run =>
  async (sql, p) =>
    (await db.query(sql, p)).rows;

/** The value the next nextval() would return, without consuming it. */
async function nextValue(run: Run, sequence: string): Promise<bigint> {
  const st = (await run(`SELECT last_value::text AS last, is_called AS called FROM ${sequence}`))[0]!;
  const inc = (
    await run(`SELECT seqincrement::text AS i FROM pg_sequence WHERE seqrelid = '${sequence}'::regclass`)
  )[0]!;
  return st.called ? BigInt(st.last) + BigInt(inc.i) : BigInt(st.last);
}

const maxId = async (run: Run, s: Seq): Promise<bigint> =>
  BigInt((await run(`SELECT COALESCE(max("${s.column}"), 0)::text AS m FROM "${s.table}"`))[0]!.m);

const snapshot = async (run: Run, s: Seq) =>
  run(`SELECT to_jsonb(t) AS r FROM "${s.table}" t ORDER BY "${s.column}"`);

// ---- generic row filler: inserts rows without the sequence column, values chosen from the catalogue ----

const rnd = () => randomBytes(4).toString('hex');

/** A SQL expression for a value of `type` (format_type text); `hint` is the first literal of a CHECK list, if any. */
function valueFor(table: string, col: string, type: string, hint: string | undefined): string {
  if (hint !== undefined) return `'${hint}'`;
  if (type.endsWith('[]')) return `ARRAY[${valueFor(table, col, type.slice(0, -2), undefined)}]::${type}`;
  if (type === 'uuid') return 'gen_random_uuid()';
  if (type === 'text' || type.startsWith('character')) return `'fill-${table}-${col}-${rnd()}'`;
  if (/^(smallint|integer|bigint|numeric)/.test(type)) return '1';
  if (type === 'boolean') return 'false';
  if (type.startsWith('timestamp') || type === 'date') return 'now()';
  if (type === 'jsonb' || type === 'json') return `'{}'`;
  if (type === 'inet') return `'127.0.0.1'`;
  if (type === 'bytea') return `'\\x00'`;
  throw new Error(`cannot fill ${table}.${col}: no rule for type ${type}`);
}

async function fill(run: Run, table: string, n: number): Promise<void> {
  const cols = await run(
    `SELECT a.attnum, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, t.typtype AS kind,
            (SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = a.atttypid ORDER BY e.enumsortorder LIMIT 1) AS first_label,
            (SELECT k.confrelid::regclass::text FROM pg_constraint k
              WHERE k.conrelid = a.attrelid AND k.contype = 'f' AND k.conkey = ARRAY[a.attnum]) AS ref_table,
            (SELECT r.attname FROM pg_constraint k JOIN pg_attribute r ON r.attrelid = k.confrelid AND r.attnum = k.confkey[1]
              WHERE k.conrelid = a.attrelid AND k.contype = 'f' AND k.conkey = ARRAY[a.attnum]) AS ref_col,
            (SELECT pg_get_constraintdef(k.oid) FROM pg_constraint k
              WHERE k.conrelid = a.attrelid AND k.contype = 'c' AND k.conkey = ARRAY[a.attnum] LIMIT 1) AS check_def
       FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attnotnull AND NOT a.atthasdef AND a.attidentity = '' AND a.attgenerated = ''
      ORDER BY a.attnum`,
    [table],
  );
  for (let i = 0; i < n; i++) {
    const names: string[] = [];
    const values: string[] = [];
    for (const c of cols) {
      names.push(`"${c.name}"`);
      if (c.ref_table) {
        // a single-column foreign key: an existing parent row, or one freshly filled when the parent is a saved table
        let parent = await run(`SELECT "${c.ref_col}"::text AS v FROM ${c.ref_table} LIMIT 1`);
        if (parent.length === 0) {
          if (!savedTables().includes(c.ref_table))
            throw new Error(`cannot fill ${table}.${c.name}: ${c.ref_table} is empty`);
          await fill(run, c.ref_table, 1);
          parent = await run(`SELECT "${c.ref_col}"::text AS v FROM ${c.ref_table} LIMIT 1`);
        }
        values.push(`'${parent[0]!.v}'::${c.type}`);
        continue;
      }
      if (c.kind === 'e') {
        values.push(`'${c.first_label}'`);
        continue;
      }
      // a CHECK with a literal list (col IN ('a','b') / = ANY (ARRAY['a'::text, ...])): its first literal
      const hint = c.check_def ? /'([^']*)'::text|'([^']*)'/.exec(c.check_def)?.[1] : undefined;
      values.push(valueFor(table, c.name, c.type, hint));
    }
    await run(
      names.length
        ? `INSERT INTO "${table}" (${names.join(', ')}) VALUES (${values.join(', ')})`
        : `INSERT INTO "${table}" DEFAULT VALUES`,
    );
  }
}

/** Empties the discovered tables, children before parents (reverse of the order in which a fill creates them). */
async function emptyAll(seqs: Seq[]) {
  for (const s of [...seqs].reverse()) await q(`DELETE FROM "${s.table}"`).catch(() => undefined);
  for (const s of seqs) await q(`DELETE FROM "${s.table}"`);
}

/** Each discovered table gets one new row without an explicit id; the new id must be past the previous maximum. */
async function insertOneEach(seqs: Seq[]) {
  for (const s of seqs) {
    const before = await maxId(viaPool, s);
    await fill(viaPool, s.table, 1);
    expect(await maxId(viaPool, s)).toBeGreaterThan(before);
  }
}

describe('projections:rebuild keeps the id sequences of saved tables', () => {
  it('discovers the same sequences as the rebuild', async () => {
    const seqs = await discover();
    expect(seqs.length).toBeGreaterThan(0);
    // sanity only: the tables known today; nothing else in this file is keyed by a table name
    expect(seqs.map((s) => s.table)).toEqual(expect.arrayContaining(['org_api_log', 'api_webhook_attempts']));
    const owned = await ownedSequences(w.t.app.ctx.pool, savedTables());
    expect(owned.map(({ table, column, sequence }) => ({ table, column, sequence }))).toEqual(seqs);
  });

  it('empty saved tables: the rebuild succeeds and inserts work', async () => {
    const seqs = await discover();
    await emptyAll(seqs);
    await rebuild();
    await insertOneEach(seqs);
  });

  it('filled saved tables: rows kept, next value past MAX(id), inserts work', async () => {
    const seqs = await discover();
    await emptyAll(seqs);
    for (const s of seqs) await fill(viaPool, s.table, 5);
    const before = new Map<string, { snap: unknown; max: bigint }>();
    for (const s of seqs) {
      const max = await maxId(viaPool, s);
      expect(max).toBeGreaterThanOrEqual(5n);
      before.set(s.table, { snap: await snapshot(viaPool, s), max });
    }
    await rebuild();
    for (const s of seqs) {
      const b = before.get(s.table)!;
      expect(await snapshot(viaPool, s)).toEqual(b.snap);
      expect(await nextValue(viaPool, s.sequence)).toBeGreaterThan(b.max);
    }
    await insertOneEach(seqs);
  });

  it('twice in a row: inserts still work and no sequence moves backwards', async () => {
    const seqs = await discover();
    for (const s of seqs) await fill(viaPool, s.table, 2);
    const nexts = await Promise.all(seqs.map((s) => nextValue(viaPool, s.sequence)));
    await rebuild();
    await rebuild();
    for (const [i, s] of seqs.entries())
      expect(await nextValue(viaPool, s.sequence)).toBeGreaterThanOrEqual(nexts[i]!);
    await insertOneEach(seqs);
  });

  it('never hands out an id below where the sequence stood before the rebuild', async () => {
    const s = (await discover())[0]!;
    await fill(viaPool, s.table, 3);
    const next = await nextValue(viaPool, s.sequence);
    await q(`DELETE FROM "${s.table}" WHERE "${s.column}" = (SELECT max("${s.column}") FROM "${s.table}")`);
    await rebuild();
    expect(await nextValue(viaPool, s.sequence)).toBeGreaterThanOrEqual(next);
  });

  it('a rolled back rebuild leaves the sequences alone', async () => {
    const seqs = await discover();
    await inRolledBackTransaction(async (db) => {
      const run = viaClient(db);
      for (const s of seqs) await fill(run, s.table, 1);
      const before = await Promise.all(seqs.map((s) => nextValue(run, s.sequence)));
      const own = new Set(['BEGIN', 'COMMIT', 'ROLLBACK']);
      const client = {
        query: (sql: string, p?: unknown[]) =>
          own.has(sql) ? Promise.resolve({ rows: [], rowCount: 0 }) : db.query(sql, p),
        release: () => undefined,
      };
      await rebuildProjections({ connect: async () => client } as unknown as Pool, w.t.app.ctx.store);
      for (const [i, s] of seqs.entries())
        expect(await nextValue(run, s.sequence)).toBeGreaterThanOrEqual(before[i]!);
    });
    // after the ROLLBACK the sequences stand where the committed state left them
    for (const s of seqs)
      expect(await nextValue(viaPool, s.sequence)).toBeGreaterThan(await maxId(viaPool, s));
  });
});
