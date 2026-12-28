import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Tx } from '../src/db/tx.ts';
import type { PgEventStore } from '../src/eventstore/pg-event-store.ts';
import type { StoredEvent } from '../src/eventstore/types.ts';
import type { PreservedTable } from '../src/extension.ts';
import { rebuildProjections, restoreKeys, SAVED } from '../src/projections/rebuild.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { fill, type Run } from './helpers/fill-rows.ts';
import { createIntegration, makeBusiness } from './helpers/relay.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  // projection rows the saved tables point at: a card, a relay integration, a storage connection and a vault
  await w.card();
  const r = await w.connectRunner({ capabilities: ['storage:1'] });
  await makeBusiness(w);
  await createIntegration(w);
  await ok(
    w.t.req('POST', '/api/org/storage/connections', {
      cookie: w.owner.cookie,
      body: { kind: 'local', label: 'Folder', workstationId: w.workstationId },
    }),
    201,
  );
  const vault = await ok<any>(
    w.t.req('POST', '/api/vaults', {
      cookie: w.owner.cookie,
      body: { kind: 'org', remoteUrl: 'git@x.test:o.git' },
    }),
    201,
  );
  r.send('vault.status', { vaultId: vault.id, lastPullAt: null, lastPushAt: null, localPath: '/v' });
  await until(async () => (await q('SELECT 1 FROM workstation_vaults')).length > 0, 4000, 'vault.status');
  r.close();
});
afterAll(async () => {
  await q('DROP TABLE IF EXISTS scratch_saved_nokey, scratch_saved_prune');
  await w.t.close();
  await closeAdminPool();
});

/** Every saved table, core and extension: nothing below is keyed by a table name, so a table added later is covered. */
const saved = () => [...SAVED, ...w.t.app.ctx.store.extraSaved];
const viaPool: Run = (sql, p) => q(sql, p);

/**
 * Saved tables whose `restoreWhere` names a parent without a foreign key: the filled row is pointed at a real one.
 * Only for the filler; a new table that the filler cannot make restorable fails the guard with its name.
 */
const toRepo = (t: string) => `UPDATE ${t} SET project_repo_id = (SELECT id FROM project_repos LIMIT 1)`;
const POINT_AT: Record<string, string> = {
  repo_pr_requests: `UPDATE repo_pr_requests SET repo_id = (SELECT id FROM project_repos LIMIT 1),
                       project_id = (SELECT project_id FROM project_repos LIMIT 1)`,
  pr_review_polls: toRepo('pr_review_polls'),
  pr_open_changes: toRepo('pr_open_changes'),
  pr_size_statuses: toRepo('pr_size_statuses'),
  pr_size_status_repos: toRepo('pr_size_status_repos'),
  integration_requests: 'UPDATE integration_requests SET user_id = (SELECT id FROM users LIMIT 1)',
  storage_requests: 'UPDATE storage_requests SET user_id = (SELECT id FROM users LIMIT 1)',
};

/** The store the rebuild uses, with other saved tables and a projector hook after every event. */
function storeWith(
  o: { extraSaved?: PreservedTable[]; after?: (tx: Tx, e: StoredEvent) => Promise<void> } = {},
): PgEventStore {
  const real = w.t.app.ctx.store;
  return {
    extraSaved: o.extraSaved ?? real.extraSaved,
    readAll: (after: bigint, n: number) => real.readAll(after, n),
    project: async (tx: Tx, e: StoredEvent) => {
      await real.project(tx, e);
      await o.after?.(tx, e);
    },
  } as unknown as PgEventStore;
}

/** The rows of `table` that the restore keeps (they pass `restoreWhere`), every column, in primary-key order. */
async function restorable(table: string, where: string, order: string) {
  return (await q(`SELECT to_jsonb(t) AS r FROM ${table} t WHERE ${where} ORDER BY ${order}`)).map(
    (x) => x.r,
  );
}

