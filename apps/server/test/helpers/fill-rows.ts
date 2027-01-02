import { randomBytes } from 'node:crypto';

/** Runs one statement and returns its rows: through the pool or through one client. */
export type Run = (sql: string, p?: unknown[]) => Promise<Array<Record<string, any>>>;

// ---- generic row filler: inserts rows without the sequence column, values chosen from the catalogue ----

const rnd = () => randomBytes(4).toString('hex');

/** A SQL expression for a value of `type` (format_type text); `hint` is the first literal of a CHECK list, if any. */
export function valueFor(table: string, col: string, type: string, hint: string | undefined): string {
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

/**
 * Inserts `n` rows into `table`, filling only the required columns without a default. A single-column foreign key
 * takes an existing parent row; an empty parent is filled first when it is one of `fillable` (else an error).
 */
export async function fill(run: Run, table: string, n: number, fillable: string[]): Promise<void> {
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
        // a single-column foreign key: an existing parent row, or one freshly filled when the parent is fillable
        let parent = await run(`SELECT "${c.ref_col}"::text AS v FROM ${c.ref_table} LIMIT 1`);
        if (parent.length === 0) {
          if (!fillable.includes(c.ref_table))
            throw new Error(`cannot fill ${table}.${c.name}: ${c.ref_table} is empty`);
          await fill(run, c.ref_table, 1, fillable);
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
