import { type CeoPolicy, DEFAULT_CEO_POLICY, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN, uniqueEmail } from './helpers/app.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { latestInviteToken } from './helpers/mailpit.ts';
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
const get = async () => (await ok<any>(owner('GET', '/api/ceo/policy'))) as any;
const lastEvent = async () =>
  (
    await q(
      `SELECT payload FROM events WHERE type='CeoPolicyChanged' AND payload->>'orgId'=$1 ORDER BY seq DESC LIMIT 1`,
      [w.owner.id],
    )
  )[0]!.payload as Record<string, unknown>;

describe('involvement storage through the CEO policy API', () => {
  it('an existing organization (no block) reads as Hands-on with the stored policy as its effective one', async () => {
    const res = await get();
    expect(res.policy.involvement).toBeUndefined();
    expect(res.involvement.level).toBe('hands_on');
    expect(res.effective.classes['card.cancel'].mode).toBe('recommend');
  });

  it('moving to Check-ins is a loosening: refused without confirmation, saved with it, and audited', async () => {
    const cur = (await get()).policy as CeoPolicy;
    const next = { ...cur, involvement: involvementPreset('check_ins') };
    const refused = await owner('PUT', '/api/ceo/policy', { policy: next });
    expect(refused.status).toBe(409);
    expect(code(refused)).toBe('involvement_unconfirmed');
    const saved = await ok<any>(owner('PUT', '/api/ceo/policy', { policy: next, confirmDelegation: true }));
    expect(saved.involvement.level).toBe('check_ins');
    expect(saved.effective.classes['card.cancel'].mode).toBe('decide');
    expect((await lastEvent()).confirmedInvolvement).toEqual(expect.arrayContaining(['level:check_ins']));
  });

  it('tightening one switch back to the owner saves without confirmation and leaves the others', async () => {
    const cur = (await get()).policy as CeoPolicy;
    const inv = { ...cur.involvement!, kinds: { ...cur.involvement!.kinds, card_cancel: 'owner' as const } };
    const res = await ok<any>(owner('PUT', '/api/ceo/policy', { policy: { ...cur, involvement: inv } }));
    expect(res.effective.classes['card.cancel'].mode).toBe('recommend');
    expect(res.effective.classes['devops.approve'].mode).toBe('decide');
  });

  it('a policy sent without the block keeps the stored one', async () => {
    const cur = (await get()).policy as CeoPolicy;
    const { involvement: _drop, ...rest } = cur;
    const res = await ok<any>(owner('PUT', '/api/ceo/policy', { policy: rest }));
    expect(res.involvement.level).toBe('check_ins');
  });

  it('the schema refuses release to production handed to Ada', async () => {
    const cur = (await get()).policy as CeoPolicy;
    const bad = involvementPreset('check_ins');
    bad.kinds.release_production = 'ada';
    const res = await owner('PUT', '/api/ceo/policy', {
      policy: { ...cur, involvement: bad },
      confirmDelegation: true,
    });
    expect(res.status).toBe(400);
  });

  it('a reset restores the defaults but keeps the involvement block', async () => {
    const res = await ok<any>(owner('POST', '/api/ceo/policy/reset'));
    expect(res.involvement.level).toBe('check_ins');
    expect(res.policy.classes['card.cancel'].mode).toBe(DEFAULT_CEO_POLICY.classes['card.cancel']!.mode);
  });

  it('an admin can read but not change it; a plain member cannot read', async () => {
    const admin = await w.t.userSession(`admin-inv-${Date.now()}@example.test`);
    await q(
      `INSERT INTO org_members (org_id, user_id, role, status, joined_at) VALUES ($1,$2,'admin','active',now())`,
      [w.owner.id, admin.id],
    );
    const read = await w.t.req('GET', '/api/ceo/policy', {
      cookie: admin.cookie,
      headers: { 'x-aom-org': w.owner.id },
    });
    expect(read.status).toBe(200);
    expect(read.body.involvement.level).toBe('check_ins');
    const cur = read.body.policy;
    const write = await w.t.req('PUT', '/api/ceo/policy', {
      cookie: admin.cookie,
      headers: { 'x-aom-org': w.owner.id },
      body: { policy: { ...cur, involvement: involvementPreset('hands_off') }, confirmDelegation: true },
    });
    expect(write.status).toBe(403);
    const member = await w.t.userSession(`member-inv-${Date.now()}@example.test`);
    await q(
      `INSERT INTO org_members (org_id, user_id, role, status, joined_at) VALUES ($1,$2,'member','active',now())`,
      [w.owner.id, member.id],
    );
    expect(
      (
        await w.t.req('GET', '/api/ceo/policy', {
          cookie: member.cookie,
          headers: { 'x-aom-org': w.owner.id },
        })
      ).status,
    ).toBe(403);
  });

  it('a new organization (accepted invitation) starts at Check-ins; the inviting organization keeps its own level', async () => {
    const root = await w.t.superAdminSession();
    const email = uniqueEmail('inv-level');
    await ok(
      w.t.req('POST', '/api/platform/invitations', {
        cookie: root.cookie,
        body: { email, proposedOrgName: 'Levels', plan: 'founding', status: 'active' },
      }),
      201,
    );
    const token = await latestInviteToken(email, ORIGIN);
    const accept = await w.t.req('POST', `/api/invitations/${token}/accept`, {
      body: { displayName: 'New Owner', password: 'a-long-enough-password', orgName: 'Levels Inc' },
    });
    expect(accept.status).toBe(201);
    const orgId = accept.body.activeOrg.id as string;
    const row = (await q('SELECT policy FROM ceo_settings WHERE org_id=$1', [orgId]))[0]!;
    expect((row.policy as CeoPolicy).involvement).toMatchObject({ level: 'check_ins' });
    const read = await ok<any>(
      w.t.req('GET', '/api/ceo/policy', { cookie: accept.cookie as string, headers: { 'x-aom-org': orgId } }),
    );
    expect(read.involvement.level).toBe('check_ins');
    // the world's organization is not touched by another organization's creation
    expect((await get()).involvement.level).toBe('check_ins');
  });
});
