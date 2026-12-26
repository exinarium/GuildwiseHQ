import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storeSafetyState } from '../src/commands/safety.ts';
import type { Pool } from '../src/db/pool.ts';
import { EndpointLoad } from '../src/dispatcher/endpoint-load.ts';
import { rebuildProjections, unsavedCascadeTargets } from '../src/projections/rebuild.ts';
import { closeAdminPool, inRolledBackTransaction, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const SAFETY_STATE = {
  preset: 'strict',
  choiceOpen: false,
  canChange: 'passkey',
  settings: [{ id: 'profile', value: 'Strict' }],
  switches: {
    devopsRequests: 'ask',
    deploy: 'ask',
    devopsInstall: false,
    toolInstall: false,
    hygiene: 'run',
    ceilingDocker: true,
    containerEgress: false,
  },
};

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

  it('2.0 operational rows and the reported safety settings survive a rebuild', async () => {
    const uid = w.owner.id;
    const ws = w.workstationId;
    const org = (await q('SELECT org_id FROM org_members WHERE user_id = $1 LIMIT 1', [uid]))[0]
      ?.org_id as string;
    expect(org).toBeTruthy();

    // workstation_safety_requests (3053): one still waiting, one the computer refused
    await q(
      `INSERT INTO workstation_safety_requests (id, workstation_id, requested_by, change, command_id, status)
       VALUES (gen_random_uuid(), $1, $2, '{"preset":"strict"}', gen_random_uuid(), 'sent')`,
      [ws, uid],
    );
    await q(
      `INSERT INTO workstation_safety_requests (id, workstation_id, requested_by, change, command_id, status, reason, decided_at)
       VALUES (gen_random_uuid(), $1, $2, '{"preset":"open"}', gen_random_uuid(), 'refused', 'not approved', now())`,
      [ws, uid],
    );
    // workstations.safety_state (3053), through its real writer
    await storeSafetyState(w.t.app.ctx, ws, SAFETY_STATE);
    // repo_inspections (3052)
    await q(
      `INSERT INTO repo_inspections (id, org_id, user_id, workstation_id, source_kind, repo_name, state)
       VALUES (gen_random_uuid(), $1, $2, $3, 'git', 'rebuild-insp', 'done')`,
      [org, uid, ws],
    );
    // copy_addresses, copy_access_grants, copy_sessions (3053)
    const address = (
      await q(
        `INSERT INTO copy_addresses (id, org_id, project_id, kind, label, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, 'starter', 'rebuild-copy-label', now(), now()) RETURNING id`,
        [org, w.projectId],
      )
    )[0]?.id as string;
    await q(
      `INSERT INTO copy_access_grants (code_hash, address_id, user_id, session_id, path, expires_at)
       VALUES ('rebuild-grant', $1, $2, 's1', '/', now() + interval '1 hour')`,
      [address, uid],
    );
    await q(
      `INSERT INTO copy_sessions (token_hash, address_id, user_id, app_session_id, created_at, expires_at)
       VALUES ('rebuild-session', $1, $2, 's1', now(), now() + interval '1 day')`,
      [address, uid],
    );
    // installer_sessions with the 3050 columns (desktop channel, organization, fallback code)
    const code = (
      await q(
        `INSERT INTO pairing_codes (id, user_id, code_hash, expires_at, created_at)
         VALUES (gen_random_uuid(), $1, 'rebuild-fallback-code', now() + interval '10 minutes', now()) RETURNING id`,
        [uid],
      )
    )[0]?.id as string;
    await q(
      `INSERT INTO installer_sessions (id, user_id, token_hash, os, created_at, expires_at, channel, fallback_code_id, org_id)
       VALUES (gen_random_uuid(), $1, 'rebuild-installer', 'linux', now(), now() + interval '1 hour', 'desktop', $2, $3)`,
      [uid, code, org],
    );

    const snapshot = async () => ({
      safety: await q(
        `SELECT id, command_id, status, reason, change FROM workstation_safety_requests WHERE workstation_id = $1 ORDER BY id`,
        [ws],
      ),
      state: (await q('SELECT safety_state FROM workstations WHERE id = $1', [ws]))[0]?.safety_state,
      inspections: await q(
        `SELECT id, state FROM repo_inspections WHERE repo_name = 'rebuild-insp' ORDER BY id`,
      ),
      addresses: await q(`SELECT id, label FROM copy_addresses WHERE id = $1`, [address]),
      grants: await q(`SELECT code_hash FROM copy_access_grants WHERE address_id = $1`, [address]),
      sessions: await q(`SELECT token_hash FROM copy_sessions WHERE address_id = $1`, [address]),
      installer: await q(
        `SELECT id, channel, fallback_code_id, org_id FROM installer_sessions WHERE token_hash = 'rebuild-installer'`,
      ),
    });
    const before = await snapshot();
    expect(before.safety).toHaveLength(2);
    expect(before.state).toEqual(SAFETY_STATE);
    expect(before.inspections).toHaveLength(1);
    expect(before.addresses).toHaveLength(1);
    expect(before.grants).toHaveLength(1);
    expect(before.sessions).toHaveLength(1);
    expect(before.installer).toHaveLength(1);

    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);

    expect(await snapshot()).toEqual(before);
    // a second rebuild neither loses nor duplicates rows
    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);
    expect(await snapshot()).toEqual(before);
  });

  it('the per-endpoint shift limits of a workstation are the same after a rebuild', async () => {
    const ws = w.workstationId;
    const eps = ['127.0.0.1:8080', '127.0.0.1:8081'];
    await q(`UPDATE workstations SET runtimes = $2::jsonb WHERE id = $1`, [
      ws,
      JSON.stringify([
        {
          id: 'direct-model',
          endpoints: [
            { endpoint: eps[0], uses: [{ scope: 'gateway' }], probe: 'ok' },
            { endpoint: eps[1], uses: [{ scope: 'gateway', account: 'second' }], probe: 'ok' },
          ],
        },
      ]),
    ]);
    const put = (body: Record<string, unknown>) =>
      ok(w.t.req('PUT', `/api/workstations/${ws}/local-endpoints`, { cookie: w.owner.cookie, body }));
    await put({ endpoint: eps[0], maxShifts: 2, contextTokens: null });
    await put({ endpoint: eps[1], maxShifts: 5, contextTokens: 32768 });
    await put({ endpoint: eps[0], maxShifts: 3, contextTokens: 8192 }); // a later change wins

    const rowsOf = () =>
      q(
        `SELECT workstation_id, endpoint, max_shifts, context_tokens, updated_at, updated_by
           FROM workstation_endpoint_settings WHERE workstation_id = $1 ORDER BY endpoint`,
        [ws],
      );
    const page = async () =>
      (
        (await ok(w.t.req('GET', '/api/workstations', { cookie: w.owner.cookie }))) as {
          workstations: Array<{ id: string; localEndpointSettings: unknown }>;
        }
      ).workstations.find((x) => x.id === ws)?.localEndpointSettings;
    const limits = async () => {
      const load = await EndpointLoad.load(w.t.app.ctx.pool, [ws]);
      const shift = (accountKey: string) => ({
        runtime: 'claude-code',
        model: 'gateway:qwen3',
        accountKey,
        orgId: null,
      });
      return ['main', 'second'].map((k) => load.endpointOf(ws, shift(k)));
    };

    const before = { rows: await rowsOf(), page: await page(), limits: await limits() };
    expect(before.rows).toHaveLength(2);
    expect(before.rows.map((r) => [r.endpoint, r.max_shifts, r.context_tokens, r.updated_by])).toEqual([
      [eps[0], 3, 8192, w.owner.id],
      [eps[1], 5, 32768, w.owner.id],
    ]);
    expect(before.page).toEqual([
      { endpoint: eps[0], maxShifts: 3, contextTokens: 8192 },
      { endpoint: eps[1], maxShifts: 5, contextTokens: 32768 },
    ]);
    expect(before.limits).toEqual([
      { endpoint: eps[0], limit: 3 },
      { endpoint: eps[1], limit: 5 },
    ]);

    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);
    expect({ rows: await rowsOf(), page: await page(), limits: await limits() }).toEqual(before);
    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);
    expect({ rows: await rowsOf(), page: await page(), limits: await limits() }).toEqual(before);
  });

  it('refuses a rebuild that would empty an unsaved table that references workstations', async () => {
    await inRolledBackTransaction(async (db) => {
      await db.query(
        'CREATE TABLE rebuild_guard_ws_probe (workstation_id uuid NOT NULL REFERENCES workstations(id) ON DELETE CASCADE)',
      );
      expect(await unsavedCascadeTargets(db)).toEqual(['rebuild_guard_ws_probe']);
    });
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
