import { type CeoPolicy, clonePolicy, DEFAULT_CEO_POLICY, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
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

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const code = (res: { body: any }) => res.body?.error?.code ?? res.body?.code;
const stored = async () =>
  (await q(`SELECT policy, policy_version FROM ceo_settings WHERE org_id=$1`, [w.owner.id]))[0]! as {
    policy: CeoPolicy;
    policy_version: number;
  };
const current = async (): Promise<CeoPolicy> =>
  (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;

describe('a policy save and the rows the involvement level sets', () => {
  it('moves the organization to Check-ins', async () => {
    const pol = { ...(await current()), involvement: involvementPreset('check_ins') };
    const res = await owner('PUT', '/api/ceo/policy', { policy: pol, confirmDelegation: true });
    expect(res.status).toBe(200);
  });

  it('refuses a change to a governed class row and stores nothing', async () => {
    const pol = await current();
    pol.classes['card.cancel'] = { mode: 'never' };
    const before = await stored();
    const res = await owner('PUT', '/api/ceo/policy', { policy: pol, confirmDelegation: true });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('involvement_governed');
    expect(JSON.stringify(res.body)).toContain('Settings > Ada');
    expect(await stored()).toEqual(before);
  });

  it('refuses a change to a governed reserved row', async () => {
    const pol = await current();
    pol.delegated = [...pol.delegated, 'finalize_merge'];
    const before = await stored();
    const res = await owner('PUT', '/api/ceo/policy', { policy: pol, confirmDelegation: true });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('involvement_governed');
    expect(await stored()).toEqual(before);
  });

  it('accepts a change to a row the level does not govern', async () => {
    const pol = await current();
    pol.classes['card.reprioritise'] = { mode: 'never' };
    const res = await owner('PUT', '/api/ceo/policy', { policy: pol });
    expect(res.status).toBe(200);
    expect(res.body.policy.classes['card.reprioritise'].mode).toBe('never');
  });

  it('keeps the stored level when the save sends no involvement block', async () => {
    const { involvement: _level, ...rest } = await current();
    const res = await owner('PUT', '/api/ceo/policy', { policy: rest });
    expect(res.status).toBe(200);
    expect((await stored()).policy.involvement?.level).toBe('check_ins');
  });

  it('a reset keeps the governed rows and sets the others back to the defaults', async () => {
    const pol = await current();
    pol.classes['card.cancel'] = { mode: 'recommend' };
    await q(`UPDATE ceo_settings SET policy=$2 WHERE org_id=$1`, [w.owner.id, JSON.stringify(pol)]);
    const before = await stored();
    const res = await owner('POST', '/api/ceo/policy/reset');
    expect(res.status).toBe(200);
    const after = await stored();
    expect(after.policy_version).toBe(before.policy_version + 1);
    expect(after.policy.classes['card.cancel']?.mode).toBe('recommend');
    expect(after.policy.classes['card.reprioritise']).toEqual(
      DEFAULT_CEO_POLICY.classes['card.reprioritise'],
    );
    expect(after.policy.involvement?.level).toBe('check_ins');
    expect(clonePolicy(after.policy).limits).toEqual(DEFAULT_CEO_POLICY.limits);
  });
});
