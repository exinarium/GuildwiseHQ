import { OFFICE_ONLY_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncWorkstationMode } from '../src/commands/workstations.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

async function pairOffice(platform = 'win32-x64', name = 'Office PC') {
  const { t, owner } = w;
  const { code } = await ok<{ code: string }>(
    t.req('POST', '/api/workstations/pairing-codes', { cookie: owner.cookie }),
    201,
  );
  return ok<{ workstationId: string; runnerToken: string }>(
    t.req('POST', '/api/runner/pair', {
      body: {
        code,
        name,
        platform,
        hostname: `host-${name}`,
        runnerVersion: '0.0.0-test',
        mode: 'office',
        officeReason: 'no_admin',
      },
    }),
  );
}

const devopsOn = async (workstationId: string) =>
  Number(
    (
      await q(
        `SELECT count(*)::int AS n FROM agents WHERE workstation_id=$1 AND is_devops AND status='active'`,
        [workstationId],
      )
    )[0]?.n,
  );

describe('office-only workstations', () => {
  it('records the office mode at pairing from Windows and hires no DevOps engineer', async () => {
    const p = await pairOffice();
    const row = (await q('SELECT mode, office_reason FROM workstations WHERE id=$1', [p.workstationId]))[0];
    expect(row).toMatchObject({ mode: 'office', office_reason: 'no_admin' });
    expect(await devopsOn(p.workstationId)).toBe(0);
  });

  it('ignores office mode from a non-Windows runner', async () => {
    const p = await pairOffice('linux', 'Linux box');
    const row = (await q('SELECT mode FROM workstations WHERE id=$1', [p.workstationId]))[0];
    expect(row?.mode).toBe('full');
    expect(await devopsOn(p.workstationId)).toBe(1);
  });

  it('refuses a code role on an office workstation with the explanation', async () => {
    const { t, owner } = w;
    const p = await pairOffice('win32-x64', 'Office PC 2');
    const r = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: { name: 'Bob', roleKey: 'builder', seniority: 'junior', workstationId: p.workstationId },
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('office_only_workstation');
    expect(r.body.error.message).toContain('Linux feature');
    const business = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: {
        name: 'Fran',
        roleKey: 'front_desk',
        seniority: 'junior',
        workstationId: p.workstationId,
        runtime: 'claude-code',
        model: 'sonnet',
      },
    });
    expect(business.status).toBe(409);
    const hired = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: {
        name: 'Dana',
        roleKey: 'front_desk',
        seniority: 'junior',
        workstationId: p.workstationId,
        runtime: 'direct-model',
        model: 'anthropic:claude-sonnet',
      },
    });
    expect(hired.status).toBe(201);
  });

  it('still refuses the model-only runtime for a code role on a full workstation', async () => {
    const r = await w.t.req('POST', '/api/agents', {
      cookie: w.owner.cookie,
      body: {
        name: 'Cody',
        roleKey: 'builder',
        seniority: 'junior',
        workstationId: w.workstationId,
        runtime: 'direct-model',
        model: 'anthropic:claude-sonnet',
      },
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('runtime_not_for_agents');
  });

  it('follows the hello: office-only makes it office, its absence makes it full and hires DevOps', async () => {
    const { t } = w;
    const p = await pairOffice('win32-x64', 'Office PC 3');
    const r = await FakeRunner.connect(w.baseUrl, p.runnerToken);
    r.hello({ capabilities: [OFFICE_ONLY_CAPABILITY] });
    await r.waitFor('welcome');
    expect((await q('SELECT mode FROM workstations WHERE id=$1', [p.workstationId]))[0]?.mode).toBe('office');
    r.close();
    // setup was rerun with the Linux feature: the hello no longer says office-only
    expect(await syncWorkstationMode(t.app.ctx, p.workstationId, false)).toBe('full');
    expect(
      (await q('SELECT mode, office_reason FROM workstations WHERE id=$1', [p.workstationId]))[0],
    ).toMatchObject({ mode: 'full', office_reason: null });
    expect(await devopsOn(p.workstationId)).toBe(1);
    expect(await syncWorkstationMode(t.app.ctx, p.workstationId, true)).toBe('office');
  });
});
