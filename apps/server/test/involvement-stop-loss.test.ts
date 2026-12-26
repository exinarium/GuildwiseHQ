import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { involvementLevelOf, involvementSwitch } from '../src/ceo/involvement.ts';
import { ceoArbitrationCap, ceoArbitrationRefusal } from '../src/commands/stop-loss.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const set = async (inv: ReturnType<typeof involvementPreset>) => {
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: { policy: { ...cur, involvement: inv }, confirmDelegation: true },
    }),
  );
};
const pool = () => w.t.app.ctx.pool;

describe('involvement switches read by the server mechanisms', () => {
  it('Hands-on: the owner decides every kind and the cap stays 3', async () => {
    expect(await involvementLevelOf(pool(), w.owner.id)).toBe('hands_on');
    expect(await involvementSwitch(pool(), w.owner.id, 'budget_extension')).toBe('owner');
    expect(await ceoArbitrationCap(pool(), w.owner.id)).toBe(3);
  });

  it('Hands-off: Ada gets 6 arbitrations; with the kind back at the owner the cap is 3 again', async () => {
    await set(involvementPreset('hands_off'));
    expect(await involvementLevelOf(pool(), w.owner.id)).toBe('hands_off');
    expect(await ceoArbitrationCap(pool(), w.owner.id)).toBe(6);
    const inv = involvementPreset('hands_off');
    inv.kinds.budget_extension = 'owner';
    inv.handSet = ['budget_extension'];
    await set(inv);
    expect(await ceoArbitrationCap(pool(), w.owner.id)).toBe(3);
    expect(await involvementSwitch(pool(), w.owner.id, 'environment_problem')).toBe('ada');
    expect(
      await ceoArbitrationRefusal(pool(), '00000000-0000-4000-8000-000000000001', 'stop_loss', w.owner.id),
    ).toBeNull();
  });

  it('a paused CEO means the owner decides everything', async () => {
    await set(involvementPreset('hands_off'));
    await ok<any>(w.t.req('POST', '/api/ceo/pause', { cookie: w.owner.cookie, body: {} }));
    expect(await involvementSwitch(pool(), w.owner.id, 'card_cancel')).toBe('owner');
    expect(await involvementLevelOf(pool(), w.owner.id)).toBe('hands_on');
    expect(await ceoArbitrationCap(pool(), w.owner.id)).toBe(3);
  });
});
