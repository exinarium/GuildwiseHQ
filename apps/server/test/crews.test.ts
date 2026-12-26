import { BUILTIN_ROLES, CREW_PRESETS } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, MOCK_RUNTIME, ok, pairWorkstation, type World } from './helpers/world.ts';

/**
 * Hiring a whole crew in one call: the three presets, default names, role default models and the caller's own computer,
 * all or nothing, and the same permission and sandbox checks as hiring one agent.
 */
let w: World;
let r: FakeRunner;
let member: Awaited<ReturnType<typeof w.t.userSession>>;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  member = await w.t.userSession(uniqueEmail('crew-member'));
  await w.t.addOrgMember(w.owner.id, member.id, 'member');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

// biome-ignore lint/suspicious/noExplicitAny: response bodies
const hire = (body: Record<string, unknown>, cookie = w.owner.cookie, expected = 201): Promise<any> =>
  ok(w.t.req('POST', '/api/crews/hire', { cookie, body }), expected);
const hireRaw = (body: Record<string, unknown>, cookie = w.owner.cookie) =>
  w.t.req('POST', '/api/crews/hire', { cookie, body });
const count = async () =>
  Number(
    (await q('SELECT count(*)::int AS n FROM agents WHERE org_id=$1 AND NOT is_builtin', [w.owner.id]))[0]?.n,
  );
const reset = async () => {
  await q('DELETE FROM agents WHERE org_id=$1 AND NOT is_builtin', [w.owner.id]);
  await q(`UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1`, [
    w.workstationId,
    JSON.stringify(MOCK_RUNTIME),
  ]);
};
const withRuntime = (sandbox: string) =>
  q(`UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1`, [
    w.workstationId,
    JSON.stringify([
      ...MOCK_RUNTIME,
      {
        id: 'claude-code',
        version: '1',
        available: true,
        capabilities: [],
        sandbox,
        sandboxReason: 'no bwrap here',
      },
    ]),
  ]);

describe('hiring a crew', () => {
  for (const preset of CREW_PRESETS) {
    it(`hires the ${preset.name} in one call`, async () => {
      await reset();
      const out = await hire({ crewId: preset.id, projectId: w.projectId });
      expect(out.crewId).toBe(preset.id);
      expect(out.workstationId).toBe(w.workstationId);
      expect(out.agents).toHaveLength(preset.slots.length);
      expect(out.agents.map((a: any) => a.name)).toEqual(preset.slots.map((s) => s.name));
      const rows = (await q(
        'SELECT * FROM agents WHERE org_id=$1 AND NOT is_builtin ORDER BY hired_at, name',
        [w.owner.id],
      )) as any[];
      expect(rows).toHaveLength(preset.slots.length);
      for (const [i, slot] of preset.slots.entries()) {
        const a = out.agents[i];
        const role = BUILTIN_ROLES.find((x) => x.key === slot.roleKey);
        expect(a).toMatchObject({
          roleKey: slot.roleKey,
          seniority: slot.seniority,
          workstationId: w.workstationId,
        });
        expect(a.model).toBe(role?.defaultModel.model);
        expect(a.runtime).toBe(role?.defaultModel.runtime);
        expect(rows.find((x) => x.id === a.id).allowed_project_ids).toEqual([w.projectId]);
      }
    });
  }

  it('lists the hired agents on the agents list', async () => {
    await reset();
    await hire({ crewId: 'solo', projectId: w.projectId });
    const list = (await ok<any>(w.t.req('GET', '/api/agents', { cookie: w.owner.cookie }))).agents;
    expect(list.map((a: any) => a.name)).toEqual(expect.arrayContaining(['Margaret', 'Linus', 'Edsger']));
  });

  it('picks the next free pool name when a board name is taken, retired names included', async () => {
    await reset();
    await w.hire('Margaret', 'builder', 'junior');
    await q(`UPDATE agents SET status='retired' WHERE org_id=$1 AND name='Margaret'`, [w.owner.id]);
    const out = await hire({ crewId: 'product', projectId: w.projectId });
    const names = out.agents.map((a: any) => a.name);
    expect(names).not.toContain('Margaret');
    expect(new Set(names.map((n: string) => n.toLowerCase())).size).toBe(5);
    expect(names.slice(1)).toEqual(['Olga', 'Linus', 'Edsger', 'Barbara']);
    // the fallback is a pool name that no slot of the crew wants
    expect(names[0]).toBe('Ada');
  });

  it('hires two crews with unique names', async () => {
    await reset();
    const a = await hire({ crewId: 'solo', projectId: w.projectId });
    const b = await hire({ crewId: 'solo', projectId: w.projectId });
    const all = [...a.agents, ...b.agents].map((x: any) => x.name.toLowerCase());
    expect(new Set(all).size).toBe(6);
  });
});

describe('all or nothing', () => {
  it('an unavailable sandbox refuses the whole crew with one error naming the first agent', async () => {
    await reset();
    await withRuntime('unavailable');
    const res = await hireRaw({ crewId: 'full', projectId: w.projectId });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('sandbox_unavailable');
    expect(res.body.error.message).toContain('The crew was not hired. Margaret (Business analyst):');
    expect(res.body.error.message).toContain('no bwrap here');
    expect(await count()).toBe(0);
  });

  it('an unsandboxed computer needs the acknowledgement for the whole crew', async () => {
    await reset();
    await withRuntime('unsandboxed');
    const res = await hireRaw({ crewId: 'solo', projectId: w.projectId });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('unsandboxed_ack_required');
    expect(await count()).toBe(0);
    await hire({ crewId: 'solo', projectId: w.projectId, acknowledgeUnsandboxed: true });
    expect(await count()).toBe(3);
  });

  it('a project that is not found hires nobody', async () => {
    await reset();
    const res = await hireRaw({ crewId: 'solo', projectId: '00000000-0000-4000-8000-000000000000' });
    expect(res.status).toBe(404);
    expect(await count()).toBe(0);
  });

  it('refuses with no_workstation when there is no computer', async () => {
    await reset();
    await q(`UPDATE workstations SET status='unlinked' WHERE id=$1`, [w.workstationId]);
    try {
      const res = await hireRaw({ crewId: 'solo', projectId: w.projectId });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('no_workstation');
      expect(res.body.error.message).toBe(
        'Connect this computer first: the crew needs a computer to work on.',
      );
      expect(await count()).toBe(0);
    } finally {
      await q(`UPDATE workstations SET status='active' WHERE id=$1`, [w.workstationId]);
    }
  });
});

describe('permissions', () => {
  it('refuses a member without a project, and hires nobody', async () => {
    await reset();
    await pairWorkstation(w.t, member, 'member-box');
    const res = await w.t.req('POST', '/api/crews/hire', {
      cookie: member.cookie,
      headers: { 'x-aom-org': w.owner.id },
      body: { crewId: 'solo' },
    });
    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('The crew was not hired.');
    expect(await count()).toBe(0);
  });

  it('refuses a request without a session', async () => {
    const res = await w.t.req('POST', '/api/crews/hire', { body: { crewId: 'solo' } });
    expect(res.status).toBe(401);
  });

  it('refuses an unknown crew', async () => {
    expect((await hireRaw({ crewId: 'huge' })).status).toBe(400);
  });
});
