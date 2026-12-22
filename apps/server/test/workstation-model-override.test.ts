import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, until, type World } from './helpers/world.ts';

// The workstation switch "run every agent on one backend and model": stored on the workstation, never on the agents.

let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const GW = { backend: 'gateway', model: 'qwen3-coder' };
const put = (body: unknown, cookie = w.owner.cookie) =>
  w.t.req('PUT', `/api/workstations/${w.workstationId}/model-override`, { cookie, body });
const stored = async () =>
  (await q('SELECT model_override FROM workstations WHERE id=$1', [w.workstationId]))[0]?.model_override ??
  null;
const agentRows = () =>
  q('SELECT id, runtime, model, effort FROM agents WHERE workstation_id=$1 ORDER BY id', [w.workstationId]);

describe('setModelOverride', () => {
  it('refuses a backend this workstation has not reported, unless the caller allows it', async () => {
    const r = await put({ override: GW });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('backend_not_set_up');
    expect(await stored()).toBeNull();
  });

  it('on and off never change an agent row, and off restores nothing but the switch', async () => {
    await w.hire('Ada', 'builder', 'senior');
    await w.hire('Bob', 'reviewer', 'senior');
    const before = await agentRows();
    expect(before.length).toBeGreaterThanOrEqual(2);
    const on = await put({ override: GW, allowUnreported: true });
    expect(on.status).toBe(200);
    expect((on.body as { modelOverride?: unknown }).modelOverride).toMatchObject(GW);
    expect(await stored()).toMatchObject(GW);
    expect(await agentRows()).toEqual(before);
    const off = await put({ override: null });
    expect(off.status).toBe(200);
    expect(await stored()).toBeNull();
    expect(await agentRows()).toEqual(before);
  });

  it('only the workstation owner can set it', async () => {
    const stranger = await w.t.userSession(uniqueEmail('stranger'));
    const r = await put({ override: GW, allowUnreported: true }, stranger.cookie);
    expect(r.status).toBe(404);
    expect(await stored()).toBeNull();
  });

  it('is refused for an office-work-only workstation', async () => {
    await q(`UPDATE workstations SET mode='office' WHERE id=$1`, [w.workstationId]);
    try {
      const r = await put({ override: GW, allowUnreported: true });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toContain('office_mode');
    } finally {
      await q(`UPDATE workstations SET mode='full' WHERE id=$1`, [w.workstationId]);
    }
  });
});

describe('the installer request (workstation.override.local)', () => {
  it('is applied once, only while no switch is set, and a repeated request id is ignored', async () => {
    const r = await w.connectRunner();
    r.send('workstation.override.local', { override: GW, requestId: 'req-1' });
    await until(async () => (await stored()) !== null, 5000, 'override applied');
    expect(await stored()).toMatchObject(GW);

    // a second request does not replace a switch already set
    r.send('workstation.override.local', {
      override: { backend: 'gateway', model: 'other' },
      requestId: 'req-2',
    });
    await w.t.app.ctx.notifier.flush();
    await new Promise((res) => setTimeout(res, 300));
    expect(await stored()).toMatchObject(GW);

    // the owner turns it off; the same request id sent again is not applied a second time
    expect((await put({ override: null })).status).toBe(200);
    r.send('workstation.override.local', { override: GW, requestId: 'req-1' });
    await new Promise((res) => setTimeout(res, 300));
    expect(await stored()).toBeNull();
    r.close();
  });
});
