import { type CeoPolicy, DEFAULT_CEO_POLICY, INVOLVEMENT_PRESETS, withDelegation } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
const withoutVersion = (p: CeoPolicy) => ({ ...p, version: 0 });

const stored = async () =>
  (await q(`SELECT policy, policy_version FROM ceo_settings WHERE org_id=$1`, [w.owner.id]))[0]! as {
    policy: CeoPolicy;
    policy_version: number;
  };
const lastPolicyEvent = async () =>
  (
    await q(
      `SELECT payload FROM events WHERE type='CeoPolicyChanged' AND payload->>'orgId'=$1 ORDER BY seq DESC LIMIT 1`,
      [w.owner.id],
    )
  )[0]!.payload as Record<string, unknown>;

/** The owner takes the working branch back from the CEO, as the Authority tab does. */
async function takeBack(): Promise<CeoPolicy> {
  const cur = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;
  const res = await ok<any>(
    owner('PUT', '/api/ceo/policy', { policy: withDelegation(cur, 'working_branch', false) }),
  );
  expect(res.policy.delegated).not.toContain('working_branch');
  return res.policy;
}

describe('resetting the CEO policy', () => {
  it('after a take-back, a reset with no body restores the defaults and confirms the working branch', async () => {
    await takeBack();
    const before = await stored();
    const res = await owner('POST', '/api/ceo/policy/reset');
    expect(res.status).toBe(200);
    expect(withoutVersion(res.body.policy)).toEqual(withoutVersion(DEFAULT_CEO_POLICY));
    expect(res.body.policy.delegated).toContain('working_branch');
    const after = await stored();
    expect(after.policy_version).toBe(before.policy_version + 1);
    expect(withoutVersion(after.policy)).toEqual(withoutVersion(DEFAULT_CEO_POLICY));
    expect(await lastPolicyEvent()).toMatchObject({
      note: 'reset to defaults',
      confirmedDelegation: ['working_branch'],
    });
  });

  it('after a take-back, a reset with confirmDelegation: true works the same way', async () => {
    await takeBack();
    const res = await owner('POST', '/api/ceo/policy/reset', { confirmDelegation: true });
    expect(res.status).toBe(200);
    expect(res.body.policy.delegated).toContain('working_branch');
    expect((await lastPolicyEvent()).confirmedDelegation).toEqual(['working_branch']);
  });

  it('a following policy edit by the owner is not refused because of the reset', async () => {
    const pol = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;
    const edited = {
      ...pol,
      classes: { ...pol.classes, 'agent.hire': { ...pol.classes['agent.hire'], mode: 'recommend' } },
    };
    const res = await owner('PUT', '/api/ceo/policy', { policy: edited });
    expect(res.status).toBe(200);
    expect(res.body.policy.classes['agent.hire'].mode).toBe('recommend');
    expect((await lastPolicyEvent()).confirmedDelegation).toBeUndefined();
  });

  it('a normal reset (working branch still delegated) succeeds with nothing to confirm', async () => {
    expect((await stored()).policy.delegated).toContain('working_branch');
    const res = await owner('POST', '/api/ceo/policy/reset', {});
    expect(res.status).toBe(200);
    expect(withoutVersion(res.body.policy)).toEqual(withoutVersion(DEFAULT_CEO_POLICY));
    const ev = await lastPolicyEvent();
    expect(ev.note).toBe('reset to defaults');
    expect(ev.confirmedDelegation).toBeUndefined();
  });

  it('confirmDelegation: false keeps the 409 and changes nothing', async () => {
    await takeBack();
    const before = await stored();
    const res = await owner('POST', '/api/ceo/policy/reset', { confirmDelegation: false });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('delegation_unconfirmed');
    expect(await stored()).toEqual(before);
  });

  it('an Admin cannot reset the policy', async () => {
    const admin = await w.t.userSession(`admin-reset-${Date.now()}@example.test`);
    await q(
      `INSERT INTO org_members (org_id, user_id, role, status, joined_at) VALUES ($1,$2,'admin','active',now())`,
      [w.owner.id, admin.id],
    );
    const before = await stored();
    const res = await w.t.req('POST', '/api/ceo/policy/reset', {
      cookie: admin.cookie,
      headers: { 'x-aom-org': w.owner.id },
    });
    expect(res.status).toBe(403);
    expect(code(res)).toBe('org_role_required');
    expect(await stored()).toEqual(before);
  });

  it('is atomic: a failure while appending leaves the policy and its delegations unchanged', async () => {
    const before = await stored();
    expect(before.policy.delegated).not.toContain('working_branch');
    // Only the reset's own CeoPolicyChanged append fails; appends of background work pass through to the real store.
    const store = w.t.app.ctx.store;
    const real = store.append.bind(store);
    let planted = 0;
    const spy = vi.spyOn(store, 'append').mockImplementation((inputs, opts) => {
      if (!inputs.some((i) => i.event.type === 'CeoPolicyChanged')) return real(inputs, opts);
      planted++;
      return Promise.reject(new Error('boom'));
    });
    const res = await owner('POST', '/api/ceo/policy/reset').finally(() => spy.mockRestore());
    expect(planted).toBeGreaterThan(0);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await stored()).toEqual(before);
  });

  it('a plain policy update that adds a delegation still needs the confirmation', async () => {
    const pol = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;
    const res = await owner('PUT', '/api/ceo/policy', {
      policy: withDelegation(pol, 'working_branch', true),
    });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('delegation_unconfirmed');
    const confirmed = await owner('PUT', '/api/ceo/policy', {
      policy: withDelegation(pol, 'working_branch', true),
      confirmDelegation: true,
    });
    expect(confirmed.status).toBe(200);
    expect((await lastPolicyEvent()).confirmedDelegation).toEqual(['working_branch']);
  });

  it('without a CEO the reset is refused with no_ceo', async () => {
    await q(`UPDATE ceo_settings SET enabled=false WHERE org_id=$1`, [w.owner.id]);
    try {
      const res = await owner('POST', '/api/ceo/policy/reset');
      expect(res.status).toBe(409);
      expect(code(res)).toBe('no_ceo');
    } finally {
      await q(`UPDATE ceo_settings SET enabled=true WHERE org_id=$1`, [w.owner.id]);
    }
  });

  it('at an involvement level, a reset after a take-back succeeds, keeps the level and hands the working branch back', async () => {
    const pol = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;
    await ok(
      owner('PUT', '/api/ceo/policy', {
        policy: {
          ...pol,
          involvement: {
            level: 'check_ins',
            kinds: INVOLVEMENT_PRESETS.check_ins,
            handSet: [],
            goWithRecommendations: false,
            chosen: true,
          },
        },
        confirmDelegation: true,
      }),
    );
    await takeBack();
    const involvement = (await stored()).policy.involvement;
    expect(involvement?.level).toBe('check_ins');
    const res = await owner('POST', '/api/ceo/policy/reset');
    expect(res.status).toBe(200);
    expect(res.body.policy.delegated).toContain('working_branch');
    const after = await stored();
    expect(after.policy.delegated).toEqual(DEFAULT_CEO_POLICY.delegated);
    expect(after.policy.involvement).toEqual(involvement);
    expect(await lastPolicyEvent()).toMatchObject({
      note: 'reset to defaults',
      confirmedDelegation: ['working_branch'],
    });
  });
});