/** Changes one non-key column of every row, where one can be changed without breaking a constraint. */
async function changeOneColumn(tx: Tx, table: string, columns: string[]): Promise<boolean> {
  const types = await q<{ name: string; type: string }>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attname = ANY($2::text[])`,
    [table, columns],
  );
  for (const c of types) {
    const to =
      c.type === 'text'
        ? `'replayed'`
        : c.type === 'boolean'
          ? `NOT "${c.name}"`
          : c.type.startsWith('timestamp')
            ? `'1970-01-01'`
            : null;
    if (!to) continue;
    await tx.query('SAVEPOINT guard_change');
    try {
      const n = await tx.query(`UPDATE ${table} SET "${c.name}" = ${to}`);
      await tx.query('RELEASE SAVEPOINT guard_change');
      if ((n.rowCount ?? 0) > 0) return true;
    } catch {
      await tx.query('ROLLBACK TO SAVEPOINT guard_change');
    }
  }
  return false;
}

describe('projections:rebuild: a projector that writes a saved table during the replay', () => {
  it('every saved table has a primary key the restore can upsert on', async () => {
    const tables = saved().map((s) => s.table);
    const keys = await restoreKeys(w.t.app.ctx.pool, tables);
    expect(tables.filter((t) => !keys.has(t))).toEqual([]);
    for (const k of keys.values()) expect(k.keyColumns.length).toBeGreaterThan(0);
  });

  it('every saved table: the saved row wins over a replayed row with the same key, in every column', async () => {
    const tables = saved().map((s) => s.table);
    const keys = await restoreKeys(w.t.app.ctx.pool, tables);
    const order = (t: string) =>
      keys
        .get(t)!
        .keyColumns.map((c) => `"${c}"`)
        .join(', ');
    // at least one restorable row in every saved table: from the world, else filled from the catalogue
    const unseeded: string[] = [];
    for (const s of saved()) {
      if ((await restorable(s.table, s.restoreWhere, order(s.table))).length > 0) continue;
      try {
        await fill(viaPool, s.table, 1, tables);
        if (POINT_AT[s.table]) await q(POINT_AT[s.table]!);
      } catch (e) {
        unseeded.push(`${s.table}: ${(e as Error).message}`);
        continue;
      }
      if ((await restorable(s.table, s.restoreWhere, order(s.table))).length === 0)
        unseeded.push(`${s.table}: the filled row does not pass restoreWhere`);
    }
    // a saved table this test cannot seed needs an entry in POINT_AT (or a seed above)
    expect(unseeded).toEqual([]);
    const before = new Map<string, unknown[]>();
    for (const s of saved()) before.set(s.table, await restorable(s.table, s.restoreWhere, order(s.table)));

    const last = BigInt((await q('SELECT max(seq)::text AS m FROM events'))[0]!.m);
    const written: string[] = [];
    const changed: string[] = [];
    // after the last event, like a projector: a copy of every restorable saved row (same key), one column changed
    const after = async (tx: Tx, e: StoredEvent) => {
      if (e.seq !== last) return;
      for (const s of saved()) {
        // a table the CASCADE does not reach (no foreign key to a projection) still holds its rows: they collide too
        await tx.query(
          `INSERT INTO ${s.table} SELECT * FROM _save_${s.table} WHERE ${s.restoreWhere} ON CONFLICT DO NOTHING`,
        );
        const k = order(s.table);
        const present = await tx.query(
          `SELECT 1 FROM ${s.table} WHERE (${k}) IN (SELECT ${k} FROM _save_${s.table} WHERE ${s.restoreWhere}) LIMIT 1`,
        );
        if (present.rows.length > 0) written.push(s.table);
        if (await changeOneColumn(tx, s.table, keys.get(s.table)!.columns)) changed.push(s.table);
      }
    };

    const res = await rebuildProjections(w.t.app.ctx.pool, storeWith({ after }));

    expect(written.sort()).toEqual([...tables].sort());
    expect(changed.length).toBeGreaterThan(0);
    expect(changed).toContain('workstation_vaults');
    for (const s of saved()) {
      expect(await restorable(s.table, 'true', order(s.table)), `rows of ${s.table}`).toEqual(
        before.get(s.table),
      );
      const report = res.restore.find((x) => x.table === s.table);
      expect(report?.overwritten, `replayed rows of ${s.table} overwritten`).toBe(
        before.get(s.table)!.length,
      );
    }
  });

  it('a saved table without a primary key is refused before anything changes', async () => {
    await q('CREATE TABLE scratch_saved_nokey (user_id uuid NOT NULL REFERENCES users(id), note text)');
    await q(`INSERT INTO scratch_saved_nokey VALUES ($1, 'keep')`, [w.owner.id]);
    const events = (await q('SELECT count(*)::int AS n FROM events'))[0]!.n;
    const projects = await q('SELECT to_jsonb(p) AS r FROM projects p ORDER BY id');
    const extraSaved = [
      ...w.t.app.ctx.store.extraSaved,
      { table: 'scratch_saved_nokey', restoreWhere: 'user_id IN (SELECT id FROM users)' },
    ];
    await expect(rebuildProjections(w.t.app.ctx.pool, storeWith({ extraSaved }))).rejects.toThrow(
      'projection rebuild cannot restore saved tables without a primary key: scratch_saved_nokey',
    );
    expect((await q('SELECT count(*)::int AS n FROM events'))[0]!.n).toBe(events);
    expect(await q('SELECT to_jsonb(p) AS r FROM projects p ORDER BY id')).toEqual(projects);
    expect(await q('SELECT note FROM scratch_saved_nokey')).toEqual([{ note: 'keep' }]);
    await q('DROP TABLE scratch_saved_nokey');
  });

  it('rows only the replay left whose parent is gone are pruned; restorable rows are kept', async () => {
    // no foreign key: the CASCADE does not empty it, so both rows are still there when the restore runs
    await q('CREATE TABLE scratch_saved_prune (id uuid PRIMARY KEY, user_id uuid NOT NULL, note text)');
    await q(
      `INSERT INTO scratch_saved_prune VALUES (gen_random_uuid(), $1, 'kept'), (gen_random_uuid(), gen_random_uuid(), 'orphan')`,
      [w.owner.id],
    );
    const extraSaved = [
      ...w.t.app.ctx.store.extraSaved,
      { table: 'scratch_saved_prune', restoreWhere: 'user_id IN (SELECT id FROM users)' },
    ];
    const res = await rebuildProjections(w.t.app.ctx.pool, storeWith({ extraSaved }));
    expect(await q('SELECT user_id, note FROM scratch_saved_prune')).toEqual([
      { user_id: w.owner.id, note: 'kept' },
    ]);
    expect(res.restore.find((x) => x.table === 'scratch_saved_prune')).toEqual({
      table: 'scratch_saved_prune',
      overwritten: 1,
      pruned: 1,
    });
    await q('DROP TABLE scratch_saved_prune');
  });
});
