import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { planStaffing, staffProjectIn } from '../src/commands/staffing-plan.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** A new project reuses people already in the organization who have time, and hires only what is missing. */
let w: World;
let newProject: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  const created = await ok<any>(
    w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key: 'NEWP', name: 'New project' } }),
    201,
  );
  newProject = created.project?.id ?? created.id;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const agent = async (name: string) => (await q('SELECT * FROM agents WHERE name=$1', [name]))[0]!;
const onlyOn = (name: string, ids: string[] | null) =>
  q('UPDATE agents SET allowed_project_ids=$2 WHERE name=$1', [name, ids]);
const user = async () => (await q('SELECT * FROM users WHERE id=$1', [w.owner.id]))[0] as never;

describe('staffing a new project', () => {
  it('reuses a free reviewer, never a benched one, and hires exactly the rest', async () => {
    await w.hire('Rhea', 'reviewer', 'senior');
    await onlyOn('Rhea', [w.projectId]);
    await w.hire('Benny', 'reviewer', 'senior');
    await onlyOn('Benny', []); // benched by a manager
    await w.hire('Ozzy', 'ba', 'senior'); // works on every project

    const roles = [
      { roleKey: 'ba', count: 1 },
      { roleKey: 'reviewer', count: 2 },
      { roleKey: 'tester', count: 1 },
    ];
    const preview = await planStaffing(w.t.app.ctx.pool, w.owner.id, roles, w.t.clock.now());
    const row = (k: string) => preview.find((r) => r.roleKey === k)!;
    expect(row('ba').reuse.map((p) => [p.name, p.everywhere])).toEqual([['Ozzy', true]]);
    expect(row('ba').hire).toEqual([]);
    expect(row('reviewer').reuse.map((p) => p.name)).toEqual(['Rhea']);
    expect(row('reviewer').hire).toHaveLength(1);
    expect(row('tester').reuse).toEqual([]);
    expect(row('tester').hire).toHaveLength(1);

    const before = Number((await q(`SELECT count(*)::int AS n FROM agents`))[0]!.n);
    const out = await withAppendTx(w.t.app.ctx.pool, async (tx) =>
      staffProjectIn(
        w.t.app.ctx,
        tx,
        await user(),
        { id: w.owner.id },
        {
          projectId: newProject,
          workstationId: w.workstationId,
          roles,
        },
      ),
    );
    expect(out.hiredAgentIds).toHaveLength(2);
    expect(out.reusedAgentIds).toHaveLength(2);
    expect(Number((await q(`SELECT count(*)::int AS n FROM agents`))[0]!.n)).toBe(before + 2);
    // Rhea's list gains the new project; Benny stays benched; Ozzy still works everywhere
    await new Promise((x) => setTimeout(x, 50));
    expect((await agent('Rhea')).allowed_project_ids).toEqual([w.projectId, newProject]);
    expect((await agent('Benny')).allowed_project_ids).toEqual([]);
    expect((await agent('Ozzy')).allowed_project_ids).toBeNull();
    // exactly the counts per role may work the new project
    const onNew = (await q(
      `SELECT role_key, count(*)::int AS n FROM agents
        WHERE status='active' AND (allowed_project_ids IS NULL OR $1::uuid = ANY(allowed_project_ids))
          AND role_key IN ('ba','reviewer','tester') GROUP BY role_key`,
      [newProject],
    )) as { role_key: string; n: number }[];
    expect(Object.fromEntries(onNew.map((r) => [r.role_key, r.n]))).toEqual({
      ba: 1,
      reviewer: 2,
      tester: 1,
    });
    // the approved crew is recorded on the project, and the setup wrote no CEO action (the limits stay untouched)
    const approved = (await q(`SELECT approved_crew FROM projects WHERE id=$1`, [newProject]))[0]!
      .approved_crew as { roles: unknown; reusedAgentIds: string[]; hiredAgentIds: string[] };
    expect(approved.roles).toEqual(roles);
    expect(approved.reusedAgentIds.sort()).toEqual([...out.reusedAgentIds].sort());
    expect(approved.hiredAgentIds.sort()).toEqual([...out.hiredAgentIds].sort());
    expect(
      Number((await q(`SELECT count(*)::int AS n FROM ceo_actions WHERE org_id=$1`, [w.owner.id]))[0]!.n),
    ).toBe(0);
  });

  it('does not reuse a person who is busy half of the time or more', async () => {
    await w.hire('Busy', 'builder', 'junior');
    await onlyOn('Busy', [w.projectId]);
    const busy = await agent('Busy');
    const preview0 = await planStaffing(
      w.t.app.ctx.pool,
      w.owner.id,
      [{ roleKey: 'builder', count: 1 }],
      w.t.clock.now(),
    );
    expect(preview0[0]!.reuse.map((p) => p.name)).toEqual(['Busy']);
    // nine of the last fourteen days in one long shift
    const now = w.t.clock.now();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, ended_at)
       VALUES (gen_random_uuid(),$1,$2,$3,'chat','ended','mock','mock',$4,$5)`,
      [
        w.owner.id,
        busy.id,
        w.workstationId,
        new Date(now.getTime() - 10 * 86_400_000),
        new Date(now.getTime() - 86_400_000),
      ],
    );
    const busyNow = await planStaffing(w.t.app.ctx.pool, w.owner.id, [{ roleKey: 'builder', count: 1 }], now);
    expect(busyNow[0]!.reuse).toEqual([]);
    expect(busyNow[0]!.hire).toHaveLength(1);
  });
});
