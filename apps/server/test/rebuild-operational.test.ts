import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../src/db/pool.ts';
import { rebuildProjections, unsavedCascadeTargets } from '../src/projections/rebuild.ts';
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

const count = async (sql: string, p: unknown[] = []) => Number((await q(sql, p))[0]?.n);

describe('projections:rebuild keeps operational data', () => {
  it('no table that TRUNCATE ... CASCADE would empty is left unsaved', async () => {
    expect(await unsavedCascadeTargets(w.t.app.ctx.pool)).toEqual([]);
  });

  it('reset, API key and cloud workstation rows survive a rebuild', async () => {
    const uid = w.owner.id;
    const org = (await q('SELECT org_id FROM org_members WHERE user_id = $1 LIMIT 1', [uid]))[0]
      ?.org_id as string;
    expect(org).toBeTruthy();

    await q(
      `INSERT INTO password_resets (user_id, requested_by, token_hash, created_at, expires_at)
       VALUES ($1, $1, 'h-pr', now(), now() + interval '1 day')`,
      [uid],
    );
    await q(
      `INSERT INTO blog_api_keys (id, name, prefix, key_hash, scopes, created_at)
       VALUES (gen_random_uuid(), 'k', 'gw_', 'h-key', ARRAY['posts:write'], now())`,
    );
    await q(
      `INSERT INTO cloud_workstations (org_id, user_id, provider, name, config, created_at, updated_at)
       VALUES ($1, $2, 'ssh', 'vps', '{}', now(), now())`,
      [org, uid],
    );

    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);

    expect(
      await count(`SELECT count(*) n FROM password_resets WHERE user_id = $1 AND token_hash = 'h-pr'`, [uid]),
    ).toBe(1);
    expect(await count(`SELECT count(*) n FROM blog_api_keys WHERE key_hash = 'h-key'`)).toBe(1);
    expect(
      await count(`SELECT count(*) n FROM cloud_workstations WHERE org_id = $1 AND name = 'vps'`, [org]),
    ).toBe(1);
  });

  it('refuses a rebuild that would empty an unsaved operational table, and empties nothing', async () => {
    // Everything happens in one rolled-back transaction; only `db` is used inside, since the probe's foreign key holds a
    // lock on users until the rollback.
    await inRolledBackTransaction(async (db) => {
      await db.query('CREATE TABLE rebuild_guard_probe (user_id uuid NOT NULL REFERENCES users(id))');
      await db.query('INSERT INTO rebuild_guard_probe SELECT id FROM users LIMIT 1');
      expect(await unsavedCascadeTargets(db)).toEqual(['rebuild_guard_probe']);
      // saved by an extension: no longer a target
      expect(
        await unsavedCascadeTargets(db, [{ table: 'rebuild_guard_probe', restoreWhere: 'true' }]),
      ).toEqual([]);
      // withTx's BEGIN/COMMIT/ROLLBACK become no-ops: everything stays inside the rolled-back transaction
      const own = new Set(['BEGIN', 'COMMIT', 'ROLLBACK']);
      const client = {
        query: (sql: string, p?: unknown[]) =>
          own.has(sql) ? Promise.resolve({ rows: [], rowCount: 0 }) : db.query(sql, p),
        release: () => undefined,
      };
      const pool = { connect: async () => client } as unknown as Pool;
      await expect(rebuildProjections(pool, w.t.app.ctx.store)).rejects.toThrow(
        /would empty operational tables that are not saved: rebuild_guard_probe /,
      );
      const n = await db.query<{ n: string }>('SELECT count(*) n FROM rebuild_guard_probe');
      expect(Number(n.rows[0]?.n)).toBe(1); // nothing was truncated
    });
  });
});
